import type { Lease, PendingSystemInstruction } from "../model";
import type { SystemInstructionStore } from "../port";

type Row = {
	input: PendingSystemInstruction;
	eligible?: true;
	claim?: { token: string; fence: number; until: Date };
	sending?: true;
	delivered?: true;
	unsentTries?: number;
};

export class MemorySystemInstructionStore implements SystemInstructionStore {
	#rooms = new Map<string, Map<string, Row>>();

	constructor(
		private deps: {
			live: (channelId: string) => boolean;
			assertLease: (lease: Lease) => void;
		},
	) {}

	async keep(lease: Lease, input: PendingSystemInstruction, limit: number) {
		this.deps.assertLease(lease);
		let focus = input.instruction.focus?.channelId;
		if (!this.deps.live(input.channelId) || focus !== undefined && !this.deps.live(focus)) {
			return { result: "closed" as const, expired: false };
		}
		let rows = this.#rooms.get(input.channelId) ?? new Map<string, Row>();
		this.#rooms.set(input.channelId, rows);
		let expired = false;
		for (let [key, row] of rows) {
			if (row.input.expiresAt > input.queuedAt) continue;
			if (!row.delivered) expired = true;
			rows.delete(key);
		}
		let same = rows.get(input.key);
		if (same && (!same.delivered || same.input.id === input.id)) {
			return { result: "kept" as const, expired };
		}
		if ([...rows.values()].filter(row => !row.delivered).length >= limit) {
			return { result: "full" as const, expired };
		}
		rows.set(input.key, {
			input: structuredClone(input),
			...input.eligible ? { eligible: true } : {},
		});
		return { result: "kept" as const, expired };
	}

	async seen(channelId: string, id: string, now: Date) {
		return [...this.#rooms.get(channelId)?.values() ?? []].some(row =>
			row.input.id === id && row.input.expiresAt > now
		);
	}

	async waiting(channelId: string, key: string, now: Date) {
		let row = this.#rooms.get(channelId)?.get(key);
		return !!row && !row.delivered && row.input.expiresAt > now;
	}

	async allow(lease: Lease, channelId: string, before: Date) {
		this.deps.assertLease(lease);
		for (let row of this.#rooms.get(channelId)?.values() ?? []) {
			if (!row.delivered && row.input.queuedAt < before) row.eligible = true;
		}
	}

	async claim(lease: Lease, input: Parameters<SystemInstructionStore["claim"]>[1]) {
		this.deps.assertLease(lease);
		if (!this.deps.live(input.channelId)) return undefined;
		let row = [...this.#rooms.get(input.channelId)?.values() ?? []]
			.filter(row => !row.delivered && row.eligible && row.input.expiresAt > input.now)
			.toSorted((a, b) =>
				a.input.queuedAt.getTime() - b.input.queuedAt.getTime()
				|| a.input.id.localeCompare(b.input.id)
			)[0];
		if (!row || row.claim && row.claim.fence === lease.fencing && row.claim.until > input.now) {
			return undefined;
		}
		row.claim = { token: input.token, fence: lease.fencing, until: input.until };
		return {
			...structuredClone(row.input),
			sending: !!row.sending,
			unsentTries: row.unsentTries ?? 0,
		};
	}

	async sending(lease: Lease, channelId: string, id: string, token: string, now: Date) {
		this.deps.assertLease(lease);
		let row = this.#find(channelId, id);
		if (!row || row.delivered || row.claim?.token !== token || row.input.expiresAt <= now) {
			return false;
		}
		row.sending = true;
		return true;
	}

	async settle(
		lease: Lease,
		channelId: string,
		id: string,
		token: string,
		outcome: "delivered" | "waiting" | "unsent",
	) {
		this.deps.assertLease(lease);
		let row = this.#find(channelId, id);
		if (!row || row.claim?.token !== token) return;
		delete row.claim;
		if (outcome === "delivered") {
			row.delivered = true;
			return;
		}
		delete row.sending;
		if (outcome === "unsent") row.unsentTries = (row.unsentTries ?? 0) + 1;
	}

	async expire(lease: Lease, now: Date) {
		this.deps.assertLease(lease);
		let expired = new Set<string>();
		for (let [channelId, rows] of this.#rooms) {
			for (let [key, row] of rows) {
				if (row.input.expiresAt > now) continue;
				if (!row.delivered) expired.add(channelId);
				rows.delete(key);
			}
			if (!rows.size) this.#rooms.delete(channelId);
		}
		return [...expired];
	}

	/** Drops what document `channelId` holds, and what other documents hold with it as focus. */
	forget(channelId: string) {
		this.#rooms.delete(channelId);
		for (let rows of this.#rooms.values()) {
			for (let [key, row] of rows) {
				if (row.input.instruction.focus?.channelId === channelId) rows.delete(key);
			}
		}
	}

	#find(channelId: string, id: string) {
		return [...this.#rooms.get(channelId)?.values() ?? []].find(row => row.input.id === id);
	}
}
