import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { StorageAdapter } from "./port";

const NOW = new Date("2026-01-03T03:00:00.000Z");
const LATER = new Date("2026-01-03T03:10:00.000Z");

async function person(storage: StorageAdapter): Promise<string> {
	let userId = id("user");
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
	return userId;
}

/** A login with credentials, its ciphertext filled with `fill`. */
async function login(
	storage: StorageAdapter,
	userId: string,
	fill: number,
	expiresAt = new Date(NOW.getTime() + 24 * 60 * 60_000),
): Promise<string> {
	let sessionId = id("session");
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: NOW,
		expiresAt,
		credentials: {
			secretHash: new Uint8Array(32).fill(1),
			ciphertext: new Uint8Array(64).fill(fill),
			revision: 1,
		},
	});
	return sessionId;
}

/** Later than any owed revocation's time, whichever clock storage keeps them on. */
const FAR = new Date("2999-01-01T00:00:00.000Z");

/** What storage owes for `sessionId` by `at`, if anything. */
async function owedFor(storage: StorageAdapter, sessionId: string, at = FAR) {
	return (await storage.revocationsOwed.due(at, 1_000)).find(owed => owed.session.id === sessionId);
}

export function revocationOwedContract(name: string, factory: StorageFactory) {
	describe(`${name} revocations owed for ended logins`, () => {
		test("every way a login with credentials is deleted owes its revocation, with what opens it", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let other = await person(storage);
				let deleted = await login(storage, userId, 2);
				let signedOut = await login(storage, userId, 3);
				let everywhere = await login(storage, other, 4);
				let expired = await login(storage, userId, 5, new Date(NOW.getTime() + 60_000));
				let rested = await login(storage, userId, 6);
				let kept = await login(storage, userId, 7);
				let before = (await storage.revocationsOwed.count()).count;
				expect(await storage.sessions.delete(deleted, lease, NOW)).toBe(true);
				expect((await storage.sessions.signOut(signedOut, NOW, lease)).outcome).toBe("deleted");
				expect(await storage.sessions.deleteForUser(other, NOW, lease)).toEqual([everywhere]);
				expect(await storage.sessions.deleteExpired(LATER)).toBeGreaterThanOrEqual(1);
				// Held for a turn, then deleted as its last rest goes.
				let { restId } = await storage.sessions.rest(
					rested,
					id("planner"),
					{ session: id("agent"), turn: id("turn") },
					NOW,
					lease,
				);
				expect((await storage.sessions.signOut(rested, NOW, lease)).outcome).toBe("held");
				expect(await storage.sessions.unrest(rested, restId!, lease)).toBe(true);
				for (
					let [sessionId, fill] of [
						[deleted, 2],
						[signedOut, 3],
						[everywhere, 4],
						[expired, 5],
						[rested, 6],
					] as const
				) {
					let owed = await owedFor(storage, sessionId);
					expect(owed?.session.id).toBe(sessionId);
					expect(owed?.session.createdAt).toEqual(NOW);
					expect(owed?.credentials).toEqual({
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: new Uint8Array(64).fill(fill),
						revision: 1,
					});
					expect(owed?.attempts).toBe(0);
				}
				// A login that wasn't deleted owes nothing.
				expect(await owedFor(storage, kept)).toBeUndefined();
				expect((await storage.revocationsOwed.count()).count).toBe(before + 5);
			} finally {
				await storage.close();
			}
		});

		test("carries the refresh token a renewal presented, which the next revision clears", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let sessionId = await login(storage, userId, 2);
				let mark = new Uint8Array(48).fill(9);
				let other = new Uint8Array(48).fill(7);
				expect(await storage.sessions.present(sessionId, 1, mark, lease, NOW)).toBe(true);
				// Once claimed, not again, by any attempt; nor at a revision storage doesn't keep.
				expect(await storage.sessions.present(sessionId, 1, other, lease, NOW)).toBe(false);
				expect(await storage.sessions.present(sessionId, 2, other, lease, NOW)).toBe(false);
				expect((await storage.sessions.get(sessionId, NOW))?.presented).toEqual(mark);
				// Another attempt's claim clears nothing; this one's does.
				await storage.sessions.unpresent(sessionId, other);
				expect((await storage.sessions.get(sessionId, NOW))?.presented).toEqual(mark);
				await storage.sessions.unpresent(sessionId, mark);
				expect((await storage.sessions.get(sessionId, NOW))?.presented).toBeUndefined();
				expect(await storage.sessions.present(sessionId, 1, mark, lease, NOW)).toBe(true);
				// The next revision is stored: its refresh token is presented to nobody yet.
				expect(
					await storage.sessions.rotate(sessionId, 1, {
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: new Uint8Array(64).fill(3),
						revision: 2,
					}, lease),
				).toBe(true);
				expect((await storage.sessions.get(sessionId, NOW))?.presented).toBeUndefined();
				expect(await storage.sessions.present(sessionId, 2, mark, lease, NOW)).toBe(true);
				// Deleted, the owed revocation carries it.
				expect(await storage.sessions.delete(sessionId, lease, NOW)).toBe(true);
				expect((await owedFor(storage, sessionId))?.presented).toEqual(mark);
			} finally {
				await storage.close();
			}
		});

		test("is put off as an attempt fails, presented once, and gone once done", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let sessionId = await login(storage, await person(storage), 2);
				expect(await storage.sessions.delete(sessionId, lease, NOW)).toBe(true);
				let mark = new Uint8Array(48).fill(8);
				let other = new Uint8Array(48).fill(6);
				// Claimed only at the revision storage owes, and only once.
				expect(await storage.revocationsOwed.present(sessionId, 2, mark, lease, NOW)).toBe(false);
				expect(await storage.revocationsOwed.present(sessionId, 1, mark, lease, NOW)).toBe(true);
				expect(await storage.revocationsOwed.present(sessionId, 1, other, lease, NOW)).toBe(false);
				// Another attempt's claim keeps nothing in its place; this one's keeps the grant it got.
				let moved = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(4),
					revision: 2,
				};
				// Kept by its exact claim alone, whatever holds the writer lease meanwhile.
				expect(await storage.revocationsOwed.restage(sessionId, other, moved)).toBe(false);
				expect(await storage.revocationsOwed.restage(sessionId, mark, moved)).toBe(true);
				expect((await owedFor(storage, sessionId))?.credentials).toEqual(moved);
				expect((await owedFor(storage, sessionId))?.presented).toBeUndefined();
				// What was owed before it was kept in its place is done with nothing: the grant kept
				// stays owed, and a claim at the revision before is refused.
				expect(await storage.revocationsOwed.done(sessionId, { revision: 1, claim: mark }, lease))
					.toBe(false);
				expect(await storage.revocationsOwed.done(sessionId, { revision: 1 }, lease)).toBe(false);
				expect(await storage.revocationsOwed.present(sessionId, 1, other, lease, NOW)).toBe(false);
				expect((await owedFor(storage, sessionId))?.credentials).toEqual(moved);
				// A claim nothing recorded the outcome of is taken over by its exact bytes, at its revision.
				expect(await storage.revocationsOwed.present(sessionId, 2, other, lease, NOW)).toBe(true);
				let reclaim = (revision: number, from: Uint8Array, to: Uint8Array, olderThanMs: number) =>
					storage.revocationsOwed.reclaim(sessionId, revision, from, to, olderThanMs, lease, NOW);
				expect(await reclaim(1, other, mark, 0)).toBe(false);
				expect(await reclaim(2, mark, other, 0)).toBe(false);
				// Not before it is as old as asked, by storage's clock.
				expect(await reclaim(2, other, mark, 60 * 60_000)).toBe(false);
				expect(await reclaim(2, other, mark, 0)).toBe(true);
				expect((await owedFor(storage, sessionId))?.presented).toEqual(mark);
				await storage.revocationsOwed.unpresent(sessionId, mark);
				// Claimed again, then cleared by that claim alone.
				expect(await storage.revocationsOwed.present(sessionId, 2, mark, lease, NOW)).toBe(true);
				await storage.revocationsOwed.unpresent(sessionId, other);
				expect((await owedFor(storage, sessionId))?.presented).toEqual(mark);
				await storage.revocationsOwed.unpresent(sessionId, mark);
				expect((await owedFor(storage, sessionId))?.presented).toBeUndefined();
				expect(await storage.revocationsOwed.present(sessionId, 2, mark, lease, NOW)).toBe(true);
				// Put off until FAR: not due a moment before.
				await storage.revocationsOwed.failed(sessionId, FAR, lease);
				expect(await owedFor(storage, sessionId, new Date(FAR.getTime() - 1))).toBeUndefined();
				let owed = await owedFor(storage, sessionId);
				expect([owed?.attempts, owed?.presented]).toEqual([1, mark]);
				// Done only for exactly what is owed: its revision, with the claim it carries.
				expect(await storage.revocationsOwed.done(sessionId, { revision: 2 }, lease)).toBe(false);
				expect(await storage.revocationsOwed.done(sessionId, { revision: 2, claim: other }, lease))
					.toBe(false);
				let before = (await storage.revocationsOwed.count()).count;
				expect(await storage.revocationsOwed.done(sessionId, { revision: 2, claim: mark }, lease))
					.toBe(true);
				expect(await owedFor(storage, sessionId)).toBeUndefined();
				expect((await storage.revocationsOwed.count()).count).toBe(before - 1);
			} finally {
				await storage.close();
			}
		});
	});
}
