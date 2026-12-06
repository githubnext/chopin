import { unavailable } from "../errors";

import type { Lease } from "../model";
import type { GitHubRefusalStore } from "../port";

export class MemoryGitHubRefusalStore implements GitHubRefusalStore {
	#people = new Map<string, { refusedAt?: Date; signedInAt?: Date }>();
	/** When GitHub last refused each person; a sign-in never clears it. */
	#lastRefused = new Map<string, Date>();
	constructor(
		private deps: {
			userExists: (id: string) => boolean;
			assertLease: (held: Lease) => void;
			/** Ends every OAuth grant of the person, with the refusal. */
			endGrants: (userId: string, at: Date) => unknown;
		},
	) {}
	async refuse(userId: string, at: Date, signedInAt: Date, lease?: Lease) {
		if (lease) {
			try {
				this.deps.assertLease(lease);
			} catch (err) {
				throw unavailable("recording a refusal needs the writer lease", err);
			}
		}
		if (!this.deps.userExists(userId)) return false;
		let person = this.#people.get(userId) ?? {};
		if (person.signedInAt && person.signedInAt > signedInAt) return false;
		this.#people.set(userId, { ...person, refusedAt: new Date(at) });
		let last = this.#lastRefused.get(userId);
		if (!last || last < at) this.#lastRefused.set(userId, new Date(at));
		this.deps.endGrants(userId, at);
		return true;
	}
	/** Whether GitHub's refusal of the person stands, read at once. */
	refusedNow(userId: string): boolean {
		return !!this.#people.get(userId)?.refusedAt;
	}
	/** `refusedAt`, read at once, for a check and a change made in one step. */
	refusedAtNow(userId: string): Date | undefined {
		let at = this.#people.get(userId)?.refusedAt;
		return at && new Date(at);
	}
	async refusedAt(userId: string) {
		let at = this.#people.get(userId)?.refusedAt;
		return at && new Date(at);
	}
	async lastRefusedAt(userId: string) {
		let at = this.#lastRefused.get(userId);
		return at && new Date(at);
	}
	async refusal(userId: string) {
		let refusedAt = this.#people.get(userId)?.refusedAt;
		let lastRefusedAt = this.#lastRefused.get(userId);
		return {
			...(refusedAt ? { refusedAt: new Date(refusedAt) } : {}),
			...(lastRefusedAt ? { lastRefusedAt: new Date(lastRefusedAt) } : {}),
		};
	}
	async refusedAmong(userIds: readonly string[]) {
		let refused = new Map<string, Date>();
		for (let userId of userIds) {
			let at = this.#people.get(userId)?.refusedAt;
			if (at) refused.set(userId, new Date(at));
		}
		return refused;
	}
	async signedIn(userId: string, at: Date) {
		if (!this.deps.userExists(userId)) return;
		let before = this.#people.get(userId)?.signedInAt;
		this.#people.set(userId, { signedInAt: new Date(before && before > at ? before : at) });
	}
}
