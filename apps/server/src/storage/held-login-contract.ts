import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { Investigation } from "@chopin/experiment/records";
import type { StorageFactory } from "./contract-support";
import { StandingEnded } from "./model";
import type { OAuthGrantRecord, RestTurn } from "./model";
import type { StorageAdapter } from "./port";

const NOW = new Date("2026-01-03T03:00:00.000Z");
const LATER = new Date("2026-01-03T03:10:00.000Z");

async function person(storage: StorageAdapter): Promise<string> {
	let userId = id("user");
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
	return userId;
}

async function login(storage: StorageAdapter, userId: string): Promise<string> {
	let sessionId = id("session");
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: NOW,
		expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
		credentials: {
			secretHash: new Uint8Array(32).fill(1),
			ciphertext: new Uint8Array(64).fill(2),
			revision: 1,
		},
	});
	return sessionId;
}

/** A turn of an agent session. */
function turnOf(session = id("agent")): RestTurn {
	return { session, turn: id("turn") };
}

/** An app's approval in a login: stored, or refused as the login can't approve. */
async function approve(
	storage: StorageAdapter,
	userId: string,
	sessionId: string,
): Promise<{ stored: boolean; grant: OAuthGrantRecord }> {
	let clientId = id("chopin_ci");
	let grant: OAuthGrantRecord = {
		id: crypto.randomUUID(),
		userId,
		clientId,
		resource: "https://chopin.example/mcp",
		scopes: ["documents:read"],
		sessionId,
		createdAt: NOW,
		codeHash: crypto.getRandomValues(new Uint8Array(32)),
		codeChallenge: "challenge",
		redirectUri: "",
		codeExpiresAt: new Date(NOW.getTime() + 60_000),
		generation: 0,
		usedAt: NOW,
	};
	let client = {
		id: clientId,
		name: "Example app",
		redirectUris: ["http://127.0.0.1/callback"],
		createdAt: NOW,
		usedAt: NOW,
	};
	let stored = await storage.oauth.approve(grant, client);
	if (stored) expect(await storage.oauth.redeem(grant.id, NOW)).toBe(true);
	return { stored, grant };
}

/** An app the login approved, its code redeemed. */
async function approved(
	storage: StorageAdapter,
	userId: string,
	sessionId: string,
): Promise<OAuthGrantRecord> {
	let { stored, grant } = await approve(storage, userId, sessionId);
	expect(stored).toBe(true);
	return grant;
}

