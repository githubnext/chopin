import { timingSafeEqual } from "node:crypto";

import { conflict, missing } from "../errors";
import {
	OAUTH_CLIENT_IDLE_MS,
	OAUTH_DEVICE_KEPT_MS,
	OAUTH_GRANT_IDLE_MS,
	OAUTH_GRANT_MAX_MS,
	OAUTH_SIGN_OUT_KEPT_MS,
} from "../model";

import type { OAuthClientRecord, OAuthDeviceRecord, OAuthGrantRecord } from "../model";
import type { OAuthStore } from "../port";

function client(value: OAuthClientRecord): OAuthClientRecord {
	return {
		...value,
		redirectUris: [...value.redirectUris],
		createdAt: new Date(value.createdAt),
		usedAt: new Date(value.usedAt),
	};
}

function grant(value: OAuthGrantRecord): OAuthGrantRecord {
	return {
		...value,
		scopes: [...value.scopes],
		codeHash: new Uint8Array(value.codeHash),
		createdAt: new Date(value.createdAt),
		codeExpiresAt: new Date(value.codeExpiresAt),
		usedAt: new Date(value.usedAt),
		...(value.rotatedAt ? { rotatedAt: new Date(value.rotatedAt) } : {}),
		...(value.endedAt ? { endedAt: new Date(value.endedAt) } : {}),
		...(value.acknowledgedAt ? { acknowledgedAt: new Date(value.acknowledgedAt) } : {}),
	};
}

function device(value: OAuthDeviceRecord): OAuthDeviceRecord {
	return {
		...value,
		deviceHash: new Uint8Array(value.deviceHash),
		userCode: new Uint8Array(value.userCode),
		scopes: [...value.scopes],
		createdAt: new Date(value.createdAt),
		expiresAt: new Date(value.expiresAt),
		...(value.polledAt ? { polledAt: new Date(value.polledAt) } : {}),
		...(value.decidedAt ? { decidedAt: new Date(value.decidedAt) } : {}),
	};
}

function same(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && timingSafeEqual(left, right);
}

export class MemoryOAuthStore implements OAuthStore {
	#clients = new Map<string, OAuthClientRecord>();
	#grants = new Map<string, OAuthGrantRecord>();
	#signOuts = new Map<string, Date>();
	#devices: OAuthDeviceRecord[] = [];
	#proofs = new Map<string, Date>();
	constructor(
		private deps: {
			userExists: (id: string) => boolean;
			/**
			 * Whether the login is stored, of this person, unexpired at `at`, and still has its cookie
			 * (no browser signed out of it while work rested on it).
			 */
			loginLive: (sessionId: string, userId: string, at: Date) => boolean;
			/** Every stored login of the person. */
			logins: (userId: string) => string[];
			/** Whether a login is still stored, expired or not. */
			loginKept: (sessionId: string) => boolean;
			/** Whether GitHub's refusal of the person stands or is pending. */
			withheld: (userId: string) => boolean;
			/** Whether a GitHub refusal of the person is pending. */
			pending: (userId: string) => boolean;
		},
	) {}

