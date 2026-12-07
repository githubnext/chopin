import { AI_PROVIDERS } from "@chopin/protocol/ai-credentials";

import { conflict, missing } from "../errors";

import type { AiCutoffs } from "../ai-cutoffs";
import type { AiCredentialRecord, AiPlaceholder, Lease } from "../model";
import type { AiCredentialStore, AiPlaceholderStore } from "../port";

function hex(value: Uint8Array): string {
	return Buffer.from(value).toString("hex");
}

/** The lineage each write of a credential's sealed values takes, as PostgreSQL's sequence gives it. */
let lineages = 0;

function copyCredential(value: AiCredentialRecord): AiCredentialRecord {
	return {
		...value,
		...(value.ciphertext ? { ciphertext: new Uint8Array(value.ciphertext) } : {}),
		...(value.tokens ? { tokens: new Uint8Array(value.tokens) } : {}),
		...(value.accountMac ? { accountMac: new Uint8Array(value.accountMac) } : {}),
		updatedAt: new Date(value.updatedAt),
		...(value.lastUsedAt ? { lastUsedAt: new Date(value.lastUsedAt) } : {}),
		...(value.rejectedAt ? { rejectedAt: new Date(value.rejectedAt) } : {}),
	};
}

function copyPlaceholder(value: AiPlaceholder): AiPlaceholder {
	return {
		...value,
		digest: new Uint8Array(value.digest),
		launchDigest: new Uint8Array(value.launchDigest),
		expiresAt: new Date(value.expiresAt),
		...value.createdAt ? { createdAt: new Date(value.createdAt) } : {},
		...value.machineTokenHash ? { machineTokenHash: new Uint8Array(value.machineTokenHash) } : {},
	};
}

