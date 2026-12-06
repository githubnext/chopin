import { createHash, randomUUID } from "node:crypto";

import type { Lease, PendingSystemInstruction } from "../storage/model";
import type { SystemInstructionStore } from "../storage/port";

/** How many automatic instructions may wait for one document's sleeping Planner. */
export const MAX_WAITING_SYSTEM_INSTRUCTIONS = 10;
const TTL_MS = 60 * 60_000;
const CLAIM_MS = 60_000;
/** Turns that may end before an instruction's prompt goes out before it is dropped. */
const UNSENT_ATTEMPTS = 3;

/**
 * How a delivery attempt ended: `done` when the prompt went out, may have, or the instruction was
 * dropped; `later` when nothing was tried; `unsent` when its turn ended before the prompt went out.
 */
export type SystemDelivery = "done" | "later" | "unsent";

export class PendingSystemInstructions {
	#working = new Map<string, Promise<void>>();
	#again = new Set<string>();
	/** Each document's people's actions under way that asked for its Planner (`during`). */
	#acting = new Map<string, number>();
	/** Each instruction's turns that ended before its prompt went out, until it expires. */
	#unsent = new Map<string, { tries: number; expiresAt: Date }>();

	constructor(
		private deps: {
			store: SystemInstructionStore;
			lease: () => Lease;
			now: () => Date;
			available: (channelId: string) => Promise<boolean>;
			/**
			 * Starts the instruction's turn. `sending` is awaited just before its prompt goes out: it
			 * records that it is being sent, and `false` means it must not be.
			 */
			deliver: (
				instruction: PendingSystemInstruction,
				sending: () => Promise<boolean>,
			) => Promise<SystemDelivery>;
		},
	) {}

	seen(channelId: string, entryId: string) {
		return this.deps.store.seen(channelId, entryId, this.deps.now());
	}

	/** Whether the same instruction, kept without a key, already waits for the document's Planner. */
	waiting(channelId: string, instruction: PendingSystemInstruction["instruction"]) {
		return this.deps.store.waiting(channelId, contentKey(instruction), this.deps.now());
	}

	async keep(
		input: Pick<PendingSystemInstruction, "channelId" | "id" | "instruction">,
		keyed: boolean,
	) {
		let queuedAt = this.deps.now();
		let { result, expired } = await this.deps.store.keep(this.deps.lease(), {
			...input,
			key: keyed ? input.id : contentKey(input.instruction),
			queuedAt,
			expiresAt: new Date(queuedAt.getTime() + TTL_MS),
		}, MAX_WAITING_SYSTEM_INSTRUCTIONS);
		if (expired) {
			console.info(`chopin: automatic Planner instructions expired document=${input.channelId}`);
		}
		return result;
	}

	/** A person asked for work at `at`: what waited before then may reach the Planner. */
	async allow(channelId: string, at: Date): Promise<void> {
		await this.deps.store.allow(this.deps.lease(), channelId, at);
	}

	/** `allow`, then hands what it let through to the Planner if it can take it now. */
	async requested(channelId: string, at: Date): Promise<void> {
		await this.allow(channelId, at);
		return this.resume(channelId);
	}

	/**
	 * Runs a person's action that may ask for a document's Planner (`requested`). The request lets
	 * the instructions waiting before it through at once, in storage, so a process that takes over
	 * meanwhile has them. Nothing of that document's is delivered until the action is done, so the
	 * Planner it brings takes the action's own work first.
	 */
	async during<T>(
		run: (requested: (channelId: string, at: Date) => void) => Promise<T>,
	): Promise<T> {
		let asked: Array<{ channelId: string; saved: Promise<void> }> = [];
		try {
			return await run((channelId, at) => {
				this.#acting.set(channelId, (this.#acting.get(channelId) ?? 0) + 1);
				let saved = this.allow(channelId, at).catch(err =>
					console.error("chopin: could not let automatic instructions reach the Planner -", err)
				);
				asked.push({ channelId, saved });
			});
		} finally {
			for (let { channelId, saved } of asked) {
				let left = this.#acting.get(channelId)! - 1;
				if (left) this.#acting.set(channelId, left);
				else this.#acting.delete(channelId);
				void saved.then(() => this.resume(channelId)).catch(err =>
					console.error("chopin: could not hand an automatic instruction to the Planner -", err)
				);
			}
		}
	}

	resume(channelId: string): Promise<void> {
		let previous = this.#working.get(channelId);
		if (previous) {
			this.#again.add(channelId);
			return previous;
		}
		let work = this.#drain(channelId).finally(() => {
			this.#working.delete(channelId);
			this.#again.delete(channelId);
		});
		this.#working.set(channelId, work);
		return work;
	}

	async #drain(channelId: string) {
		do {
			this.#again.delete(channelId);
			await this.#deliver(channelId);
		} while (this.#again.has(channelId));
	}

	async #deliver(channelId: string) {
		while (await this.deps.available(channelId)) {
			if (this.#acting.has(channelId)) return;
			let now = this.deps.now();
			let token = randomUUID();
			let lease = this.deps.lease();
			let instruction = await this.deps.store.claim(lease, {
				channelId,
				now,
				token,
				until: new Date(now.getTime() + CLAIM_MS),
			});
			if (!instruction) return;
			let { sending: sent, ...row } = instruction;
			let outcome: SystemDelivery = "later";
			try {
				if (sent) {
					// An earlier attempt may have sent its prompt before it stopped: never sent again.
					console.info(
						`chopin: automatic Planner instruction may have reached the Planner document=${channelId}`,
					);
					outcome = "done";
				} else {
					outcome = await this.deps.deliver(
						row,
						() =>
							this.deps.store.sending(lease, channelId, row.id, token, this.deps.now()).catch(
								err => {
									console.error("chopin: could not record an automatic instruction as sent -", err);
									return false;
								},
							),
					);
				}
			} finally {
				await this.deps.store.settle(
					lease,
					channelId,
					row.id,
					token,
					this.#delivered(row, outcome),
				);
			}
			if (outcome !== "done") return;
		}
	}

	/** Whether an attempt settles the instruction: an unsent one is tried again, a few times. */
	#delivered(row: PendingSystemInstruction, outcome: SystemDelivery) {
		let key = `${row.channelId}\n${row.id}`;
		if (outcome === "unsent") {
			let tries = (this.#unsent.get(key)?.tries ?? 0) + 1;
			if (tries < UNSENT_ATTEMPTS) {
				this.#unsent.set(key, { tries, expiresAt: row.expiresAt });
				return false;
			}
			console.info(
				`chopin: automatic Planner instruction dropped document=${row.channelId} reason=undeliverable`,
			);
		}
		if (outcome === "later") return false;
		this.#unsent.delete(key);
		return true;
	}

	async expire(now: Date) {
		for (let [key, { expiresAt }] of this.#unsent) {
			if (expiresAt <= now) this.#unsent.delete(key);
		}
		for (let channelId of await this.deps.store.expire(this.deps.lease(), now)) {
			console.info(`chopin: automatic Planner instructions expired document=${channelId}`);
		}
	}
}

/** An unkeyed instruction's request key: the same caller, words and focus are the same request. */
function contentKey(instruction: PendingSystemInstruction["instruction"]) {
	return createHash("sha256").update(JSON.stringify(instruction)).digest("hex");
}
