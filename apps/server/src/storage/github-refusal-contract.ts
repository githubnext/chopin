import { describe, expect, test } from "bun:test";

import { openedStorage } from "./contract-support";

import type { StorageFactory } from "./contract-support";

const SIGNED_IN = new Date("2026-01-03T03:00:00.000Z");
const AT = new Date("2026-01-03T03:04:05.000Z");
const SIGNED_IN_AGAIN = new Date("2026-01-03T03:10:00.000Z");
const LATER = new Date("2026-01-03T03:34:05.000Z");

export function githubRefusalContract(name: string, factory: StorageFactory) {
	describe(`${name} GitHub refusals`, () => {
		test("keeps when GitHub refused a person's authorization until they sign in again", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				expect(await storage.githubRefusals.refuse(id, AT, SIGNED_IN)).toBe(true);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(AT);
				await storage.githubRefusals.signedIn(id, SIGNED_IN_AGAIN);
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();

				// A sign-in older than their latest, refused later, says nothing about them now.
				expect(await storage.githubRefusals.refuse(id, LATER, SIGNED_IN)).toBe(false);
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				// Their latest is refused, or one begun at once with it.
				expect(await storage.githubRefusals.refuse(id, LATER, SIGNED_IN_AGAIN)).toBe(true);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(LATER);
				// An older sign-in heard of late never moves their latest back.
				await storage.githubRefusals.signedIn(id, SIGNED_IN);
				expect(await storage.githubRefusals.refuse(id, LATER, SIGNED_IN)).toBe(false);

				// A refusal recorded after a sign-in's code began to be exchanged stands: that sign-in may
				// rest on the authorization GitHub refused.
				await storage.githubRefusals.signedIn(id, new Date(LATER.getTime() - 1));
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(LATER);
				// One begun in the same millisecond can't tell which came first: the refusal stands.
				await storage.githubRefusals.signedIn(id, LATER);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(LATER);
				await storage.githubRefusals.signedIn(id, new Date(LATER.getTime() + 1));
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				// When GitHub last refused them is kept once a sign-in lifts the refusal, and never moves
				// back.
				expect(await storage.githubRefusals.lastRefusedAt(id)).toEqual(LATER);
				expect(await storage.githubRefusals.refuse(id, AT, new Date(LATER.getTime() + 1))).toBe(
					true,
				);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(AT);
				expect(await storage.githubRefusals.lastRefusedAt(id)).toEqual(LATER);
				// Both, read in one step.
				expect(await storage.githubRefusals.refusal(id)).toEqual({
					refusedAt: AT,
					lastRefusedAt: LATER,
				});

				let unknown = `U_${crypto.randomUUID()}`;
				expect(await storage.githubRefusals.refuse(unknown, AT, SIGNED_IN)).toBe(false);
				await storage.githubRefusals.signedIn(unknown, AT);
				expect(await storage.githubRefusals.refusedAt(unknown)).toBeUndefined();
				expect(await storage.githubRefusals.lastRefusedAt(unknown)).toBeUndefined();
				expect(await storage.githubRefusals.refusal(unknown)).toEqual({});
			} finally {
				await storage.close();
			}
		});

		test("records a refusal with a lease only while that lease is held", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let lease = (await storage.leases.acquire(`writer-${id}`, "refusals", 60_000))!;
				await expect(
					storage.githubRefusals.refuse(id, AT, SIGNED_IN, {
						...lease,
						fencing: lease.fencing + 1,
					}),
				).rejects.toMatchObject({ failure: "unavailable" });
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				expect(await storage.githubRefusals.refuse(id, AT, SIGNED_IN, lease)).toBe(true);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(AT);
			} finally {
				await storage.close();
			}
		});

		test("says which of some people GitHub refused, and when, while they haven't signed in since", async () => {
			let storage = await openedStorage(factory);
			try {
				let [refused, signedInAgain, never] = ["refused", "again", "never"].map(name =>
					`U_${name}_${crypto.randomUUID()}`
				) as [string, string, string];
				for (let id of [refused, signedInAgain, never]) {
					await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				}
				expect(await storage.githubRefusals.refuse(refused, AT, SIGNED_IN)).toBe(true);
				expect(await storage.githubRefusals.refuse(signedInAgain, AT, SIGNED_IN)).toBe(true);
				await storage.githubRefusals.signedIn(signedInAgain, SIGNED_IN_AGAIN);
				expect(
					await storage.githubRefusals.refusedAmong([refused, signedInAgain, never, "U_unknown"]),
				).toEqual(new Map([[refused, AT]]));
				expect(await storage.githubRefusals.refusedAmong([])).toEqual(new Map());
			} finally {
				await storage.close();
			}
		});

		test("keeps one pending refusal per person until an answer from after it began settles it, a refusal is recorded, or they sign in again", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let refusals = storage.githubRefusals;
				let later = (ms: number) => new Date(AT.getTime() + ms);
				let mine = async () =>
					(await refusals.pendingPeople()).filter(found => found.userId === id);
				expect(await refusals.pending(id)).toBeUndefined();
				await refusals.pend(id, AT, "GitHub didn't answer");
				// The first one stands: a second says nothing the first didn't.
				await refusals.pend(id, later(1_000), "storage didn't answer");
				expect(await refusals.pending(id)).toEqual({ since: AT, cause: "GitHub didn't answer" });
				expect(await mine()).toEqual([{ userId: id, since: AT, cause: "GitHub didn't answer" }]);
				// GitHub taking their authorization before it began, or at the same moment, says nothing
				// about it.
				await refusals.settle(id, later(-1));
				await refusals.settle(id, AT);
				expect(await refusals.pending(id)).toBeDefined();
				await refusals.settle(id, later(1));
				expect(await refusals.pending(id)).toBeUndefined();
				expect(await mine()).toEqual([]);
				// Nor is one from what was asked before that recorded once it is settled, however late.
				await refusals.pend(id, AT, "GitHub didn't answer");
				expect(await refusals.pending(id)).toBeUndefined();

				// A recorded refusal ends it, and none is pending while they stay refused.
				await refusals.pend(id, later(2_000), "GitHub didn't answer");
				expect(await refusals.refuse(id, later(3_000), SIGNED_IN)).toBe(true);
				expect(await refusals.pending(id)).toBeUndefined();
				await refusals.pend(id, later(4_000), "GitHub didn't answer");
				expect(await refusals.pending(id)).toBeUndefined();

				// Signing in again is GitHub authorizing them anew: it ends one begun before it.
				await refusals.signedIn(id, later(5_000));
				await refusals.pend(id, later(6_000), "GitHub didn't answer");
				await refusals.signedIn(id, later(5_500));
				await refusals.signedIn(id, later(6_000));
				expect(await refusals.pending(id)).toEqual({
					since: later(6_000),
					cause: "GitHub didn't answer",
				});
				await refusals.signedIn(id, later(7_000));
				expect(await refusals.pending(id)).toBeUndefined();
				expect(await refusals.refusedAt(id)).toBeUndefined();

				// What Chopin asked before their latest sign-in says nothing about them now.
				await refusals.pend(id, later(6_500), "GitHub didn't answer");
				expect(await refusals.pending(id)).toBeUndefined();

				let unknown = `U_${crypto.randomUUID()}`;
				await refusals.pend(unknown, AT, "GitHub didn't answer");
				expect(await refusals.pending(unknown)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("records a pending refusal as a refusal only in place of the very one listed, while the lease is held, and says both in one read", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let lease = (await storage.leases.acquire(`writer-${id}`, "refusals", 60_000))!;
				let refusals = storage.githubRefusals;
				expect(await refusals.status(id)).toEqual({});
				await refusals.pend(id, AT, "GitHub didn't answer");
				expect(await refusals.status(id)).toEqual({
					pending: { since: AT, cause: "GitHub didn't answer" },
				});
				// One pending since another time isn't the one listed.
				expect(await refusals.refusePending(id, LATER, LATER, lease)).toBe(false);
				expect(await refusals.refusedAt(id)).toBeUndefined();
				// A lease another process took since records nothing.
				await expect(
					refusals.refusePending(id, AT, LATER, { ...lease, fencing: lease.fencing + 1 }),
				)
					.rejects.toMatchObject({ failure: "unavailable" });
				expect(await refusals.refusedAt(id)).toBeUndefined();
				expect(await refusals.refusePending(id, AT, LATER, lease)).toBe(true);
				expect(await refusals.status(id)).toEqual({ refusedAt: LATER });
				// A sign-in on an authorization given after the refusal lifts it; a pending refusal begun
				// after that, settled meanwhile, leaves nothing pending to record.
				let after = (ms: number) => new Date(LATER.getTime() + ms);
				await refusals.signedIn(id, after(1));
				await refusals.pend(id, after(2), "GitHub didn't answer");
				await refusals.settle(id, after(3));
				expect(await refusals.refusePending(id, after(2), after(4), lease)).toBe(false);
				expect(await refusals.status(id)).toEqual({});
			} finally {
				await storage.close();
			}
		});

		test("a refusal recorded from a pending one is when GitHub last refused them, past an earlier refusal, once they sign in again too", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let refusals = storage.githubRefusals;
				expect(await refusals.refuse(id, AT, SIGNED_IN)).toBe(true);
				await refusals.signedIn(id, SIGNED_IN_AGAIN);
				let since = new Date(SIGNED_IN_AGAIN.getTime() + 1);
				await refusals.pend(id, since, "GitHub didn't answer");
				expect(await refusals.refusePending(id, since, LATER)).toBe(true);
				expect(await refusals.refusal(id)).toEqual({ refusedAt: LATER, lastRefusedAt: LATER });
				await refusals.signedIn(id, new Date(LATER.getTime() + 1));
				expect(await refusals.refusal(id)).toEqual({ lastRefusedAt: LATER });
			} finally {
				await storage.close();
			}
		});

		test("records and ends a pending refusal only while the lease is held", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let lease = (await storage.leases.acquire(`writer-${id}`, "refusals", 60_000))!;
				let stale = { ...lease, fencing: lease.fencing + 1 };
				let refusals = storage.githubRefusals;
				await expect(refusals.pend(id, AT, "GitHub didn't answer", stale)).rejects.toMatchObject({
					failure: "unavailable",
				});
				expect(await refusals.pending(id)).toBeUndefined();
				await refusals.pend(id, AT, "GitHub didn't answer", lease);
				await expect(refusals.settle(id, LATER, stale)).rejects.toMatchObject({
					failure: "unavailable",
				});
				expect(await refusals.pending(id)).toBeDefined();
				await refusals.settle(id, LATER, lease);
				expect(await refusals.pending(id)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("says when GitHub last refused each of some people, in one read, a sign-in since or not", async () => {
			let storage = await openedStorage(factory);
			try {
				let [refused, lifted, never] = [1, 2, 3].map(() => `U_${crypto.randomUUID()}`);
				for (let id of [refused, lifted, never]) {
					await storage.users.put({ id: id!, login: id!, avatarUrl: "", now: SIGNED_IN });
				}
				expect(await storage.githubRefusals.refuse(refused!, AT, AT)).toBe(true);
				expect(await storage.githubRefusals.refuse(lifted!, LATER, LATER)).toBe(true);
				await storage.githubRefusals.signedIn(lifted!, new Date(LATER.getTime() + 1));
				expect(await storage.githubRefusals.lastRefusedAmong([refused!, lifted!, never!])).toEqual(
					new Map([[refused!, AT], [lifted!, LATER]]),
				);
				expect(await storage.githubRefusals.lastRefusedAmong([])).toEqual(new Map());
			} finally {
				await storage.close();
			}
		});

		test("moves every time it keeps later than its own clock back to it, and none that isn't later", async () => {
			let storage = await openedStorage(factory);
			try {
				let refusals = storage.githubRefusals;
				// Three hours ahead of now, and a few milliseconds on from there.
				let base = Date.now() + 3 * 60 * 60_000;
				let ahead = (ms = 0) => new Date(base + ms);
				let [person, confirmed, past] = [1, 2, 3].map(() => `U_${crypto.randomUUID()}`);
				for (let id of [person, confirmed, past]) {
					await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				}
				// Recorded hours ahead, on the clock of a process that ran ahead: a refusal lifted by a
				// sign-in, a pending refusal after it, and GitHub taking a token of theirs.
				expect(await refusals.refuse(person, ahead(), ahead())).toBe(true);
				await refusals.signedIn(person, ahead(1));
				await refusals.pend(person, ahead(2), "github-unanswered");
				await refusals.settle(person, ahead(1));
				await refusals.settle(confirmed, ahead());
				expect(await refusals.refuse(past, AT, SIGNED_IN)).toBe(true);
				let before = new Date();
				expect(await refusals.clampFuture(before)).toBeGreaterThanOrEqual(2);
				// A millisecond on, as storage's clock keeps microseconds.
				let after = new Date(Date.now() + 1);
				let within = (time: Date | undefined) =>
					!!time && time.getTime() >= before.getTime() - 1_000 && time.getTime() <= after.getTime();
				expect(within(await refusals.lastRefusedAt(person))).toBe(true);
				expect(within((await refusals.pending(person))?.since)).toBe(true);
				// Their sign-in, moved back, is no later than a refusal recorded from now on.
				let next = after;
				expect(await refusals.refuse(person, next, next)).toBe(true);
				// Nor is GitHub taking a token of theirs later than a pending refusal begun from now on.
				await refusals.pend(confirmed, next, "github-unanswered");
				expect((await refusals.pending(confirmed))?.since).toEqual(next);
				// A time no later than its clock stays as it was.
				expect(await refusals.refusal(past)).toEqual({ refusedAt: AT, lastRefusedAt: AT });
				// Again, later, it moves none of theirs.
				await Bun.sleep(2);
				await refusals.clampFuture(new Date());
				expect(await refusals.refusal(person)).toEqual({ refusedAt: next, lastRefusedAt: next });
			} finally {
				await storage.close();
			}
		});

		test("creates a login only where no refusal came at or after its authorization", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				await storage.githubRefusals.refuse(id, AT, AT);
				// A newer sign-in lifts the refusal; the lasting cutoff stays.
				await storage.githubRefusals.signedIn(id, LATER);
				let login = (authorizedAt: Date) =>
					storage.sessions.createAuthorized({
						id: crypto.randomUUID(),
						userId: id,
						createdAt: LATER,
						expiresAt: new Date(LATER.getTime() + 60_000),
					}, authorizedAt);
				expect(await login(new Date(AT.getTime() - 1))).toBe(false);
				expect(await login(AT)).toBe(false);
				expect(await login(new Date(AT.getTime() + 1))).toBe(true);
				let unknown = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id: unknown, login: unknown, avatarUrl: "", now: SIGNED_IN });
				expect(
					await storage.sessions.createAuthorized({
						id: crypto.randomUUID(),
						userId: unknown,
						createdAt: AT,
						expiresAt: LATER,
					}, AT),
				).toBe(true);
			} finally {
				await storage.close();
			}
		});
	});
}
