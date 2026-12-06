import { createHash, randomUUID } from "node:crypto";

import type { Lease, PendingSystemInstruction } from "../storage/model";
import type { SystemInstructionStore } from "../storage/port";

/** How many automatic instructions may wait for one document's sleeping Planner. */
export const MAX_WAITING_SYSTEM_INSTRUCTIONS = 10;
const TTL_MS = 60 * 60_000;
const CLAIM_MS = 60_000;
/**
 * Turns that may end before an instruction's prompt goes out before it is dropped, counted with the
 * instruction, so a restart doesn't start the count again.
 */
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
	/** Each document's `allow` write under way, and the latest time asked of it meanwhile. */
	#allows = new Map<string, { latest: Date; done: Promise<unknown> }>();
	/** Each document's `allow` write a resume waits for (`during`): one resume per write. */
	#resumeAfter = new Map<string, Promise<unknown>>();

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

	/**
	 * Keeps an instruction until its Planner can take it. `asked` is for one that follows from work a
	 * person already asked for: it doesn't wait for a later request.
	 */
	async keep(
		input: Pick<PendingSystemInstruction, "channelId" | "id" | "instruction">,
		keyed: boolean,
		asked = false,
	) {
		let queuedAt = this.deps.now();
		let { result, expired } = await this.deps.store.keep(this.deps.lease(), {
			...input,
			key: keyed ? input.id : contentKey(input.instruction),
			queuedAt,
			expiresAt: new Date(queuedAt.getTime() + TTL_MS),
			...(asked ? { eligible: true as const } : {}),
		}, MAX_WAITING_SYSTEM_INSTRUCTIONS);
		if (expired) {
			console.info(`chopin: automatic Planner instructions expired document=${input.channelId}`);
		}
		return result;
	}

	/**
	 * A person asked for work at `at`: what waited before then may reach the Planner. One write per
	 * document at a time (`#allowing`): an ask that comes while one is written is taken by the next,
	 * at the latest time asked, and settles with it, so asks never stack writes on storage.
	 */
	async allow(channelId: string, at: Date): Promise<void> {
		let failed = await this.#allowing(channelId, at);
		if (failed !== undefined) throw failed;
	}

	/**
	 * The write `allow` shares for a document: entered before anything of it runs, so even a lease
	 * refused at once ends it and lets the next ask write again. Never rejects: it resolves with what
	 * failed, so the many asks that wait on it attach nothing that outlives them.
	 */
	#allowing(channelId: string, at: Date): Promise<unknown> {
		let pending = this.#allows.get(channelId);
		if (pending) {
			if (at > pending.latest) pending.latest = at;
			return pending.done;
		}
		let started: { latest: Date; done: Promise<unknown> } = {
			latest: at,
			done: Promise.resolve(undefined),
		};
		this.#allows.set(channelId, started);
		started.done = (async () => {
			try {
				let written: Date | undefined;
				while (written === undefined || started.latest > written) {
					written = started.latest;
					await this.deps.store.allow(this.deps.lease(), channelId, written);
				}
				return undefined;
			} catch (error) {
				console.error("chopin: could not let automatic instructions reach the Planner -", error);
				return error ?? new Error("The automatic instructions could not be let through.");
			} finally {
				if (this.#allows.get(channelId) === started) this.#allows.delete(channelId);
			}
		})();
		return started.done;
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
		let asked: string[] = [];
		try {
			return await run((channelId, at) => {
				this.#acting.set(channelId, (this.#acting.get(channelId) ?? 0) + 1);
				// Shared and never rejecting: this action attaches nothing to it.
				void this.#allowing(channelId, at);
				asked.push(channelId);
			});
		} finally {
			for (let channelId of asked) {
				let left = this.#acting.get(channelId)! - 1;
				if (left) this.#acting.set(channelId, left);
				else this.#acting.delete(channelId);
				let resume = () =>
					this.resume(channelId).catch(err =>
						console.error("chopin: could not hand an automatic instruction to the Planner -", err)
					);
				// One resume waits for each write, however many actions that asked in it end meanwhile.
				let write = this.#allows.get(channelId)?.done;
				if (!write) {
					void resume();
					continue;
				}
				if (this.#resumeAfter.get(channelId) === write) continue;
				this.#resumeAfter.set(channelId, write);
				void write.then(() => {
					if (this.#resumeAfter.get(channelId) === write) this.#resumeAfter.delete(channelId);
					return resume();
				});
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
			let { sending: sent, unsentTries, ...row } = instruction;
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
					this.#settled(row, unsentTries, outcome),
				);
			}
			if (outcome !== "done") return;
		}
	}

	/** How an attempt settles the instruction: an unsent one is tried again, a few times in all. */
	#settled(row: PendingSystemInstruction, unsentTries: number, outcome: SystemDelivery) {
		if (outcome === "later") return "waiting";
		if (outcome === "unsent" && unsentTries + 1 < UNSENT_ATTEMPTS) return "unsent";
		if (outcome === "unsent") {
			console.info(
				`chopin: automatic Planner instruction dropped document=${row.channelId} reason=undeliverable`,
			);
		}
		return "delivered";
	}

	async expire(now: Date) {
		for (let channelId of await this.deps.store.expire(this.deps.lease(), now)) {
			console.info(`chopin: automatic Planner instructions expired document=${channelId}`);
		}
	}
}

/** An unkeyed instruction's request key: the same caller, words and focus are the same request. */
function contentKey(instruction: PendingSystemInstruction["instruction"]) {
	return createHash("sha256").update(JSON.stringify(instruction)).digest("hex");
}