export class MemoryAiCredentialStore implements AiCredentialStore {
	#records = new Map<string, AiCredentialRecord>();
	constructor(
		private deps: {
			userExists: (id: string) => boolean;
			/** Throws unless `lease` is held now, as every cutoff must be written under it. */
			assertLease: (lease: Lease) => void;
			cutoffs: AiCutoffs;
			/** Throws where a value about to be written is sealed under a fenced form. */
			admit?: (bytes: Uint8Array | undefined, kept: readonly (Uint8Array | undefined)[]) => void;
			/** Removes the custody record of `attempt`, the attempt a write settles. */
			settled?: (attempt: string | undefined) => void;
		},
	) {}
	/** Every credential kept, for a census. */
	all(): AiCredentialRecord[] {
		return [...this.#records.values()].map(copyCredential);
	}
	/** Refused where `record`'s values written over `before`'s are sealed under a fenced form. */
	#admit(record: AiCredentialRecord, before: AiCredentialRecord | undefined) {
		let kept = [before?.ciphertext, before?.tokens];
		this.deps.admit?.(record.ciphertext, kept);
		this.deps.admit?.(record.tokens, kept);
	}
	async put(lease: Lease, record: AiCredentialRecord) {
		this.deps.assertLease(lease);
		if (!this.deps.userExists(record.userId)) throw missing(`user ${record.userId} does not exist`);
		this.#admit(record, this.#records.get(`${record.userId}\n${record.provider}`));
		this.#records.set(`${record.userId}\n${record.provider}`, written(record));
		this.deps.cutoffs.cut(record.userId);
	}
	async get(userId: string, provider: AiCredentialRecord["provider"]) {
		let found = this.#records.get(`${userId}\n${provider}`);
		return found && copyCredential(found);
	}
	async list(userId: string) {
		return [...this.#records.values()]
			.filter(record => record.userId === userId)
			.sort((left, right) =>
				AI_PROVIDERS.indexOf(left.provider) - AI_PROVIDERS.indexOf(right.provider)
			)
			.map(copyCredential);
	}
	async delete(lease: Lease, userId: string, provider: AiCredentialRecord["provider"]) {
		this.deps.assertLease(lease);
		let removed = this.#records.delete(`${userId}\n${provider}`);
		this.deps.cutoffs.cut(userId);
		return removed;
	}
	async used(record: AiCredentialRecord, at: Date) {
		let found = this.#same(record);
		if (found && (!found.lastUsedAt || found.lastUsedAt < at)) found.lastUsedAt = new Date(at);
	}
	async rejected(record: AiCredentialRecord, at: Date) {
		let found = this.#unchanged(record);
		if (!found || found.rejectedAt) return false;
		found.rejectedAt = new Date(at);
		this.deps.cutoffs.cut(record.userId);
		return true;
	}
	async refreshed(
		lease: Lease,
		record: AiCredentialRecord,
		tokens: Uint8Array,
		attempt?: string,
		rebind?: (current: AiCredentialRecord) => Uint8Array | undefined,
	) {
		this.deps.assertLease(lease);
		let found = this.#unchanged(record);
		if (!found) return false;
		this.deps.admit?.(tokens, [found.ciphertext, found.tokens]);
		let mac = rebind?.(copyCredential(found));
		found.tokens = new Uint8Array(tokens);
		if (mac) found.accountMac = new Uint8Array(mac);
		found.lineage = ++lineages;
		this.deps.settled?.(attempt);
		return true;
	}
	async signedIn(
		lease: Lease,
		record: AiCredentialRecord,
		replaced: AiCredentialRecord | undefined,
		attempt?: string,
		replacing?: (current: AiCredentialRecord) => boolean,
	) {
		this.deps.assertLease(lease);
		if (!this.deps.userExists(record.userId)) throw missing(`user ${record.userId} does not exist`);
		let key = `${record.userId}\n${record.provider}`;
		let stored = this.#records.get(key);
		let current = replaced
			? !!stored && stored.updatedAt.getTime() === replaced.updatedAt.getTime()
				&& (replacing
					? replacing(copyCredential(stored))
					: sameBytes(stored.ciphertext, replaced.ciphertext))
			: !stored;
		try {
			if (current) {
				this.#admit(record, this.#records.get(key));
				this.#records.set(key, written(record));
				this.deps.settled?.(attempt);
			}
		} finally {
			// Counted whether or not it was written, as PostgreSQL's counts every write that settles.
			this.deps.cutoffs.cut(record.userId);
		}
		return current;
	}
	async moved(
		lease: Lease,
		read: AiCredentialRecord,
		next: {
			ciphertext?: Uint8Array;
			tokens?: Uint8Array;
			account: string;
			accountMac: Uint8Array;
			tokensBound: boolean;
		},
	) {
		this.deps.assertLease(lease);
		let found = this.#records.get(`${read.userId}\n${read.provider}`);
		if (
			!found || found.updatedAt.getTime() !== read.updatedAt.getTime()
			|| !sameBytes(found.ciphertext, read.ciphertext) || !sameBytes(found.tokens, read.tokens)
			|| found.account !== read.account || !sameBytes(found.accountMac, read.accountMac)
		) return false;
		this.#admit({ ...found, ...next }, found);
		// Its lineage and time stay.
		found.ciphertext = next.ciphertext && new Uint8Array(next.ciphertext);
		found.tokens = next.tokens && new Uint8Array(next.tokens);
		if (!found.ciphertext) delete found.ciphertext;
		if (!found.tokens) delete found.tokens;
		found.account = next.account;
		found.accountMac = new Uint8Array(next.accountMac);
		found.tokensBound = next.tokensBound;
		return true;
	}
	/**
	 * The stored row while it is still the connection `record` was read as, for its use: connected at
	 * the same time, with the same sealed secret or the lineage it was read with, which a move keeps.
	 */
	#same(record: AiCredentialRecord) {
		let found = this.#records.get(`${record.userId}\n${record.provider}`);
		if (!found || found.updatedAt.getTime() !== record.updatedAt.getTime()) return undefined;
		return sameBytes(found.ciphertext, record.ciphertext)
				|| (record.lineage !== undefined && found.lineage === record.lineage)
			? found
			: undefined;
	}
	/** The stored row while it keeps the values `record` was read with, a move since aside. */
	#unchanged(record: AiCredentialRecord) {
		let found = this.#records.get(`${record.userId}\n${record.provider}`);
		if (!found || found.updatedAt.getTime() !== record.updatedAt.getTime()) return undefined;
		if (record.lineage !== undefined) return found.lineage === record.lineage ? found : undefined;
		return sameBytes(found.ciphertext, record.ciphertext) && sameBytes(found.tokens, record.tokens)
			? found
			: undefined;
	}
	version(userId: string) {
		return this.deps.cutoffs.person(userId);
	}
}

function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
	return left && right ? Buffer.from(left).equals(right) : !left && !right;
}

/** `record` as a write of its sealed values stores it: with a lineage of its own. */
function written(record: AiCredentialRecord): AiCredentialRecord {
	return {
		...copyCredential(record),
		tokensBound: record.tokensBound ?? false,
		lineage: ++lineages,
	};
}