export function heldLoginContract(name: string, factory: StorageFactory) {
	describe(`${name} held logins`, () => {
		test("a sign-out of a login nothing rests on deletes it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				expect(await storage.sessions.signOut(sessionId, LATER, lease)).toEqual({
					outcome: "deleted",
				});
				expect(await storage.sessions.get(sessionId, LATER)).toBeUndefined();
				expect(await storage.sessions.signOut(sessionId, LATER, lease)).toEqual({
					outcome: "missing",
				});
			} finally {
				await storage.close();
			}
		});

		test("a sign-out of a login a turn rests on keeps it, without its cookie, and it takes no new rest", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let sessionId = await login(storage, userId);
				let work = id("planner");
				// With the AI launch its session held as it started.
				let turn = { ...turnOf(), launch: id("launch") };
				let { restId } = await storage.sessions.rest(sessionId, work, turn, NOW, lease);
				expect(restId).toBeString();
				let rests = [{ work, restId: restId!, turn }];
				expect(await storage.sessions.signOut(sessionId, LATER, lease)).toEqual({
					outcome: "held",
					rests,
					signedOutAt: LATER,
				});
				let kept = await storage.sessions.get(sessionId, LATER);
				expect(kept?.signedOutAt).toEqual(LATER);
				expect(kept?.rests).toEqual(rests);
				// Its credentials are still there for the turn, as they were.
				expect(kept?.credentials).toEqual({
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				});
				expect((await storage.sessions.sealed(LATER)).find(value => value.id === sessionId))
					.toEqual(expect.objectContaining({ signedOutAt: LATER, rests }));
				// Among the person's logins whose tokens GitHub may be asked about, too.
				expect((await storage.sessions.sealedOf(userId, LATER, 3)).map(value => value.id))
					.toEqual([sessionId]);
				// Held: no new turn rests on it, not even the same session's next one.
				expect(
					await storage.sessions.rest(sessionId, id("planner"), turnOf(), LATER, lease),
				).toEqual({ ended: [] });
				expect(
					await storage.sessions.rest(sessionId, work, turnOf(turn.session), LATER, lease),
				).toEqual({ ended: [] });
				expect((await storage.sessions.get(sessionId, LATER))?.rests).toEqual(rests);
			} finally {
				await storage.close();
			}
		});

		test("a person is signed in while a login of theirs is unexpired and no browser signed out of it, held or not", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let other = await person(storage);
				await login(storage, other);
				expect(await storage.sessions.signedIn(userId, LATER)).toBe(false);
				let sessionId = await login(storage, userId);
				expect(await storage.sessions.signedIn(userId, LATER)).toBe(true);
				// Expired by then, or just then.
				expect(await storage.sessions.signedIn(userId, new Date(NOW.getTime() + 25 * 60 * 60_000)))
					.toBe(false);
				expect(await storage.sessions.signedIn(userId, new Date(NOW.getTime() + 24 * 60 * 60_000)))
					.toBe(false);
				await storage.sessions.rest(sessionId, id("planner"), turnOf(), NOW, lease);
				expect((await storage.sessions.signOut(sessionId, LATER, lease)).outcome).toBe("held");
				// Kept only for the turn resting on it.
				expect(await storage.sessions.signedIn(userId, LATER)).toBe(false);
				expect(await storage.sessions.signedIn(other, LATER)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("a second sign-out of a held login, at once or later, keeps it as the first kept it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				let turn = turnOf();
				let work = id("planner");
				let { restId } = await storage.sessions.rest(sessionId, work, turn, NOW, lease);
				let held = expect.objectContaining({
					outcome: "held",
					rests: [expect.objectContaining({ work, restId: restId! })],
					signedOutAt: NOW,
				});
				let [first, second] = await Promise.all([
					storage.sessions.signOut(sessionId, NOW, lease),
					storage.sessions.signOut(sessionId, NOW, lease),
				]);
				expect([first, second]).toEqual([held, held]);
				expect(await storage.sessions.signOut(sessionId, LATER, lease)).toEqual(held);
				// A takeover restores it with its credentials, for the turn resting on it.
				await storage.sessions.reset(LATER, lease, 60_000);
				let restored = (await storage.sessions.sealed(LATER)).find(value => value.id === sessionId);
				expect(restored).toEqual(expect.objectContaining({
					signedOutAt: NOW,
					rests: [expect.objectContaining({ work, restId, turn })],
				}));
				expect(restored?.credentials).toEqual({
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				});
			} finally {
				await storage.close();
			}
		});

		test("a held login's GitHub tokens can still be renewed for the turn resting on it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				await storage.sessions.rest(sessionId, id("planner"), turnOf(), NOW, lease);
				await storage.sessions.signOut(sessionId, LATER, lease);
				let renewed = {
					secretHash: new Uint8Array(32).fill(3),
					ciphertext: new Uint8Array(64).fill(4),
					revision: 2,
				};
				expect(await storage.sessions.rotate(sessionId, 1, renewed, lease)).toBe(true);
				// A second renewal from the same revision loses.
				expect(await storage.sessions.rotate(sessionId, 1, { ...renewed, revision: 2 }, lease))
					.toBe(false);
				let kept = await storage.sessions.get(sessionId, LATER);
				expect(kept?.credentials).toEqual(renewed);
				expect(kept?.signedOutAt).toEqual(LATER);
			} finally {
				await storage.close();
			}
		});

		test("a held login goes once its last rest is removed, and only by the write that rest was", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				let [first, second] = [id("planner"), id("planner")];
				let [planner, job] = [turnOf(), turnOf()];
				let earlier = await storage.sessions.rest(sessionId, first, planner, NOW, lease);
				let current = await storage.sessions.rest(sessionId, first, planner, NOW, lease);
				let other = await storage.sessions.rest(sessionId, second, job, NOW, lease);
				expect(current.restId).not.toBe(earlier.restId);
				// A removal read before the newer write of the same rest removes nothing.
				expect(await storage.sessions.unrest(sessionId, earlier.restId!, lease)).toBe(false);
				expect((await storage.sessions.signOut(sessionId, LATER, lease)).outcome).toBe("held");
				expect(await storage.sessions.unrest(sessionId, earlier.restId!, lease)).toBe(false);
				expect(await storage.sessions.unrest(sessionId, current.restId!, lease)).toBe(false);
				expect((await storage.sessions.get(sessionId, LATER))?.rests).toEqual([
					{ work: second, restId: other.restId!, turn: job },
				]);
				expect(await storage.sessions.unrest(sessionId, other.restId!, lease)).toBe(true);
				expect(await storage.sessions.get(sessionId, LATER)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("a login with its cookie stays when its last rest is removed", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				let { restId } = await storage.sessions.rest(
					sessionId,
					id("planner"),
					turnOf(),
					NOW,
					lease,
				);
				expect(await storage.sessions.unrest(sessionId, restId!, lease)).toBe(false);
				let kept = await storage.sessions.get(sessionId, LATER);
				expect(kept?.signedOutAt).toBeUndefined();
				expect((await storage.sessions.signOut(sessionId, LATER, lease)).outcome).toBe("deleted");
			} finally {
				await storage.close();
			}
		});

		test("a turn's rest lets go of its session's earlier turns on any login, and no other session's", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [leaving, staying] = [await login(storage, userId), await login(storage, userId)];
				let work = id("planner");
				// Two agent sessions of one document rest on one login: the Planner's and a job's.
				let [planner, job] = [turnOf(), turnOf()];
				await storage.sessions.rest(leaving, work, planner, NOW, lease);
				let jobs = await storage.sessions.rest(leaving, work, job, NOW, lease);
				let signedOut = await storage.sessions.signOut(leaving, LATER, lease);
				expect(signedOut.outcome === "held" && signedOut.rests.length).toBe(2);
				// The Planner's next turn rests on the other login: the held one keeps the job's turn.
				let next = await storage.sessions.rest(
					staying,
					work,
					turnOf(planner.session),
					LATER,
					lease,
				);
				expect(next.ended).toEqual([]);
				expect((await storage.sessions.get(leaving, LATER))?.rests).toEqual([
					{ work, restId: jobs.restId!, turn: job },
				]);
				// Then the job's next turn, of another work: the held login goes in the same write.
				let last = await storage.sessions.rest(
					staying,
					id("payer"),
					turnOf(job.session),
					LATER,
					lease,
				);
				expect(last.ended).toEqual([leaving]);
				expect(await storage.sessions.get(leaving, LATER)).toBeUndefined();
				expect((await storage.sessions.get(staying, LATER))?.rests).toHaveLength(2);
			} finally {
				await storage.close();
			}
		});

		test("two turns of one agent session resting at once on two logins leave only one of them resting", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [first, second] = [await login(storage, userId), await login(storage, userId)];
				let session = id("agent");
				let work = id("planner");
				for (let round = 0; round < 5; round++) {
					await Promise.all([
						storage.sessions.rest(first, work, turnOf(session), NOW, lease),
						storage.sessions.rest(second, work, turnOf(session), NOW, lease),
					]);
					let resting = [
						...(await storage.sessions.get(first, NOW))?.rests ?? [],
						...(await storage.sessions.get(second, NOW))?.rests ?? [],
					].filter(rest => rest.turn.session === session);
					expect(resting).toHaveLength(1);
				}
			} finally {
				await storage.close();
			}
		});

		test("an expired login takes no rest", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				let afterExpiry = new Date(NOW.getTime() + 25 * 60 * 60_000);
				expect(
					await storage.sessions.rest(sessionId, id("planner"), turnOf(), afterExpiry, lease),
				).toEqual({ ended: [] });
			} finally {
				await storage.close();
			}
		});

		test("a sign-out ends the apps that login approved in the same write, held or deleted, and it approves none again", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [held, deleted, other] = [
					await login(storage, userId),
					await login(storage, userId),
					await login(storage, userId),
				];
				let [heldGrant, deletedGrant, otherGrant] = [
					await approved(storage, userId, held),
					await approved(storage, userId, deleted),
					await approved(storage, userId, other),
				];
				let work = id("planner");
				let turn = turnOf();
				await storage.sessions.rest(held, work, turn, NOW, lease);
				expect((await storage.sessions.signOut(held, LATER, lease)).outcome).toBe("held");
				expect((await storage.sessions.signOut(deleted, LATER, lease)).outcome).toBe("deleted");
				expect((await storage.oauth.grant(heldGrant.id))?.endedAt).toEqual(LATER);
				expect((await storage.oauth.grant(deletedGrant.id))?.endedAt).toEqual(LATER);
				expect((await storage.oauth.grant(otherGrant.id))?.endedAt).toBeUndefined();
				// The turn resting on the held login is still there for it.
				expect((await storage.sessions.get(held, LATER))?.rests?.map(rest => rest.turn))
					.toEqual([turn]);
				let late = await approved(storage, userId, other);
				expect((await approve(storage, userId, held)).stored).toBe(false);
				expect((await storage.oauth.list(userId)).map(grant => grant.id).toSorted())
					.toEqual([otherGrant.id, late.id].toSorted());
			} finally {
				await storage.close();
			}
		});

		test("a login deleted as it ends ends the apps it approved in the same write, and approves none again; expiry ends none", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [ending, staying, expiring] = [
					await login(storage, userId),
					await login(storage, userId),
					await login(storage, userId),
				];
				let [endingApp, stayingApp, expiringApp] = [
					await approved(storage, userId, ending),
					await approved(storage, userId, staying),
					await approved(storage, userId, expiring),
				];
				expect(await storage.sessions.delete(ending, lease)).toBe(true);
				expect((await storage.oauth.grant(endingApp.id))?.endedAt).toBeDefined();
				expect((await storage.oauth.grant(stayingApp.id))?.endedAt).toBeUndefined();
				// A login already gone ends nothing more.
				expect(await storage.sessions.delete(ending, lease)).toBe(false);
				// Its own expiry, which isn't its person's doing, ends no app: deleted as it ends at its
				// expiry, or with every expired one.
				let afterExpiry = new Date(NOW.getTime() + 25 * 60 * 60_000);
				expect(await storage.sessions.delete(expiring, lease, afterExpiry)).toBe(true);
				expect((await storage.oauth.grant(expiringApp.id))?.endedAt).toBeUndefined();
				expect(await storage.sessions.deleteExpired(afterExpiry)).toBeGreaterThanOrEqual(1);
				expect(await storage.sessions.get(staying, NOW)).toBeUndefined();
				expect((await storage.oauth.grant(stayingApp.id))?.endedAt).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("signing out everywhere deletes every login of the person, ends their apps, and keeps when", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [held, plain] = [await login(storage, userId), await login(storage, userId)];
				let strangerId = await person(storage);
				let stranger = await login(storage, strangerId);
				let grants = [
					await approved(storage, userId, held),
					await approved(storage, userId, plain),
				];
				let strangers = await approved(storage, strangerId, stranger);
				await storage.sessions.rest(held, id("planner"), turnOf(), NOW, lease);
				expect((await storage.sessions.signOut(held, NOW, lease)).outcome).toBe("held");
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBeUndefined();
				expect((await storage.sessions.deleteForUser(userId, LATER, lease)).toSorted())
					.toEqual([held, plain].toSorted());
				expect(await storage.sessions.get(held, LATER)).toBeUndefined();
				expect(await storage.sessions.get(plain, LATER)).toBeUndefined();
				expect(await storage.sessions.get(stranger, LATER)).toBeDefined();
				for (let grant of grants) {
					expect((await storage.oauth.grant(grant.id))?.endedAt).toBeDefined();
				}
				expect((await storage.oauth.grant(strangers.id))?.endedAt).toBeUndefined();
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBe("pending");
				expect(await storage.sessions.signedOutEverywhereAt(strangerId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("a commit resting on a person's standing stores nothing while their sign-out everywhere is pending or once it came after they asked, and stores one asked after it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let revision = 0;
				let commit = async (since: Date, generation?: number) => {
					let committed = await storage.collaboration.commit({
						channelId,
						lease,
						expectedRevision: revision,
						operationId: id("operation"),
						epoch: "epoch-1",
						sidecar: { builds: [{ id: id("build") }] },
						events: [],
						now: NOW,
						standing: { userId, since, ...(generation === undefined ? {} : { generation }) },
					});
					revision = committed.revision;
					return committed.revision;
				};
				let refused = async (since: Date, generation?: number) => {
					let error = await commit(since, generation).then(
						() => undefined,
						(caught: unknown) => caught,
					);
					expect(error).toBeInstanceOf(StandingEnded);
					// Nothing was stored: the next commit is still at the same revision.
					expect((await storage.channels.get(channelId))?.revision).toBe(revision);
				};
				// Never signed out everywhere: it lands.
				expect(await commit(NOW)).toBe(1);
				let operation = crypto.randomUUID();
				await storage.sessions.deleteForUser(userId, NOW, lease, operation);
				// Pending: refused, whenever it was asked for.
				await refused(new Date(LATER.getTime() + 60_000));
				expect(await storage.sessions.finishSignOutEverywhere(userId, operation, LATER, lease))
					.toBe(true);
				// Asked for at or before the sign-out: refused; after it: lands.
				await refused(NOW);
				await refused(LATER);
				expect(await commit(new Date(LATER.getTime() + 1))).toBe(2);
				// With the generation read as it was asked for, that decides, whatever the times say: one
				// read before the sign-out is refused, one read after it lands.
				let { generation } = await storage.sessions.signOutStanding(userId);
				await refused(new Date(LATER.getTime() + 60_000), generation - 1);
				expect(await commit(NOW, generation)).toBe(3);
			} finally {
				await storage.close();
			}
		});

		test("a sign-out everywhere stays pending until the operation that keeps it finishes it, once, and none is made for someone never signed out", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let strangerId = await person(storage);
				let [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
				await storage.sessions.deleteForUser(userId, NOW, lease, first);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBe("pending");
				// Others signed out on the same storage may be pending too.
				expect(await storage.sessions.pendingSignOutsEverywhere())
					.toContainEqual({ userId, operation: first });
				expect(await storage.sessions.finishSignOutEverywhere(userId, second, LATER, lease)).toBe(
					false,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBe("pending");
				expect(await storage.sessions.finishSignOutEverywhere(userId, first, LATER, lease)).toBe(
					true,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toEqual(LATER);
				expect((await storage.sessions.pendingSignOutsEverywhere()).map(value => value.userId))
					.not.toContain(userId);
				// Finished once: a later finish moves nothing.
				expect(await storage.sessions.finishSignOutEverywhere(userId, first, NOW, lease)).toBe(
					false,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toEqual(LATER);
				expect(await storage.sessions.finishSignOutEverywhere(strangerId, first, LATER, lease))
					.toBe(false);
				expect(await storage.sessions.signedOutEverywhereAt(strangerId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("a later sign-out everywhere is finished only by its own operation, never earlier than the last finished one", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let [first, second, third] = [
					crypto.randomUUID(),
					crypto.randomUUID(),
					crypto.randomUUID(),
				];
				await storage.sessions.deleteForUser(userId, NOW, lease, first);
				// Signed out everywhere again before the first is finished: the first can't finish it.
				await storage.sessions.deleteForUser(userId, NOW, lease, second);
				expect(await storage.sessions.finishSignOutEverywhere(userId, first, LATER, lease)).toBe(
					false,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBe("pending");
				expect(await storage.sessions.finishSignOutEverywhere(userId, second, LATER, lease)).toBe(
					true,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toEqual(LATER);
				// The database's clock stepped back before the next: it keeps the later time.
				await storage.sessions.deleteForUser(userId, NOW, lease, third);
				expect(await storage.sessions.finishSignOutEverywhere(userId, third, NOW, lease)).toBe(
					true,
				);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toEqual(LATER);
			} finally {
				await storage.close();
			}
		});

		test("a person's sign-out generation grows as each sign-out everywhere is written and as its own operation finishes it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				expect(await storage.sessions.signOutStanding(userId)).toEqual({ generation: 0 });
				let [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
				await storage.sessions.deleteForUser(userId, NOW, lease, first);
				expect(await storage.sessions.signOutStanding(userId))
					.toEqual({ at: "pending", generation: 1 });
				// Another operation's finish changes nothing.
				await storage.sessions.finishSignOutEverywhere(userId, second, LATER, lease);
				expect((await storage.sessions.signOutStanding(userId)).generation).toBe(1);
				await storage.sessions.finishSignOutEverywhere(userId, first, LATER, lease);
				expect(await storage.sessions.signOutStanding(userId)).toEqual({
					at: LATER,
					generation: 2,
				});
				await storage.sessions.deleteForUser(userId, LATER, lease, second);
				await storage.sessions.finishSignOutEverywhere(userId, second, NOW, lease);
				expect((await storage.sessions.signOutStanding(userId)).generation).toBe(4);
			} finally {
				await storage.close();
			}
		});

		test("an investigation keeps when its latest attempt was asked for, as Run moves it from requested to queued", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, lease } = await userAndChannel(storage);
				let at = (minutes: number) => NOW.getTime() + minutes * 60_000;
				let value: Investigation = {
					id: crypto.randomUUID(),
					documentId: channelId,
					requester: userId,
					brief: "Measure",
					revision: 0,
					state: "requested",
					generation: 0,
					expiresAt: 0,
					createdAt: at(0),
					updatedAt: at(0),
					progress: "",
					views: {},
					decisions: [],
					receipts: {},
				};
				let save = async (state: Investigation["state"], minutes: number) => {
					let next = { ...value, revision: value.revision + 1, state, updatedAt: at(minutes) };
					expect(await storage.experiments.save(next, value.revision, lease)).toBe(true);
					value = next;
				};
				expect(await storage.experiments.save(value, undefined, lease)).toBe(true);
				expect(await storage.experiments.attemptAt(value.id)).toBeUndefined();
				await save("queued", 1);
				await save("running", 2);
				await save("failed", 3);
				expect(await storage.experiments.attemptAt(value.id)).toEqual(new Date(at(1)));
				// Retry, then Run: the next attempt.
				await save("requested", 4);
				await save("queued", 5);
				expect(await storage.experiments.attemptAt(value.id)).toEqual(new Date(at(5)));
			} finally {
				await storage.close();
			}
		});

		test("an investigation is read with its latest Run's time, sign-out generation and claim count at once, and going back to requested forgets the generation", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, repositoryId, lease } = await userAndChannel(storage);
				let other = await person(storage);
				// A document whose id an investigation's request names.
				let documentId = crypto.randomUUID();
				await storage.channels.create({
					id: documentId,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Measure",
					createdBy: userId,
					now: NOW,
				});
				let at = (minutes: number) => NOW.getTime() + minutes * 60_000;
				let input = (authorizer: string) => ({
					id: value.id,
					documentId,
					brief: "Measure",
					source: {
						repositoryId: "R_1",
						repository: "octo/app",
						commit: "a".repeat(40),
					},
					context: "",
					requester: userId,
					authorizer,
				});
				let value: Investigation = {
					id: crypto.randomUUID(),
					documentId,
					requester: userId,
					brief: "Measure",
					revision: 0,
					state: "requested",
					generation: 0,
					expiresAt: 0,
					createdAt: at(0),
					updatedAt: at(0),
					progress: "",
					views: {},
					decisions: [],
					receipts: {},
				};
				let save = async (
					state: Investigation["state"],
					minutes: number,
					changes: Partial<Investigation> = {},
					generation?: number,
				) => {
					let next = {
						...value,
						...changes,
						revision: value.revision + 1,
						state,
						updatedAt: at(minutes),
					};
					expect(await storage.experiments.save(next, value.revision, lease, undefined, generation))
						.toBe(true);
					value = next;
				};
				let read = async (): Promise<Record<string, unknown> | undefined> => {
					let attempt = await storage.experiments.attempt(value.id);
					return attempt && {
						revision: attempt.value.revision,
						input: attempt.value.input,
						at: attempt.at,
						generation: attempt.generation,
						run: attempt.run,
					};
				};
				expect(await storage.experiments.attempt(crypto.randomUUID())).toBeUndefined();
				expect(await storage.experiments.save(value, undefined, lease)).toBe(true);
				expect(await read()).toEqual({ revision: 0 });
				await save("queued", 1, { input: input(userId) }, 3);
				expect(await read()).toEqual({
					revision: 1,
					input: input(userId),
					at: new Date(at(1)),
					generation: 3,
					run: 0,
				});
				// Claimed: its claims count from the Run's.
				await save("running", 2, { generation: 1 });
				await save("failed", 3);
				// Retried with another person's authority: the last Run's generation is forgotten.
				await save("requested", 4, { input: input(other) });
				expect(await read()).toEqual({
					revision: 4,
					input: input(other),
					at: new Date(at(1)),
					run: 0,
				});
				await save("queued", 5, {}, 7);
				expect(await read()).toEqual({
					revision: 5,
					input: input(other),
					at: new Date(at(5)),
					generation: 7,
					run: 1,
				});
				// A read under way as it is retried and asked for again reads it as one write left it, never
				// parts of two.
				await save("failed", 6);
				let before = await read();
				let reading = read();
				await save("requested", 7, { input: input(userId) });
				let between = await read();
				await save("queued", 8, {}, 9);
				let after = await read();
				expect([before, between, after]).toContainEqual(await reading);
				// Run again with no generation, as by a release that keeps none: none is read for it.
				await save("failed", 9);
				await save("requested", 10);
				await save("queued", 11);
				expect(await read()).toEqual({
					revision: 11,
					input: input(userId),
					at: new Date(at(11)),
					run: 1,
				});
			} finally {
				await storage.close();
			}
		});

		test("a sign-out, a rest and signing out everywhere change nothing once their lease has passed", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await person(storage);
				let sessionId = await login(storage, userId);
				let name = id("writer");
				let first = (await storage.leases.acquire(name, "leaving", 60_000))!;
				let { restId } = await storage.sessions.rest(
					sessionId,
					id("planner"),
					turnOf(),
					NOW,
					first,
				);
				expect(await storage.leases.release(first)).toBe(true);
				let next = (await storage.leases.acquire(name, "taking", 60_000))!;
				let unavailable = { failure: "unavailable" };
				await expect(storage.sessions.signOut(sessionId, LATER, first)).rejects
					.toMatchObject(unavailable);
				await expect(storage.sessions.rest(sessionId, id("planner"), turnOf(), LATER, first))
					.rejects.toMatchObject(unavailable);
				await expect(storage.sessions.unrest(sessionId, restId!, first)).rejects
					.toMatchObject(unavailable);
				await expect(storage.sessions.deleteForUser(userId, LATER, first)).rejects
					.toMatchObject(unavailable);
				expect(await storage.sessions.signedOutEverywhereAt(userId)).toBeUndefined();
				expect((await storage.sessions.get(sessionId, LATER))?.signedOutAt).toBeUndefined();
				expect((await storage.sessions.signOut(sessionId, LATER, next)).outcome).toBe("held");
			} finally {
				await storage.close();
			}
		});

		test("a writer taking over keeps a held login while a turn rests on it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage));
				let work = id("planner");
				let turn = turnOf();
				let { restId } = await storage.sessions.rest(sessionId, work, turn, NOW, lease);
				await storage.sessions.signOut(sessionId, LATER, lease);
				let reset = await storage.sessions.reset(LATER, lease, 60_000);
				expect((await storage.sessions.get(sessionId, LATER))?.rests).toEqual([
					{ work, restId: restId!, turn },
				]);
				expect(await storage.sessions.unrest(sessionId, restId!, reset.lease)).toBe(true);
				expect(await storage.sessions.get(sessionId, LATER)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
