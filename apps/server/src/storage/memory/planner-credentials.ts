import { conflict, missing } from "../errors";

import type { Lease, PlannerCredential } from "../model";
import type { PlannerCredentialStanding, PlannerCredentialStore } from "../port";

function hex(value: Uint8Array): string {
	return Buffer.from(value).toString("hex");
}

function copy(value: PlannerCredential): PlannerCredential {
	return {
		...value,
		digest: new Uint8Array(value.digest),
		expiresAt: new Date(value.expiresAt),
		...value.createdAt ? { createdAt: new Date(value.createdAt) } : {},
		...value.machineTokenHash ? { machineTokenHash: new Uint8Array(value.machineTokenHash) } : {},
	};
}

export class MemoryPlannerCredentialStore implements PlannerCredentialStore {
	#credentials = new Map<string, PlannerCredential>();
	/** The credentials handed out for `machineId`, live or not, as their rows stand. */
	onMachine(machineId: string): PlannerCredential[] {
		return [...this.#credentials.values()].filter(value => value.machineId === machineId);
	}
	constructor(
		private deps: {
			assertLease: (lease: Lease) => void;
			machineExists: (id: string) => boolean;
			/** Whether `id` is a live machine whose token is `tokenHash`'s. */
			machineHolds: (id: string, tokenHash: Uint8Array) => boolean;
			channelExists: (id: string) => boolean;
			userExists: (id: string) => boolean;
			/** Whether machine `id` is there and the saved files it signed are still trusted. */
			signerStands: (id: string) => boolean;
			/** A document's archive time and last Planner reset; undefined once it is gone. */
			document: (id: string) => { archivedAt?: Date; plannerResetAt?: Date } | undefined;
			/** When the person was last signed out everywhere, if ever. */
			signedOutEverywhereAt: (userId: string) => Date | undefined;
			/** Their sign-out generation, and whether a sign-out everywhere of theirs is pending. */
			signOutGeneration: (userId: string) => { generation: number; pending: boolean };
			/**
			 * Whether login `id` is stored, of `userId`, unexpired at `at` (now where none is given) and
			 * still has its cookie.
			 */
			loginBrowsed: (id: string, userId: string | undefined, at: Date | undefined) => boolean;
		},
	) {}

	/**
	 * Whether a credential stands: its requester isn't being signed out everywhere, and wasn't since
	 * it was handed out: by their sign-out generation where it kept one, else by its time, one without
	 * a time counting as handed out before any such sign-out.
	 */
	#stands(value: PlannerCredential): boolean {
		if (value.requester === undefined) return true;
		let { generation, pending } = this.deps.signOutGeneration(value.requester);
		if (pending) return false;
		if (value.signOutGeneration !== undefined) return generation <= value.signOutGeneration;
		let at = this.deps.signedOutEverywhereAt(value.requester);
		return !at || !!value.createdAt && value.createdAt > at;
	}
	async put(credential: PlannerCredential, authorizedBy?: string) {
		if (!this.deps.machineExists(credential.machineId)) {
			throw missing(`machine ${credential.machineId} does not exist`);
		}
		if (!this.deps.channelExists(credential.channelId)) {
			throw missing(`channel ${credential.channelId} does not exist`);
		}
		if (credential.requester !== undefined && !this.deps.userExists(credential.requester)) {
			throw missing(`user ${credential.requester} does not exist`);
		}
		let key = hex(credential.digest);
		if (this.#credentials.has(key)) throw conflict("a Planner credential already has this digest");
		if (
			credential.machineTokenHash
			&& !this.deps.machineHolds(credential.machineId, credential.machineTokenHash)
		) return false;
		if (!this.#stands(credential)) return false;
		if (
			authorizedBy !== undefined
			&& !this.deps.loginBrowsed(authorizedBy, credential.requester, credential.createdAt)
		) return false;
		this.#credentials.set(key, copy(credential));
		return true;
	}
	/**
	 * Whether the credential with this digest is live now for `machineId` and `document`, under the
	 * machine's current token (`tokenHash`), or unbound for a machine whose token was never replaced.
	 */
	holds(
		digest: Uint8Array,
		machineId: string,
		document: string,
		tokenHash: Uint8Array,
		rotated: boolean,
	) {
		let found = this.#credentials.get(hex(digest));
		return !!found && found.machineId === machineId && found.channelId === document
			&& found.expiresAt.getTime() > Date.now()
			&& (found.machineTokenHash ? hex(found.machineTokenHash) === hex(tokenHash) : !rotated);
	}
	// Kept in this process, whose clock is the store's own.
	async find(digest: Uint8Array, now = new Date()) {
		let found = this.#credentials.get(hex(digest));
		return found && found.expiresAt > now && this.#stands(found) ? copy(found) : undefined;
	}
	async standing(
		digest: Uint8Array,
		tokenHash: Uint8Array,
		now = new Date(),
		signers?: readonly string[],
	): Promise<PlannerCredentialStanding | undefined> {
		let found = this.#credentials.get(hex(digest));
		if (!found || found.expiresAt <= now || !this.#stands(found)) return undefined;
		let document = this.deps.document(found.channelId);
		return {
			credential: copy(found),
			machineHolds: this.deps.machineHolds(found.machineId, tokenHash),
			...(document ? { document } : {}),
			...(signers === undefined
				? {}
				: { revokedSigners: signers.filter(id => !this.deps.signerStands(id)) }),
		};
	}
	async forDocument(machineId: string, channelId: string, now = new Date()) {
		return [...this.#credentials.values()]
			.filter(value =>
				value.machineId === machineId && value.channelId === channelId && value.expiresAt > now
				&& this.#stands(value)
			)
			.map(copy);
	}
	async live(now: Date) {
		return [...this.#credentials.values()]
			.filter(value => value.expiresAt > now && this.#stands(value))
			.map(copy);
	}
	async delete(digest: Uint8Array) {
		return this.#credentials.delete(hex(digest));
	}
	async deleteForMachine(lease: Lease, machineId: string, channelId?: string) {
		this.deps.assertLease(lease);
		let removed = 0;
		for (let [key, value] of this.#credentials) {
			if (
				value.machineId === machineId && (channelId === undefined || value.channelId === channelId)
			) {
				this.#credentials.delete(key);
				removed++;
			}
		}
		return removed;
	}
	async deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array) {
		this.deps.assertLease(lease);
		if (!this.deps.machineHolds(machineId, tokenHash)) return 0;
		let removed = 0;
		for (let [key, value] of this.#credentials) {
			if (
				value.machineId === machineId
				&& (!value.machineTokenHash || hex(value.machineTokenHash) !== hex(tokenHash))
			) {
				this.#credentials.delete(key);
				removed++;
			}
		}
		return removed;
	}
	async deleteExpired(now: Date) {
		let removed = 0;
		for (let [key, value] of this.#credentials) {
			if (value.expiresAt <= now) {
				this.#credentials.delete(key);
				removed++;
			}
		}
		return removed;
	}
	deleteChannel(channelId: string) {
		for (let [key, value] of this.#credentials) {
			if (value.channelId === channelId) this.#credentials.delete(key);
		}
	}
}
