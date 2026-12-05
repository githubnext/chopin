import type { Lease, PendingSystemInstruction } from "../model";
import type { SystemInstructionStore } from "../port";

type Row = {
	input: PendingSystemInstruction;
	claim?: { token: string; fence: number; until: Date };
	delivered?: true;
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
		if (!this.deps.live(input.channelId)) return { result: "closed" as const, expired: false };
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
		rows.set(input.key, { input: structuredClone(input) });
		return { result: "kept" as const, expired };
	}

	async seen(channelId: string, id: string, now: Date) {
		return [...this.#rooms.get(channelId)?.values() ?? []].some(row =>
			row.input.id === id && row.input.expiresAt > now
		);
	}

	async claim(lease: Lease, input: Parameters<SystemInstructionStore["claim"]>[1]) {
		this.deps.assertLease(lease);
		if (!this.deps.live(input.channelId)) return undefined;
		let row = [...this.#rooms.get(input.channelId)?.values() ?? []]
			.filter(row =>
				!row.delivered && row.input.expiresAt > input.now && row.input.queuedAt < input.before
			)
			.toSorted((a, b) =>
				a.input.queuedAt.getTime() - b.input.queuedAt.getTime()
				|| a.input.id.localeCompare(b.input.id)
			)[0];
		if (!row || row.claim && row.claim.fence === lease.fencing && row.claim.until > input.now) {
			return undefined;
		}
		row.claim = { token: input.token, fence: lease.fencing, until: input.until };
		return structuredClone(row.input);
	}

	async settle(lease: Lease, channelId: string, id: string, token: string, delivered: boolean) {
		this.deps.assertLease(lease);
		let row = [...this.#rooms.get(channelId)?.values() ?? []].find(row => row.input.id === id);
		if (!row || row.claim?.token !== token) return;
		delete row.claim;
		if (delivered) row.delivered = true;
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

	forget(channelId: string) {
		this.#rooms.delete(channelId);
	}
}