export class MemoryAiPlaceholderStore implements AiPlaceholderStore {
	#placeholders = new Map<string, AiPlaceholder>();
	/** The placeholders of AI launches on `machineId`, as their rows stand. */
	onMachine(machineId: string): AiPlaceholder[] {
		return [...this.#placeholders.values()].filter(value => value.machineId === machineId);
	}
	constructor(
		private deps: {
			userExists: (id: string) => boolean;
			/** Throws unless `lease` is held now, as every cutoff must be written under it. */
			assertLease: (lease: Lease) => void;
			machineExists: (id: string) => boolean;
			/** Whether `id` is a live machine whose token is `tokenHash`'s. */
			machineHolds: (id: string, tokenHash: Uint8Array) => boolean;
			channelExists: (id: string) => boolean;
			/** A document's archive generation while it is open, else undefined. */
			generation: (channelId: string) => number | undefined;
			cutoffs: AiCutoffs;
		},
	) {}
	async put(placeholders: AiPlaceholder[]) {
		let keys = new Set<string>();
		for (let placeholder of placeholders) {
			if (!this.deps.userExists(placeholder.userId)) {
				throw missing(`user ${placeholder.userId} does not exist`);
			}
			if (placeholder.machineId && !this.deps.machineExists(placeholder.machineId)) {
				throw missing(`machine ${placeholder.machineId} does not exist`);
			}
			if (placeholder.channelId && !this.deps.channelExists(placeholder.channelId)) {
				throw missing(`channel ${placeholder.channelId} does not exist`);
			}
			let key = hex(placeholder.digest);
			if (this.#placeholders.has(key) || keys.has(key)) {
				throw conflict("a placeholder already has this digest");
			}
			keys.add(key);
		}
		if (
			placeholders.some(placeholder =>
				placeholder.channelId
					&& this.deps.generation(placeholder.channelId) !== placeholder.generation
				|| placeholder.machineId && placeholder.machineTokenHash
					&& !this.deps.machineHolds(placeholder.machineId, placeholder.machineTokenHash)
			)
		) return false;
		for (let placeholder of placeholders) {
			this.#placeholders.set(hex(placeholder.digest), copyPlaceholder(placeholder));
		}
		return true;
	}
	async generation(channelId: string) {
		return this.deps.generation(channelId);
	}
	async find(digest: Uint8Array, now: Date) {
		let found = this.#placeholders.get(hex(digest));
		return found && found.expiresAt > now ? copyPlaceholder(found) : undefined;
	}
	async findLaunch(launchDigest: Uint8Array, now: Date) {
		for (let value of this.#placeholders.values()) {
			if (value.expiresAt > now && sameBytes(value.launchDigest, launchDigest)) {
				return copyPlaceholder(value);
			}
		}
		return undefined;
	}
	async owned(now: Date) {
		let launches = new Map<
			string,
			Pick<AiPlaceholder, "launchId" | "owner" | "channelId" | "machineId">
		>();
		for (let value of this.#placeholders.values()) {
			if (!value.owner || value.expiresAt <= now || launches.has(value.launchId)) continue;
			launches.set(value.launchId, {
				launchId: value.launchId,
				owner: value.owner,
				...(value.channelId ? { channelId: value.channelId } : {}),
				...(value.machineId ? { machineId: value.machineId } : {}),
			});
		}
		return [...launches.values()];
	}
	async deleteLaunch(lease: Lease, launchId: string) {
		this.deps.assertLease(lease);
		return this.#cut(this.#deleteWhere(value => value.launchId === launchId));
	}
	async deleteHeldLaunch(lease: Lease, launchDigest: Uint8Array, machineId: string) {
		this.deps.assertLease(lease);
		return this.#cut(
			this.#deleteWhere(value =>
				value.machineId === machineId && sameBytes(value.launchDigest, launchDigest)
			),
		);
	}
	async deleteForMachine(lease: Lease, machineId: string) {
		this.deps.assertLease(lease);
		return this.#cut(this.#deleteWhere(value => value.machineId === machineId));
	}
	async deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array) {
		this.deps.assertLease(lease);
		return this.#cut(
			this.#deleteWhere(value =>
				value.machineId === machineId
				&& (!value.machineTokenHash || !sameBytes(value.machineTokenHash, tokenHash))
			),
		);
	}
	async deleteExpired(now: Date) {
		return this.#deleteWhere(value => value.expiresAt <= now);
	}
	deleteChannel(channelId: string) {
		this.#cut(this.#deleteWhere(value => value.channelId === channelId));
	}
	cutoffs() {
		return this.deps.cutoffs.all();
	}
	#cut(removed: number) {
		this.deps.cutoffs.cut();
		return removed;
	}
	#deleteWhere(matches: (value: AiPlaceholder) => boolean) {
		let removed = 0;
		for (let [key, value] of this.#placeholders) {
			if (!matches(value)) continue;
			this.#placeholders.delete(key);
			removed++;
		}
		return removed;
	}
}
