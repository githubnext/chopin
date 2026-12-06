import { unavailable } from "../errors";

import type { Lease } from "../model";
import type { GitHubRefusalStore, GitHubRevocation, PendingGitHubRefusal } from "../port";

type Person = {
	refusedAt?: Date;
	signedInAt?: Date;
	pending?: PendingGitHubRefusal;
	/** The latest GitHub was found taking their authorization, which no pending refusal precedes. */
	confirmedAt?: Date;
};

export class MemoryGitHubRefusalStore implements GitHubRefusalStore {
	#people = new Map<string, Person>();
	/** When GitHub last refused each person; a sign-in never clears it. */
	#lastRefused = new Map<string, Date>();
	/** The webhook deliveries of revocations taken, by delivery. */
	#revocations = new Map<string, GitHubRevocation>();
	constructor(
		private deps: {
			userExists: (id: string) => boolean;
			assertLease: (held: Lease) => void;
			/** Ends every OAuth grant of the person, with the refusal. */
			endGrants: (userId: string, at: Date) => unknown;
			/** The revisions of the person's newest sealed logins unexpired at `at`, read at once. */
			sealedRevisions: (userId: string, at: Date) => ReadonlyMap<string, number>;
		},
	) {}
	#fenced(lease: Lease | undefined, what: string): void {
		if (!lease) return;
		try {
			this.deps.assertLease(lease);
		} catch (err) {
			throw unavailable(`${what} needs the writer lease`, err);
		}
	}
	async refuse(userId: string, at: Date, signedInAt: Date, lease?: Lease) {
		this.#fenced(lease, "recording a refusal");
		return this.#refuse(userId, at, signedInAt);
	}
	#refuse(userId: string, at: Date, signedInAt: Date) {
		if (!this.deps.userExists(userId)) return false;
		let { pending: _ended, ...person } = this.#people.get(userId) ?? {};
		if (person.signedInAt && person.signedInAt > signedInAt) return false;
		// Never moved back: a refusal that took longer to record keeps the later one's time.
		let refusedAt = person.refusedAt && person.refusedAt > at ? person.refusedAt : at;
		this.#people.set(userId, { ...person, refusedAt: new Date(refusedAt) });
		let last = this.#lastRefused.get(userId);
		if (!last || last < at) this.#lastRefused.set(userId, new Date(at));
		this.deps.endGrants(userId, at);
		return true;
	}
	/** Whether GitHub's refusal of the person stands or is pending, read at once. */
	withheldNow(userId: string): boolean {
		let person = this.#people.get(userId);
		return !!person?.refusedAt || !!person?.pending;
	}
	/** Whether a GitHub refusal of the person is pending, read at once. */
	pendingNow(userId: string): boolean {
		return !!this.#people.get(userId)?.pending;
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
	/** When GitHub last refused the person, read at once. */
	lastRefusedNow(userId: string): Date | undefined {
		let at = this.#lastRefused.get(userId);
		return at && new Date(at);
	}
	async lastRefusedAt(userId: string) {
		let at = this.#lastRefused.get(userId);
		return at && new Date(at);
	}
	/** `refusal`, with the pending refusal, read at once, for a read made in one step with another store's. */
	refusalNow(
		userId: string,
	): { refusedAt?: Date; lastRefusedAt?: Date; pending?: PendingGitHubRefusal } {
		let person = this.#people.get(userId);
		let lastRefusedAt = this.#lastRefused.get(userId);
		return {
			...(person?.refusedAt ? { refusedAt: new Date(person.refusedAt) } : {}),
			...(lastRefusedAt ? { lastRefusedAt: new Date(lastRefusedAt) } : {}),
			...(person?.pending
				? { pending: { since: new Date(person.pending.since), cause: person.pending.cause } }
				: {}),
		};
	}
	async refusal(userId: string) {
		let { pending: _pending, ...refusal } = this.refusalNow(userId);
		return refusal;
	}
	async lastRefusedAmong(userIds: readonly string[]) {
		let refused = new Map<string, Date>();
		for (let userId of userIds) {
			let at = this.#lastRefused.get(userId);
			if (at) refused.set(userId, new Date(at));
		}
		return refused;
	}
	async refusedAmong(userIds: readonly string[]) {
		let refused = new Map<string, Date>();
		for (let userId of userIds) {
			let at = this.#people.get(userId)?.refusedAt;
			if (at) refused.set(userId, new Date(at));
		}
		return refused;
	}
	async revoked(
		userId: string,
		delivery: string,
		at: Date,
		stale: boolean,
		kept?: ReadonlyMap<string, number>,
	) {
		if (!this.deps.userExists(userId)) return undefined;
		if (kept && !stale) {
			let logins = this.deps.sealedRevisions(userId, at);
			if ([...logins].some(([id, revision]) => kept.get(id) !== revision)) {
				return "changed" as const;
			}
		}
		let taken = this.#revocations.get(delivery);
		if (taken) return { ...taken, at: new Date(taken.at), first: false };
		let revocation = { userId, at: new Date(at), refused: !stale && this.#refuse(userId, at, at) };
		this.#revocations.set(delivery, revocation);
		return { ...revocation, at: new Date(at), first: true };
	}
	async revocation(delivery: string) {
		let taken = this.#revocations.get(delivery);
		return taken && { ...taken, at: new Date(taken.at) };
	}
	async forgetRevocations(before: Date) {
		let forgotten = 0;
		for (let [delivery, taken] of this.#revocations) {
			if (taken.at >= before) continue;
			this.#revocations.delete(delivery);
			forgotten++;
		}
		return forgotten;
	}
	async signedIn(userId: string, at: Date) {
		if (!this.deps.userExists(userId)) return;
		let { signedInAt: before, refusedAt, pending, confirmedAt } = this.#people.get(userId) ?? {};
		this.#people.set(userId, {
			signedInAt: new Date(before && before > at ? before : at),
			// A refusal recorded at or after its authorization's exchange began stands, and so does a
			// pending one begun then: at the same moment, which came first can't be told.
			...(refusedAt && refusedAt >= at ? { refusedAt } : {}),
			...(pending && pending.since >= at ? { pending } : {}),
			...(confirmedAt ? { confirmedAt } : {}),
		});
	}
	async pend(userId: string, at: Date, cause: string, lease?: Lease) {
		this.#fenced(lease, "recording a refusal Chopin couldn't confirm");
		if (!this.deps.userExists(userId)) return;
		let person = this.#people.get(userId) ?? {};
		if (
			person.refusedAt || person.pending
			|| (person.signedInAt && person.signedInAt > at)
			|| (person.confirmedAt && person.confirmedAt > at)
		) return;
		this.#people.set(userId, { ...person, pending: { since: new Date(at), cause } });
	}
	async pending(userId: string) {
		let pending = this.#people.get(userId)?.pending;
		return pending && { since: new Date(pending.since), cause: pending.cause };
	}
	async status(userId: string) {
		let person = this.#people.get(userId) ?? {};
		return {
			...(person.refusedAt ? { refusedAt: new Date(person.refusedAt) } : {}),
			...(person.pending
				? { pending: { since: new Date(person.pending.since), cause: person.pending.cause } }
				: {}),
		};
	}
	async settle(userId: string, authorizedAt: Date, lease?: Lease) {
		this.#fenced(lease, "ending a refusal Chopin couldn't confirm");
		if (!this.deps.userExists(userId)) return;
		let { pending, confirmedAt, ...person } = this.#people.get(userId) ?? {};
		this.#people.set(userId, {
			...person,
			confirmedAt: new Date(confirmedAt && confirmedAt > authorizedAt ? confirmedAt : authorizedAt),
			// Only one begun before it: at the same moment, which came first can't be told.
			...(pending && pending.since >= authorizedAt ? { pending } : {}),
		});
	}
	async refusePending(userId: string, since: Date, at: Date, lease?: Lease) {
		this.#fenced(lease, "recording a refusal");
		let { pending, ...person } = this.#people.get(userId) ?? {};
		if (!pending || pending.since.getTime() !== since.getTime()) return false;
		this.#people.set(userId, { ...person, refusedAt: new Date(at) });
		let last = this.#lastRefused.get(userId);
		if (!last || last < at) this.#lastRefused.set(userId, new Date(at));
		this.deps.endGrants(userId, at);
		return true;
	}
	async clampFuture(now: Date) {
		let at = (time: Date | undefined) => time && (time > now ? new Date(now) : time);
		let moved = 0;
		for (let [userId, person] of this.#people) {
			let { refusedAt, signedInAt, pending, confirmedAt } = person;
			let last = this.#lastRefused.get(userId);
			if (
				![refusedAt, signedInAt, pending?.since, confirmedAt, last].some(time => time && time > now)
			) {
				continue;
			}
			moved++;
			this.#people.set(userId, {
				...person,
				...(refusedAt ? { refusedAt: at(refusedAt)! } : {}),
				...(signedInAt ? { signedInAt: at(signedInAt)! } : {}),
				...(pending ? { pending: { ...pending, since: at(pending.since)! } } : {}),
				...(confirmedAt ? { confirmedAt: at(confirmedAt)! } : {}),
			});
			if (last) this.#lastRefused.set(userId, at(last)!);
		}
		for (let [userId, last] of this.#lastRefused) {
			if (last > now && !this.#people.has(userId)) {
				this.#lastRefused.set(userId, new Date(now));
				moved++;
			}
		}
		return moved;
	}
	async pendingPeople() {
		return [...this.#people]
			.flatMap(([userId, { pending }]) =>
				pending ? [{ userId, since: new Date(pending.since), cause: pending.cause }] : []
			)
			.sort((left, right) => left.since.getTime() - right.since.getTime());
	}
}
