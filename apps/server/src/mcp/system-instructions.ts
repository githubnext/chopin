import { createHash, randomUUID } from "node:crypto";

import type { Lease, PendingSystemInstruction } from "../storage/model";
import type { SystemInstructionStore } from "../storage/port";

const CAPACITY = 10;
const TTL_MS = 60 * 60_000;
const CLAIM_MS = 60_000;

export class PendingSystemInstructions {
	#after = new Map<string, Date>();
	#working = new Map<string, Promise<void>>();
	#again = new Set<string>();

	constructor(
		private deps: {
			store: SystemInstructionStore;
			lease: () => Lease;
			now: () => Date;
			available: (channelId: string) => Promise<boolean>;
			deliver: (instruction: PendingSystemInstruction) => Promise<boolean>;
		},
	) {}

	seen(channelId: string, entryId: string) {
		return this.deps.store.seen(channelId, entryId, this.deps.now());
	}

	async keep(
		input: Pick<PendingSystemInstruction, "channelId" | "id" | "instruction">,
		keyed: boolean,
	) {
		let queuedAt = this.deps.now();
		let key = keyed
			? input.id
			: createHash("sha256").update(JSON.stringify(input.instruction)).digest("hex");
		let { result, expired } = await this.deps.store.keep(this.deps.lease(), {
			...input,
			key,
			queuedAt,
			expiresAt: new Date(queuedAt.getTime() + TTL_MS),
		}, CAPACITY);
		if (expired) {
			console.info(`chopin: automatic Planner instructions expired document=${input.channelId}`);
		}
		return result;
	}

	requested(channelId: string, at: Date): Promise<void> {
		let previous = this.#after.get(channelId);
		if (!previous || at > previous) this.#after.set(channelId, at);
		return this.resume(channelId);
	}

	resume(channelId: string): Promise<void> {
		if (!this.#after.has(channelId)) return Promise.resolve();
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
			let before = this.#after.get(channelId);
			if (!before) return;
			let now = this.deps.now();
			let token = randomUUID();
			let lease = this.deps.lease();
			let instruction = await this.deps.store.claim(lease, {
				channelId,
				before,
				now,
				token,
				until: new Date(now.getTime() + CLAIM_MS),
			});
			if (!instruction) return;
			let delivered = false;
			try {
				delivered = await this.deps.deliver(instruction);
			} finally {
				await this.deps.store.settle(lease, channelId, instruction.id, token, delivered);
			}
			if (!delivered) return;
		}
	}

	async expire(now: Date) {
		for (let [channelId, at] of this.#after) {
			if (at.getTime() + TTL_MS <= now.getTime()) this.#after.delete(channelId);
		}
		for (let channelId of await this.deps.store.expire(this.deps.lease(), now)) {
			console.info(`chopin: automatic Planner instructions expired document=${channelId}`);
		}
	}
}
