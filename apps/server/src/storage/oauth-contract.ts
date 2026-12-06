import { describe, expect, test } from "bun:test";

import { openedStorage } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import {
	OAUTH_CLIENT_IDLE_MS,
	OAUTH_DEVICE_KEPT_MS,
	OAUTH_GRANT_IDLE_MS,
	OAUTH_GRANT_MAX_MS,
	OAUTH_SIGN_OUT_KEPT_MS,
} from "./model";

import type { OAuthClientRecord, OAuthDeviceRecord, OAuthGrantRecord } from "./model";
import type { StorageAdapter } from "./port";

const AT = new Date("2026-03-01T10:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function later(ms: number): Date {
	return new Date(AT.getTime() + ms);
}

/** A person with a browser login that lasts 30 days. */
async function person(storage: StorageAdapter): Promise<{ userId: string; sessionId: string }> {
	let userId = `U_${crypto.randomUUID()}`;
	let sessionId = crypto.randomUUID();
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: AT });
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: AT,
		expiresAt: later(30 * DAY),
	});
	return { userId, sessionId };
}

function app(usedAt = AT): OAuthClientRecord {
	return {
		id: `chopin_ci_${crypto.randomUUID()}`,
		name: "Example app",
		redirectUris: ["http://127.0.0.1/callback"],
		createdAt: AT,
		usedAt,
	};
}

function digest(): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(32));
}

function approval(
	who: { userId: string; sessionId: string },
	clientId: string,
	createdAt = AT,
): OAuthGrantRecord {
	return {
		id: crypto.randomUUID(),
		userId: who.userId,
		clientId,
		resource: "https://chopin.example/mcp",
		scopes: ["documents:read", "documents:write"],
		sessionId: who.sessionId,
		createdAt,
		codeHash: digest(),
		codeChallenge: "challenge",
		redirectUri: "http://127.0.0.1:4321/callback",
		codeExpiresAt: new Date(createdAt.getTime() + MINUTE),
		generation: 0,
		usedAt: createdAt,
	};
}

/**
 * A grant's generation and times, for `toEqual`: bun's `toMatchObject` passes any `Date` for a
 * `Date`, so it can't check a time.
 */
function stamps(grant: OAuthGrantRecord | undefined) {
	if (!grant) return grant;
	let { generation, rotatedAt, usedAt, endedAt } = grant;
	return { generation, rotatedAt, usedAt, ...(endedAt ? { endedAt } : {}) };
}

/** A grant approved and redeemed. */
async function connected(
	storage: StorageAdapter,
	who: { userId: string; sessionId: string },
	client = app(),
): Promise<OAuthGrantRecord> {
	let grant = approval(who, client.id);
	expect(await storage.oauth.approve(grant, client)).toBe(true);
	expect(await storage.oauth.redeem(grant.id, AT)).toBe(true);
	return grant;
}

const AGENT = "https://chopin.example/api/v1/agent";

/** A device authorization a device client started at `createdAt`, waiting ten minutes. */
function deviceRequest(clientId: string, createdAt = AT): OAuthDeviceRecord {
	return {
		deviceHash: digest(),
		userCode: digest(),
		clientId,
		clientName: "Example device app",
		resource: AGENT,
		scopes: ["planner:attach"],
		createdAt,
		expiresAt: new Date(createdAt.getTime() + 10 * MINUTE),
		intervalSeconds: 5,
	};
}

/** The grant an approval of `request` makes at `at`: its code is the device code. */
function deviceGrant(
	who: { userId: string; sessionId: string },
	request: OAuthDeviceRecord,
	at = AT,
): OAuthGrantRecord {
	return {
		...approval(who, request.clientId, at),
		resource: request.resource,
		scopes: request.scopes,
		codeHash: request.deviceHash,
		codeChallenge: "",
		redirectUri: "",
		codeExpiresAt: request.expiresAt,
	};
}