	async client(id: string) {
		let found = this.#clients.get(id);
		return found && client(found);
	}
	async useClient(id: string, at: Date) {
		let found = this.#clients.get(id);
		if (found && found.usedAt < at) found.usedAt = new Date(at);
	}
	async approve(value: OAuthGrantRecord, registered: OAuthClientRecord) {
		return this.#approve(value, registered);
	}
	/** `approve`, with nothing awaited between its checks and its writes. */
	#approve(value: OAuthGrantRecord, registered: OAuthClientRecord): boolean {
		if (!this.deps.userExists(value.userId)) throw missing(`user ${value.userId} does not exist`);
		if (this.#grants.has(value.id)) throw conflict(`grant ${value.id} already exists`);
		for (let existing of this.#grants.values()) {
			if (same(existing.codeHash, value.codeHash)) throw conflict("code already issued");
		}
		if (
			!this.deps.loginLive(value.sessionId, value.userId, value.createdAt)
			|| this.#signOuts.has(value.sessionId)
			|| this.deps.withheld(value.userId)
		) return false;
		let stored = this.#clients.get(registered.id);
		if (!stored) this.#clients.set(registered.id, client(registered));
		else if (stored.usedAt < registered.usedAt) stored.usedAt = new Date(registered.usedAt);
		this.#grants.set(value.id, grant(value));
		return true;
	}
	async grant(id: string) {
		let found = this.#grants.get(id);
		return found && grant(found);
	}
	async grantNow(id: string, at: Date) {
		let found = this.#grants.get(id);
		return found && { grant: grant(found), now: new Date(at) };
	}
	async byCode(codeHash: Uint8Array) {
		for (let found of this.#grants.values()) {
			if (same(found.codeHash, codeHash)) return grant(found);
		}
		return undefined;
	}
	async redeem(id: string, at: Date, dpopJkt?: string) {
		let found = this.#grants.get(id);
		if (!found || found.generation !== 0 || found.endedAt || found.codeExpiresAt <= at) {
			return false;
		}
		if (this.deps.pending(found.userId)) return "pending" as const;
		found.generation = 1;
		found.rotatedAt = new Date(at);
		found.usedAt = new Date(at);
		if (dpopJkt !== undefined) found.dpopJkt = dpopJkt;
		return true;
	}
	async spendProof(digest: Uint8Array, until: Date) {
		let key = Buffer.from(digest).toString("hex");
		if (this.#proofs.has(key)) return false;
		this.#proofs.set(key, new Date(until));
		return true;
	}
	async rotate(id: string, from: number, at: Date) {
		let found = this.#grants.get(id);
		if (!found || from < 1 || found.generation !== from || found.endedAt) return false;
		if (this.deps.pending(found.userId)) return "pending" as const;
		found.generation = from + 1;
		found.rotatedAt = new Date(at);
		if (found.usedAt < at) found.usedAt = new Date(at);
		return true;
	}
	async standsAt(id: string, generation: number) {
		let found = this.#grants.get(id);
		if (!found || found.generation !== generation || found.endedAt) return false;
		return this.deps.pending(found.userId) ? "pending" as const : true;
	}
	async revoke(id: string, at: Date) {
		let found = this.#grants.get(id);
		if (!found || found.endedAt) return false;
		found.endedAt = new Date(at);
		return true;
	}
	async acknowledge(id: string, at: Date) {
		let found = this.#grants.get(id);
		if (!found || found.generation === 0 || found.endedAt || found.acknowledgedAt) return false;
		found.acknowledgedAt = new Date(at);
		return true;
	}
	async signOut(sessionId: string, at: Date) {
		return this.signedOut(sessionId, at);
	}
	/**
	 * `signOut` in the caller's own step, with nothing awaited, so a login's end ends what it approved
	 * together with whatever else that step changes.
	 */
	signedOut(sessionId: string, at: Date): number {
		if (!this.#signOuts.has(sessionId)) this.#signOuts.set(sessionId, new Date(at));
		let ended = 0;
		for (let found of this.#grants.values()) {
			if (found.sessionId !== sessionId || found.endedAt) continue;
			found.endedAt = new Date(at);
			ended++;
		}
		return ended;
	}
	/**
	 * Ends every grant of `userId`, and refuses approvals in every login they have now, as a GitHub
	 * refusal of them does, in the same write.
	 */
	endFor(userId: string, at: Date): number {
		for (let sessionId of this.deps.logins(userId)) {
			if (!this.#signOuts.has(sessionId)) this.#signOuts.set(sessionId, new Date(at));
		}
		let ended = 0;
		for (let found of this.#grants.values()) {
			if (found.userId !== userId || found.endedAt) continue;
			found.endedAt = new Date(at);
			ended++;
		}
		return ended;
	}
	async list(userId: string) {
		return [...this.#grants.values()]
			.filter(found => found.userId === userId && found.generation > 0 && !found.endedAt)
			.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.map(grant);
	}
	async startDevice(request: OAuthDeviceRecord, limit: number) {
		for (let found of this.#devices) {
			if (same(found.userCode, request.userCode)) throw conflict("user code already issued");
			if (same(found.deviceHash, request.deviceHash)) throw conflict("device code already issued");
		}
		// Every request not expired when this one began counts, whenever it began.
		let waiting = this.#devices.filter(found => found.expiresAt > request.createdAt).length;
		if (waiting >= limit) return false;
		this.#devices.push(device(request));
		return true;
	}
	async device(deviceHash: Uint8Array) {
		let found = this.#devices.find(candidate => same(candidate.deviceHash, deviceHash));
		return found && device(found);
	}
	async deviceByUserCode(userCode: Uint8Array) {
		let found = this.#devices.find(candidate => same(candidate.userCode, userCode));
		return found && device(found);
	}
	async approveDevice(
		deviceHash: Uint8Array,
		value: OAuthGrantRecord,
		registered: OAuthClientRecord,
	) {
		let found = this.#devices.find(candidate => same(candidate.deviceHash, deviceHash));
		if (!found || found.decision || found.expiresAt <= value.createdAt) return "decided" as const;
		if (!this.#approve(value, registered)) return "refused" as const;
		found.decision = "approved";
		found.decidedAt = new Date(value.createdAt);
		found.grantId = value.id;
		return "approved" as const;
	}
	async denyDevice(deviceHash: Uint8Array, at: Date) {
		let found = this.#devices.find(candidate => same(candidate.deviceHash, deviceHash));
		if (!found || found.decision || found.expiresAt <= at) return false;
		found.decision = "denied";
		found.decidedAt = new Date(at);
		return true;
	}
	async pollDevice(deviceHash: Uint8Array, at: Date) {
		let found = this.#devices.find(candidate => same(candidate.deviceHash, deviceHash));
		if (!found) return undefined;
		let slowDown = !!found.polledAt
			&& at.getTime() - found.polledAt.getTime() < found.intervalSeconds * 1_000;
		if (slowDown) found.intervalSeconds += 5;
		found.polledAt = new Date(at);
		return { slowDown, intervalSeconds: found.intervalSeconds };
	}
	async sweep(now: Date) {
		let removed = 0;
		let devices = this.#devices.length;
		this.#devices = this.#devices.filter(found =>
			found.expiresAt.getTime() > now.getTime() - OAUTH_DEVICE_KEPT_MS
		);
		removed += devices - this.#devices.length;
		let forgotten = (owner: OAuthClientRecord) =>
			owner.usedAt.getTime() <= now.getTime() - OAUTH_CLIENT_IDLE_MS;
		for (let [id, found] of this.#grants) {
			let owner = this.#clients.get(found.clientId);
			if (
				owner && !forgotten(owner)
				&& !found.endedAt
				&& (found.generation > 0 || found.codeExpiresAt > now)
				&& found.usedAt.getTime() > now.getTime() - OAUTH_GRANT_IDLE_MS
				&& found.createdAt.getTime() > now.getTime() - OAUTH_GRANT_MAX_MS
			) continue;
			this.#grants.delete(id);
			removed++;
		}
		for (let [id, found] of this.#clients) {
			if (!forgotten(found)) continue;
			this.#clients.delete(id);
			removed++;
		}
		for (let [id, at] of this.#signOuts) {
			if (at.getTime() > now.getTime() - OAUTH_SIGN_OUT_KEPT_MS || this.deps.loginKept(id)) {
				continue;
			}
			this.#signOuts.delete(id);
			removed++;
		}
		for (let [key, until] of this.#proofs) {
			if (until > now) continue;
			this.#proofs.delete(key);
			removed++;
		}
		return removed;
	}
}
