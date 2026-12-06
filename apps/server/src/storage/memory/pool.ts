import { conflict, missing } from "../errors";

import type {
	Lease,
	PoolCaps,
	PoolOs,
	PoolPairingKey,
	PoolScalerToken,
	PoolSize,
	PoolStatusToken,
} from "../model";
import type { PoolStore } from "../port";

function hex(value: Uint8Array): string {
	return Buffer.from(value).toString("hex");
}

export class MemoryPoolStore implements PoolStore {
	/** By digest, in hex. */
	#keys = new Map<string, PoolPairingKey>();
	#tokens = new Map<string, PoolStatusToken>();
	#scalerTokens = new Map<string, PoolScalerToken>();
	#caps = new Map<string, PoolCaps>();
	#sizes: Record<PoolOs, PoolSize> = { linux: { cores: 8 }, windows: { cores: 8 } };
	constructor(
		private userExists: (id: string) => boolean,
		private machineExists: (id: string) => boolean,
		/** Throws unless `lease` is held now. */
		private assertLease: (lease: Lease) => void,
	) {}
	async mintPairingKey(lease: Lease, key: Omit<PoolPairingKey, "usedAt" | "machineId">) {
		this.assertLease(lease);
		if (!this.userExists(key.createdBy)) throw missing(`user ${key.createdBy} does not exist`);
		if (this.#keys.has(hex(key.digest))) throw conflict("pairing key already exists");
		for (let [digest, value] of this.#keys) {
			if (value.label === key.label && !value.usedAt) this.#keys.delete(digest);
		}
		this.#keys.set(hex(key.digest), structuredClone(key));
	}
	async spendPairingKey(lease: Lease, digest: Uint8Array, label: string, now: Date) {
		this.assertLease(lease);
		let found = this.#keys.get(hex(digest));
		if (!found || found.usedAt || found.label !== label || found.expiresAt <= now) {
			return undefined;
		}
		found.usedAt = new Date(now);
		return found.id;
	}
	async pairedWith(keyId: string, machineId: string) {
		if (!this.machineExists(machineId)) throw missing(`machine ${machineId} does not exist`);
		for (let value of this.#keys.values()) if (value.id === keyId) value.machineId = machineId;
	}
	async createStatusToken(token: Omit<PoolStatusToken, "revokedAt">) {
		if (!this.userExists(token.createdBy)) throw missing(`user ${token.createdBy} does not exist`);
		if (
			this.#tokens.has(token.id)
			|| [...this.#tokens.values()].some(value => hex(value.digest) === hex(token.digest))
		) throw conflict("status token already exists");
		this.#tokens.set(token.id, structuredClone(token));
	}
	async revokeStatusToken(id: string, now: Date) {
		let found = this.#tokens.get(id);
		if (!found || found.revokedAt) return false;
		found.revokedAt = new Date(now);
		return true;
	}
	async statusToken(digest: Uint8Array) {
		let found = [...this.#tokens.values()].find(value =>
			!value.revokedAt && hex(value.digest) === hex(digest)
		);
		return found && structuredClone(found);
	}
	async createScalerToken(token: Omit<PoolScalerToken, "revokedAt">) {
		if (!this.userExists(token.createdBy)) throw missing(`user ${token.createdBy} does not exist`);
		if (
			this.#scalerTokens.has(token.id)
			|| [...this.#scalerTokens.values()].some(value => hex(value.digest) === hex(token.digest))
		) throw conflict("scaler token already exists");
		this.#scalerTokens.set(token.id, structuredClone(token));
	}
	async revokeScalerToken(id: string, now: Date) {
		let found = this.#scalerTokens.get(id);
		if (!found || found.revokedAt) return false;
		found.revokedAt = new Date(now);
		return true;
	}
	async scaled() {
		return [...this.#scalerTokens.values()].some(value => !value.revokedAt);
	}
	/** Whether the scaler token with this digest is live, read with no await before the caller's write. */
	scalerLive(digest: Uint8Array): boolean {
		return [...this.#scalerTokens.values()].some(value =>
			!value.revokedAt && hex(value.digest) === hex(digest)
		);
	}
	async scalerToken(digest: Uint8Array) {
		let found = [...this.#scalerTokens.values()].find(value =>
			!value.revokedAt && hex(value.digest) === hex(digest)
		);
		return found && structuredClone(found);
	}
	async caps() {
		return [...this.#caps.values()].map(value => ({ ...value }));
	}
	async setCaps(caps: PoolCaps) {
		if (!this.userExists(caps.userId)) throw missing(`user ${caps.userId} does not exist`);
		this.#caps.set(caps.userId, { ...caps });
	}
	async sizes() {
		return structuredClone(this.#sizes);
	}
	async setSize(os: PoolOs, cores: number, userId: string, now: Date) {
		if (!this.userExists(userId)) throw missing(`user ${userId} does not exist`);
		this.#sizes[os] = { cores, updatedAt: new Date(now), updatedBy: userId };
	}
}