export function oauthContract(name: string, factory: StorageFactory) {
	describe(`${name} OAuth clients and grants`, () => {
		test("stores a client when someone first approves it, and records when it was last used", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				expect(await storage.oauth.client(client.id)).toBeUndefined();
				await connected(storage, alice, client);
				expect(await storage.oauth.client(client.id)).toEqual(client);
				// A second approval keeps the client as first stored.
				await connected(storage, alice, { ...client, name: "Renamed", usedAt: later(MINUTE) });
				expect(await storage.oauth.client(client.id)).toEqual({ ...client, usedAt: later(MINUTE) });
				await storage.oauth.useClient(client.id, later(DAY));
				await storage.oauth.useClient(client.id, later(MINUTE));
				expect((await storage.oauth.client(client.id))?.usedAt).toEqual(later(DAY));
			} finally {
				await storage.close();
			}
		});

		test("redeems a code once, before it expires", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let pending = approval(alice, client.id);
				expect(await storage.oauth.approve(pending, client)).toBe(true);
				expect(await storage.oauth.byCode(pending.codeHash)).toEqual(pending);
				expect(await storage.oauth.list(alice.userId)).toEqual([]);

				expect(await storage.oauth.redeem(pending.id, later(MINUTE))).toBe(false);
				expect(await storage.oauth.redeem(pending.id, later(1_000))).toBe(true);
				expect(await storage.oauth.redeem(pending.id, later(2_000))).toBe(false);
				expect(stamps(await storage.oauth.grant(pending.id))).toEqual({
					generation: 1,
					rotatedAt: later(1_000),
					usedAt: later(1_000),
				});
				// The digest stays, so a second redemption of the code is recognised.
				expect((await storage.oauth.byCode(pending.codeHash))?.id).toBe(pending.id);
				expect((await storage.oauth.list(alice.userId)).map(found => found.id)).toEqual([
					pending.id,
				]);

				let late = approval(alice, client.id);
				expect(await storage.oauth.approve(late, client)).toBe(true);
				expect(await storage.oauth.revoke(late.id, AT)).toBe(true);
				expect(await storage.oauth.redeem(late.id, later(1_000))).toBe(false);

				await expect(
					storage.oauth.approve(
						{ ...approval(alice, client.id), codeHash: pending.codeHash },
						client,
					),
				).rejects.toMatchObject({ failure: "conflict" });
			} finally {
				await storage.close();
			}
		});

		test("reads a grant with the time on the store's clock: the database's, or else the caller's", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let grant = await connected(storage, alice);
				expect(await storage.oauth.grantNow(crypto.randomUUID(), AT)).toBeUndefined();
				let before = await storage.now?.();
				let read = await storage.oauth.grantNow(grant.id, AT);
				let after = await storage.now?.();
				expect(read?.grant).toEqual(await storage.oauth.grant(grant.id));
				if (before && after) {
					expect(read!.now >= before && read!.now <= after).toBe(true);
				} else expect(read?.now).toEqual(AT);
			} finally {
				await storage.close();
			}
		});

		test("refuses an approval for a person not stored, or under a grant id already taken, and stores nothing", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let nobody = { ...approval(alice, client.id), userId: `U_${crypto.randomUUID()}` };
				await expect(storage.oauth.approve(nobody, client)).rejects.toMatchObject({
					failure: "missing",
				});
				expect(await storage.oauth.grant(nobody.id)).toBeUndefined();
				expect(await storage.oauth.client(client.id)).toBeUndefined();

				let first = approval(alice, client.id);
				expect(await storage.oauth.approve(first, client)).toBe(true);
				let reused = { ...approval(alice, client.id, later(MINUTE)), id: first.id };
				await expect(storage.oauth.approve(reused, client)).rejects.toMatchObject({
					failure: "conflict",
				});
				expect(await storage.oauth.grant(first.id)).toEqual(first);
				expect(await storage.oauth.byCode(reused.codeHash)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("finds a grant by its code's whole digest only, never by a part of it", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let whole = approval(alice, client.id);
				expect(await storage.oauth.approve(whole, client)).toBe(true);
				let part = whole.codeHash.slice(0, 16);
				expect(await storage.oauth.byCode(part)).toBeUndefined();
				// And a grant whose digest is that part is another grant, not a clash.
				let short = { ...approval(alice, client.id), codeHash: part };
				expect(await storage.oauth.approve(short, client)).toBe(true);
				expect((await storage.oauth.byCode(part))?.id).toBe(short.id);
				expect((await storage.oauth.byCode(whole.codeHash))?.id).toBe(whole.id);
			} finally {
				await storage.close();
			}
		});

		test("approves only in a login of the same person, until the moment that login expires", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let client = app();
				let borrowed = approval({ userId: bob.userId, sessionId: alice.sessionId }, client.id);
				expect(await storage.oauth.approve(borrowed, client)).toBe(false);
				expect(await storage.oauth.grant(borrowed.id)).toBeUndefined();
				// Her login lasts 30 days: an approval made at that very moment is refused, one a
				// millisecond before is stored.
				expect(await storage.oauth.approve(approval(alice, client.id, later(30 * DAY)), client))
					.toBe(false);
				expect(
					await storage.oauth.approve(approval(alice, client.id, later(30 * DAY - 1)), client),
				).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("a grant read is a copy: changing it changes nothing stored", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let grant = await connected(storage, alice);
				expect(await storage.oauth.revoke(grant.id, later(MINUTE))).toBe(true);
				let read = await storage.oauth.grant(grant.id);
				let stored = { generation: 1, rotatedAt: AT, usedAt: AT, endedAt: later(MINUTE) };
				expect(stamps(read)).toEqual(stored);
				for (let at of [read!.createdAt, read!.usedAt, read!.rotatedAt!, read!.endedAt!]) {
					at.setTime(0);
				}
				expect(stamps(await storage.oauth.grant(grant.id))).toEqual(stored);
				expect((await storage.oauth.grant(grant.id))?.createdAt).toEqual(AT);
			} finally {
				await storage.close();
			}
		});

		test("a refresh on a clock behind the grant's last use moves the generation but not that use back", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let grant = approval(alice, client.id);
				expect(await storage.oauth.approve(grant, client)).toBe(true);
				expect(await storage.oauth.redeem(grant.id, later(10_000))).toBe(true);
				// Another process, its clock five seconds behind, refreshes it.
				expect(await storage.oauth.rotate(grant.id, 1, later(5_000))).toBe(true);
				expect(stamps(await storage.oauth.grant(grant.id))).toEqual({
					generation: 2,
					rotatedAt: later(5_000),
					usedAt: later(10_000),
				});
			} finally {
				await storage.close();
			}
		});

		test("a login's sign-out counts from when it was first recorded, however often it is recorded again", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let carol = await person(storage);
				let client = app();
				await storage.oauth.signOut(alice.sessionId, later(MINUTE));
				await storage.oauth.signOut(alice.sessionId, later(DAY / 2));
				// Recorded again by a process whose clock is behind: that doesn't shorten it either.
				await storage.oauth.signOut(carol.sessionId, later(DAY / 2));
				await storage.oauth.signOut(carol.sessionId, later(MINUTE));
				// A GitHub refusal of Bob after he signed out of his login records it for his logins again;
				// his sign-in afterwards lifts the refusal.
				await storage.oauth.signOut(bob.sessionId, later(MINUTE));
				expect(await storage.githubRefusals.refuse(bob.userId, later(DAY / 2), AT)).toBe(true);
				await storage.githubRefusals.signedIn(bob.userId, later(DAY / 2 + MINUTE));
				for (let who of [alice, bob, carol]) await storage.sessions.delete(who.sessionId);
				let relogin = async (who: { userId: string; sessionId: string }) => {
					await storage.sessions.create({
						id: who.sessionId,
						userId: who.userId,
						createdAt: later(2 * DAY),
						expiresAt: later(32 * DAY),
					});
					return await storage.oauth.approve(approval(who, client.id, later(2 * DAY)), client);
				};

				// A shared database may hold other tests' rows, which go too.
				expect(await storage.oauth.sweep(later(MINUTE + OAUTH_SIGN_OUT_KEPT_MS)))
					.toBeGreaterThanOrEqual(2);
				for (let who of [alice, bob]) expect(await relogin(who)).toBe(true);
				expect(await relogin(carol)).toBe(false);
				await storage.sessions.delete(carol.sessionId);
				expect(await storage.oauth.sweep(later(DAY / 2 + OAUTH_SIGN_OUT_KEPT_MS)))
					.toBeGreaterThanOrEqual(1);
				expect(await relogin(carol)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("moves a grant's generation only from the one a caller read", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let pending = approval(alice, client.id);
				await storage.oauth.approve(pending, client);
				expect(await storage.oauth.rotate(pending.id, 0, AT)).toBe(false);
				await storage.oauth.redeem(pending.id, AT);

				let [first, second] = await Promise.all([
					storage.oauth.rotate(pending.id, 1, later(MINUTE)),
					storage.oauth.rotate(pending.id, 1, later(MINUTE)),
				]);
				expect([first, second].toSorted()).toEqual([false, true]);
				expect(stamps(await storage.oauth.grant(pending.id))).toEqual({
					generation: 2,
					rotatedAt: later(MINUTE),
					usedAt: later(MINUTE),
				});

				expect(await storage.oauth.revoke(pending.id, later(DAY))).toBe(true);
				expect(await storage.oauth.revoke(pending.id, later(DAY))).toBe(false);
				expect(await storage.oauth.rotate(pending.id, 2, later(DAY))).toBe(false);
				expect((await storage.oauth.grant(pending.id))?.endedAt).toEqual(later(DAY));
				expect(await storage.oauth.list(alice.userId)).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		test("records once when the person saw a redeemed grant, and nothing else", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let pending = approval(alice, client.id);
				expect(await storage.oauth.approve(pending, client)).toBe(true);
				expect(await storage.oauth.acknowledge(pending.id, AT)).toBe(false);
				await storage.oauth.redeem(pending.id, later(1_000));
				let redeemed = await storage.oauth.grant(pending.id);
				expect(redeemed).not.toHaveProperty("acknowledgedAt");

				expect(await storage.oauth.acknowledge(pending.id, later(MINUTE))).toBe(true);
				expect(await storage.oauth.acknowledge(pending.id, later(DAY))).toBe(false);
				expect(await storage.oauth.grant(pending.id)).toEqual({
					...redeemed!,
					acknowledgedAt: later(MINUTE),
				});
				expect((await storage.oauth.list(alice.userId))[0]?.acknowledgedAt).toEqual(later(MINUTE));
				expect(await storage.oauth.rotate(pending.id, 1, later(DAY))).toBe(true);
				expect((await storage.oauth.grant(pending.id))?.acknowledgedAt).toEqual(later(MINUTE));

				let ended = await connected(storage, alice, client);
				await storage.oauth.revoke(ended.id, later(MINUTE));
				expect(await storage.oauth.acknowledge(ended.id, later(DAY))).toBe(false);
				expect(await storage.oauth.grant(ended.id)).not.toHaveProperty("acknowledgedAt");
				expect((await storage.oauth.grant(ended.id))?.endedAt).toEqual(later(MINUTE));
				expect(await storage.oauth.acknowledge(crypto.randomUUID(), AT)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("a sign-out ends the grants its login approved, and refuses one it approves later", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let elsewhere = { ...alice, sessionId: crypto.randomUUID() };
				await storage.sessions.create({
					id: elsewhere.sessionId,
					userId: alice.userId,
					createdAt: AT,
					expiresAt: later(30 * DAY),
				});
				let bob = await person(storage);
				let client = app();
				await connected(storage, alice, client);
				let kept = await connected(storage, elsewhere, client);
				let bobs = await connected(storage, bob, client);

				expect(await storage.oauth.signOut(alice.sessionId, later(MINUTE))).toBe(1);
				expect(await storage.oauth.signOut(alice.sessionId, later(MINUTE))).toBe(0);
				expect((await storage.oauth.list(alice.userId)).map(found => found.id)).toEqual([kept.id]);
				expect((await storage.oauth.list(bob.userId)).map(found => found.id)).toEqual([bobs.id]);

				// An approval in that login that comes to be stored only now stores nothing, even
				// before the login itself is deleted.
				let afterwards = approval(alice, client.id, later(2 * MINUTE));
				expect(await storage.oauth.approve(afterwards, client)).toBe(false);
				expect(await storage.oauth.byCode(afterwards.codeHash)).toBeUndefined();
				// And once it is deleted, or has expired.
				await storage.sessions.delete(alice.sessionId);
				expect(await storage.oauth.approve(approval(alice, client.id, later(3 * MINUTE)), client))
					.toBe(false);
				expect(await storage.oauth.approve(approval(elsewhere, client.id, later(31 * DAY)), client))
					.toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("an approval racing its login's sign-out never outlives it", async () => {
			let storage = await openedStorage(factory);
			try {
				for (let round = 0; round < 10; round++) {
					let alice = await person(storage);
					let client = app();
					let grant = approval(alice, client.id);
					let [approved] = await Promise.all([
						storage.oauth.approve(grant, client),
						storage.oauth.signOut(alice.sessionId, later(MINUTE)),
					]);
					let stored = await storage.oauth.grant(grant.id);
					if (approved) expect(stored?.endedAt).toEqual(later(MINUTE));
					else expect(stored).toBeUndefined();
				}
			} finally {
				await storage.close();
			}
		});

		test("a GitHub refusal ends the person's grants in the same write, and refuses approvals until they sign in again", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let client = app();
				let hers = await connected(storage, alice, client);
				let his = await connected(storage, bob, client);
				// A refusal of a sign-in older than her latest says nothing about her: nothing ends.
				await storage.githubRefusals.signedIn(alice.userId, later(MINUTE));
				expect(await storage.githubRefusals.refuse(alice.userId, later(DAY), AT)).toBe(false);
				expect((await storage.oauth.list(alice.userId)).map(found => found.id)).toEqual([hers.id]);

				expect(await storage.githubRefusals.refuse(alice.userId, later(DAY), later(MINUTE))).toBe(
					true,
				);
				expect((await storage.oauth.grant(hers.id))?.endedAt).toEqual(later(DAY));
				let during = approval(alice, client.id, later(DAY + MINUTE));
				expect(await storage.oauth.approve(during, client)).toBe(false);
				// Only her logins: another person's login approves as before.
				expect(await storage.oauth.approve(approval(bob, client.id, later(DAY + MINUTE)), client))
					.toBe(true);

				await storage.githubRefusals.signedIn(alice.userId, later(2 * DAY));
				expect(await storage.oauth.list(alice.userId)).toEqual([]);
				expect(await storage.oauth.byCode(during.codeHash)).toBeUndefined();
				// Her sign-in lifted the refusal, but the login from before it, still stored, can't
				// approve; the new login can.
				expect(
					await storage.oauth.approve(approval(alice, client.id, later(2 * DAY + MINUTE)), client),
				)
					.toBe(false);
				let fresh = { userId: alice.userId, sessionId: crypto.randomUUID() };
				await storage.sessions.create({
					id: fresh.sessionId,
					userId: alice.userId,
					createdAt: later(2 * DAY),
					expiresAt: later(32 * DAY),
				});
				expect(
					await storage.oauth.approve(approval(fresh, client.id, later(2 * DAY + MINUTE)), client),
				)
					.toBe(true);
				expect((await storage.oauth.list(bob.userId)).map(found => found.id)).toEqual([his.id]);
			} finally {
				await storage.close();
			}
		});

		test("a pending GitHub refusal refuses approvals while it stands, ending nothing, and ends the person's grants once it is recorded", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let client = app();
				let hers = await connected(storage, alice, client);
				let his = await connected(storage, bob, client);
				await storage.githubRefusals.pend(alice.userId, later(MINUTE), "check-failed");
				expect(await storage.oauth.approve(approval(alice, client.id, later(2 * MINUTE)), client))
					.toBe(false);
				expect((await storage.oauth.grant(hers.id))?.endedAt).toBeUndefined();
				// GitHub took her authorization: she approves apps again.
				await storage.githubRefusals.settle(alice.userId, later(3 * MINUTE));
				expect(await storage.oauth.approve(approval(alice, client.id, later(4 * MINUTE)), client))
					.toBe(true);

				await storage.githubRefusals.pend(alice.userId, later(5 * MINUTE), "check-failed");
				expect(
					await storage.githubRefusals.refusePending(alice.userId, later(5 * MINUTE), later(DAY)),
				).toBe(true);
				expect((await storage.oauth.grant(hers.id))?.endedAt).toEqual(later(DAY));
				expect(await storage.oauth.list(alice.userId)).toEqual([]);
				// As for any recorded refusal, the logins she had then never approve again.
				await storage.githubRefusals.signedIn(alice.userId, later(2 * DAY));
				expect(
					await storage.oauth.approve(approval(alice, client.id, later(2 * DAY + MINUTE)), client),
				).toBe(false);
				expect((await storage.oauth.list(bob.userId)).map(found => found.id)).toEqual([his.id]);
			} finally {
				await storage.close();
			}
		});

		test("a pending GitHub refusal keeps a grant's code and refresh generation where they are, and they go on once it ends", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let unredeemed = approval(alice, client.id);
				expect(await storage.oauth.approve(unredeemed, client)).toBe(true);
				let redeemed = await connected(storage, alice, client);
				await storage.githubRefusals.pend(alice.userId, later(MINUTE / 4), "check-failed");
				expect(await storage.oauth.redeem(unredeemed.id, later(MINUTE / 2))).toBe("pending");
				expect(await storage.oauth.rotate(redeemed.id, 1, later(MINUTE / 2))).toBe("pending");
				expect(await storage.oauth.standsAt(redeemed.id, 1)).toBe("pending");
				expect((await storage.oauth.grant(unredeemed.id))?.generation).toBe(0);
				expect((await storage.oauth.grant(redeemed.id))?.generation).toBe(1);
				// What couldn't go on anyway says so first, hold or not: a code used already, a refresh
				// token moved on from.
				expect(await storage.oauth.redeem(redeemed.id, later(MINUTE / 2))).toBe(false);
				expect(await storage.oauth.rotate(redeemed.id, 2, later(MINUTE / 2))).toBe(false);
				expect(await storage.oauth.standsAt(redeemed.id, 2)).toBe(false);

				await storage.githubRefusals.settle(alice.userId, later(MINUTE / 2));
				expect(await storage.oauth.redeem(unredeemed.id, later(MINUTE / 2))).toBe(true);
				expect(await storage.oauth.rotate(redeemed.id, 1, later(MINUTE / 2))).toBe(true);
				expect(await storage.oauth.standsAt(redeemed.id, 2)).toBe(true);
				expect(await storage.oauth.revoke(redeemed.id, later(MINUTE))).toBe(true);
				expect(await storage.oauth.standsAt(redeemed.id, 2)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("a GitHub refusal refuses approvals in every login the person had, whatever the clocks say", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				// The refusal is recorded at a time before the login began, as a clock stepped back would.
				expect(
					await storage.githubRefusals.refuse(
						alice.userId,
						new Date(AT.getTime() - DAY),
						new Date(0),
					),
				)
					.toBe(true);
				await storage.githubRefusals.signedIn(alice.userId, later(MINUTE));
				expect(await storage.oauth.approve(approval(alice, client.id, later(2 * MINUTE)), client))
					.toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("an approval racing a GitHub refusal of its person never outlives it", async () => {
			let storage = await openedStorage(factory);
			try {
				for (let round = 0; round < 10; round++) {
					let alice = await person(storage);
					await storage.githubRefusals.signedIn(alice.userId, AT);
					let client = app();
					let grant = approval(alice, client.id);
					let [approved] = await Promise.all([
						storage.oauth.approve(grant, client),
						storage.githubRefusals.refuse(alice.userId, later(MINUTE), AT),
					]);
					let stored = await storage.oauth.grant(grant.id);
					if (approved) expect(stored?.endedAt).toEqual(later(MINUTE));
					else expect(stored).toBeUndefined();
				}
			} finally {
				await storage.close();
			}
		});

		test("forgets each row exactly at its limit, and keeps it a millisecond before", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let client = app();
				let idle = await connected(storage, alice, client);
				let old = await connected(storage, alice, client);
				let unredeemed = approval(alice, client.id);
				expect(await storage.oauth.approve(unredeemed, client)).toBe(true);
				let stale = app();
				let orphan = approval(alice, stale.id, later(10 * DAY));
				expect(await storage.oauth.approve(orphan, stale)).toBe(true);
				expect(await storage.oauth.redeem(orphan.id, later(10 * DAY))).toBe(true);
				expect(await storage.oauth.rotate(orphan.id, 1, later(85 * DAY))).toBe(true);
				for (let at of [29, 58, 87]) {
					expect(await storage.oauth.rotate(old.id, at / 29, later(at * DAY))).toBe(true);
					await storage.oauth.useClient(client.id, later(at * DAY));
				}
				let kept = async (
					at: number,
					rows: Array<[string, OAuthGrantRecord]>,
					present: boolean,
				) => {
					await storage.oauth.sweep(later(at));
					for (let [label, row] of rows) {
						expect([label, at, (await storage.oauth.grant(row.id)) !== undefined]).toEqual([
							label,
							at,
							present,
						]);
					}
				};

				// An unredeemed code goes when it expires.
				await kept(MINUTE - 1, [["unredeemed", unredeemed]], true);
				await kept(MINUTE, [["unredeemed", unredeemed]], false);

				// A sign-out refuses its login's approvals while the login is stored, and for exactly a
				// day after in any case. A stored login under the same id shows whether it is still kept.
				await storage.oauth.signOut(bob.sessionId, later(2 * MINUTE));
				let relogin = async () => {
					await storage.sessions.create({
						id: bob.sessionId,
						userId: bob.userId,
						createdAt: AT,
						expiresAt: later(30 * DAY),
					});
				};
				await storage.oauth.sweep(later(2 * MINUTE + OAUTH_SIGN_OUT_KEPT_MS));
				expect(await storage.oauth.approve(approval(bob, client.id, later(3 * MINUTE)), client))
					.toBe(false);
				await storage.sessions.delete(bob.sessionId);
				await storage.oauth.sweep(later(2 * MINUTE + OAUTH_SIGN_OUT_KEPT_MS - 1));
				await relogin();
				expect(await storage.oauth.approve(approval(bob, client.id, later(3 * MINUTE)), client))
					.toBe(false);
				await storage.sessions.delete(bob.sessionId);
				await storage.oauth.sweep(later(2 * MINUTE + OAUTH_SIGN_OUT_KEPT_MS));
				await relogin();
				expect(await storage.oauth.approve(approval(bob, client.id, later(4 * MINUTE)), client))
					.toBe(true);

				// A grant goes once unused for its idle time, however recently its client was used.
				await kept(OAUTH_GRANT_IDLE_MS - 1, [["idle", idle]], true);
				await kept(OAUTH_GRANT_IDLE_MS, [["idle", idle]], false);

				// A grant in use goes at its age limit; a live grant goes with its client once the client
				// is unused for the client's idle time.
				await kept(Math.min(OAUTH_CLIENT_IDLE_MS, OAUTH_GRANT_MAX_MS) - 1, [["old", old], [
					"orphan",
					orphan,
				]], true);
				expect(await storage.oauth.client(stale.id)).toBeDefined();
				await kept(OAUTH_CLIENT_IDLE_MS, [["orphan", orphan]], false);
				expect(await storage.oauth.client(stale.id)).toBeUndefined();
				await kept(OAUTH_GRANT_MAX_MS, [["old", old]], false);
				expect(await storage.oauth.client(client.id)).toBeDefined();
			} finally {
				await storage.close();
			}
		});

		test("binds a grant to a DPoP key only when its code is redeemed, and keeps it", async () => {
			let storage = await openedStorage(factory);
			try {
				let who = await person(storage);
				let client = app();
				let bound = approval(who, client.id);
				let unbound = approval(who, client.id);
				for (let grant of [bound, unbound]) {
					expect(await storage.oauth.approve(grant, client)).toBe(true);
				}
				expect(await storage.oauth.redeem(bound.id, AT, "thumbprint-a")).toBe(true);
				expect(await storage.oauth.redeem(bound.id, AT, "thumbprint-b")).toBe(false);
				expect(await storage.oauth.redeem(unbound.id, AT)).toBe(true);
				expect(await storage.oauth.rotate(bound.id, 1, later(MINUTE))).toBe(true);
				expect((await storage.oauth.grant(bound.id))?.dpopJkt).toBe("thumbprint-a");
				expect(await storage.oauth.grant(unbound.id)).not.toHaveProperty("dpopJkt");
				expect(
					(await storage.oauth.list(who.userId)).map(found => [found.id, found.dpopJkt]).toSorted(),
				).toEqual([[bound.id, "thumbprint-a"], [unbound.id, undefined]].toSorted());
			} finally {
				await storage.close();
			}
		});

		test("takes a DPoP proof's first use once, among callers at the same time, until swept", async () => {
			let storage = await openedStorage(factory);
			try {
				let proof = digest();
				let other = digest();
				let [first, second] = await Promise.all([
					storage.oauth.spendProof(proof, later(10 * MINUTE)),
					storage.oauth.spendProof(proof, later(10 * MINUTE)),
				]);
				expect([first, second].toSorted()).toEqual([false, true]);
				expect(await storage.oauth.spendProof(other, later(20 * MINUTE))).toBe(true);

				await storage.oauth.sweep(later(10 * MINUTE - 1));
				expect(await storage.oauth.spendProof(proof, later(30 * MINUTE))).toBe(false);
				// A shared database may hold other tests' rows, which go too.
				expect(await storage.oauth.sweep(later(10 * MINUTE))).toBeGreaterThanOrEqual(1);
				expect(await storage.oauth.spendProof(proof, later(30 * MINUTE))).toBe(true);
				expect(await storage.oauth.spendProof(other, later(30 * MINUTE))).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("forgets ended grants, unredeemed codes, unused clients and old sign-outs", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = app();
				let live = await connected(storage, alice, client);
				let ended = await connected(storage, alice, client);
				let idle = await connected(storage, alice, client);
				let unredeemed = approval(alice, client.id);
				await storage.oauth.approve(unredeemed, client);
				await storage.oauth.revoke(ended.id, AT);
				await storage.oauth.rotate(live.id, 1, later(20 * DAY));
				await storage.oauth.useClient(client.id, later(20 * DAY));
				let stale = app();
				let stales = await connected(storage, alice, stale);

				// A shared database may hold other tests' rows, which go too.
				expect(await storage.oauth.sweep(later(31 * DAY))).toBeGreaterThanOrEqual(4);
				expect(await storage.oauth.grant(live.id)).toBeDefined();
				for (let gone of [ended, unredeemed, idle, stales]) {
					expect(await storage.oauth.grant(gone.id)).toBeUndefined();
				}
				// The other client stays until it is 90 days unused.
				expect(await storage.oauth.client(stale.id)).toBeDefined();
				expect(await storage.oauth.sweep(later(91 * DAY))).toBeGreaterThanOrEqual(2);
				expect(await storage.oauth.client(stale.id)).toBeUndefined();
				expect(await storage.oauth.grant(live.id)).toBeUndefined();
				expect(await storage.oauth.client(client.id)).toBeDefined();

				// A sign-out is kept at least a day, and while its login is stored, refusing approvals
				// begun in that login.
				let bob = await person(storage);
				await storage.oauth.signOut(bob.sessionId, later(MINUTE));
				await storage.oauth.sweep(later(2 * DAY));
				expect(await storage.oauth.approve(approval(bob, client.id, later(2 * MINUTE)), client))
					.toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("approves a device authorization once, in one write that stores its grant", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = { ...app(), redirectUris: [] };
				let request = deviceRequest(client.id);
				expect(await storage.oauth.startDevice(request, 1_000_000)).toBe(true);
				expect(await storage.oauth.device(request.deviceHash)).toEqual(request);
				expect(await storage.oauth.deviceByUserCode(request.userCode)).toEqual(request);
				expect(await storage.oauth.device(digest())).toBeUndefined();

				let grant = deviceGrant(alice, request, later(MINUTE));
				expect(await storage.oauth.approveDevice(request.deviceHash, grant, client)).toBe(
					"approved",
				);
				expect(await storage.oauth.device(request.deviceHash)).toEqual({
					...request,
					decision: "approved",
					decidedAt: later(MINUTE),
					grantId: grant.id,
				});
				expect(await storage.oauth.byCode(request.deviceHash)).toEqual(grant);
				expect(await storage.oauth.client(client.id)).toEqual(client);
				// Decided once: a second approval stores no second grant, and a denial changes nothing.
				let again = deviceGrant(alice, request, later(2 * MINUTE));
				expect(await storage.oauth.approveDevice(request.deviceHash, again, client)).toBe(
					"decided",
				);
				expect(await storage.oauth.grant(again.id)).toBeUndefined();
				expect(await storage.oauth.denyDevice(request.deviceHash, later(2 * MINUTE))).toBe(false);
				expect((await storage.oauth.device(request.deviceHash))?.decision).toBe("approved");
				// The grant's code is the device code, redeemed once before the request expires.
				expect(await storage.oauth.redeem(grant.id, later(2 * MINUTE))).toBe(true);
				expect(await storage.oauth.redeem(grant.id, later(3 * MINUTE))).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("two decisions racing on one device authorization: exactly one is recorded, with at most one grant", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let bob = await person(storage);
				let client = { ...app(), redirectUris: [] };
				for (let round = 0; round < 5; round++) {
					let request = deviceRequest(client.id);
					expect(await storage.oauth.startDevice(request, 1_000_000)).toBe(true);
					let first = deviceGrant(alice, request, later(MINUTE));
					let second = deviceGrant(bob, request, later(MINUTE));
					let outcomes = await Promise.all([
						storage.oauth.approveDevice(request.deviceHash, first, client),
						storage.oauth.approveDevice(request.deviceHash, second, client),
						storage.oauth.denyDevice(request.deviceHash, later(MINUTE)),
					]);
					let approved = outcomes.filter(outcome => outcome === "approved").length;
					let denied = outcomes[2] ? 1 : 0;
					expect([round, approved + denied]).toEqual([round, 1]);
					let stored = [await storage.oauth.grant(first.id), await storage.oauth.grant(second.id)]
						.filter(Boolean);
					expect([round, stored.length]).toEqual([round, approved]);
					let decided = await storage.oauth.device(request.deviceHash);
					expect([round, decided?.decision]).toEqual([round, denied ? "denied" : "approved"]);
					if (approved) expect([round, decided?.grantId]).toEqual([round, stored[0]!.id]);
				}
			} finally {
				await storage.close();
			}
		});

		test("a device authorization's denial is final, and nothing is decided once it expires", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = { ...app(), redirectUris: [] };
				let denied = deviceRequest(client.id);
				expect(await storage.oauth.startDevice(denied, 1_000_000)).toBe(true);
				expect(await storage.oauth.denyDevice(denied.deviceHash, later(MINUTE))).toBe(true);
				expect(await storage.oauth.denyDevice(denied.deviceHash, later(MINUTE))).toBe(false);
				let grant = deviceGrant(alice, denied, later(2 * MINUTE));
				expect(await storage.oauth.approveDevice(denied.deviceHash, grant, client)).toBe("decided");
				expect(await storage.oauth.grant(grant.id)).toBeUndefined();
				expect(await storage.oauth.device(denied.deviceHash)).toEqual({
					...denied,
					decision: "denied",
					decidedAt: later(MINUTE),
				});

				let expiring = deviceRequest(client.id);
				expect(await storage.oauth.startDevice(expiring, 1_000_000)).toBe(true);
				let late = deviceGrant(alice, expiring, expiring.expiresAt);
				expect(await storage.oauth.approveDevice(expiring.deviceHash, late, client)).toBe(
					"decided",
				);
				expect(await storage.oauth.denyDevice(expiring.deviceHash, expiring.expiresAt)).toBe(false);
				let justInTime = deviceGrant(alice, expiring, new Date(expiring.expiresAt.getTime() - 1));
				expect(await storage.oauth.approveDevice(expiring.deviceHash, justInTime, client))
					.toBe("approved");
			} finally {
				await storage.close();
			}
		});

		test("a device approval in a login that signed out is refused, and leaves it undecided", async () => {
			let storage = await openedStorage(factory);
			try {
				let alice = await person(storage);
				let client = { ...app(), redirectUris: [] };
				let request = deviceRequest(client.id);
				expect(await storage.oauth.startDevice(request, 1_000_000)).toBe(true);
				await storage.oauth.signOut(alice.sessionId, later(MINUTE));
				let grant = deviceGrant(alice, request, later(2 * MINUTE));
				expect(await storage.oauth.approveDevice(request.deviceHash, grant, client)).toBe(
					"refused",
				);
				expect(await storage.oauth.grant(grant.id)).toBeUndefined();
				expect(await storage.oauth.device(request.deviceHash)).toEqual(request);
			} finally {
				await storage.close();
			}
		});

		test("a device poll sooner than its interval adds five seconds to it", async () => {
			let storage = await openedStorage(factory);
			try {
				let request = deviceRequest(app().id);
				expect(await storage.oauth.startDevice(request, 1_000_000)).toBe(true);
				expect(await storage.oauth.pollDevice(request.deviceHash, later(0)))
					.toEqual({ slowDown: false, intervalSeconds: 5 });
				expect(await storage.oauth.pollDevice(request.deviceHash, later(4_999)))
					.toEqual({ slowDown: true, intervalSeconds: 10 });
				expect(await storage.oauth.pollDevice(request.deviceHash, later(14_998)))
					.toEqual({ slowDown: true, intervalSeconds: 15 });
				expect(await storage.oauth.pollDevice(request.deviceHash, later(29_998)))
					.toEqual({ slowDown: false, intervalSeconds: 15 });
				expect((await storage.oauth.device(request.deviceHash))?.polledAt).toEqual(later(29_998));
				expect(await storage.oauth.pollDevice(digest(), later(0))).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("keeps user codes and device codes unique, and only so many device authorizations waiting", async () => {
			let storage = await openedStorage(factory);
			try {
				let client = app().id;
				// Every request not expired counts, whenever it began: a database an earlier run used is
				// first swept of everything, so no request of that run is still waiting then.
				await storage.oauth.sweep(new Date(8_000_000_000_000_000));
				let from = later(3_650 * DAY);
				let first = deviceRequest(client, from);
				expect(await storage.oauth.startDevice(first, 2)).toBe(true);
				await expect(
					storage.oauth.startDevice(
						{ ...deviceRequest(client, from), userCode: first.userCode },
						2,
					),
				).rejects.toThrow();
				await expect(
					storage.oauth.startDevice({
						...deviceRequest(client, from),
						deviceHash: first.deviceHash,
					}, 2),
				).rejects.toThrow();
				expect(await storage.oauth.startDevice(deviceRequest(client, from), 2)).toBe(true);
				let third = deviceRequest(client, from);
				expect(await storage.oauth.startDevice(third, 2)).toBe(false);
				expect(await storage.oauth.device(third.deviceHash)).toBeUndefined();
				// Once the first two expire, they no longer count.
				expect(await storage.oauth.startDevice(deviceRequest(client, first.expiresAt), 2)).toBe(
					true,
				);
				// Started all at once at the limit: exactly as many as it leaves room for.
				let crowded = new Date(first.expiresAt.getTime() + 24 * 60 * MINUTE);
				let started = await Promise.all(
					Array.from(
						{ length: 8 },
						() => storage.oauth.startDevice(deviceRequest(client, crowded), 3),
					),
				);
				expect(started.filter(Boolean)).toHaveLength(3);
				// Requests can reach storage in another order than they began: one begun later and
				// stored first counts against one begun before it.
				let reversed = new Date(crowded.getTime() + 24 * 60 * MINUTE);
				expect(
					await storage.oauth.startDevice(
						deviceRequest(client, new Date(reversed.getTime() + MINUTE)),
						1,
					),
				).toBe(true);
				expect(await storage.oauth.startDevice(deviceRequest(client, reversed), 1)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("forgets a device authorization an hour after it expired, and keeps it a millisecond before", async () => {
			let storage = await openedStorage(factory);
			try {
				let request = deviceRequest(app().id);
				expect(await storage.oauth.startDevice(request, 1_000_000)).toBe(true);
				let forgotten = request.expiresAt.getTime() + OAUTH_DEVICE_KEPT_MS;
				await storage.oauth.sweep(new Date(forgotten - 1));
				expect(await storage.oauth.device(request.deviceHash)).toEqual(request);
				expect(await storage.oauth.sweep(new Date(forgotten))).toBeGreaterThanOrEqual(1);
				expect(await storage.oauth.device(request.deviceHash)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
