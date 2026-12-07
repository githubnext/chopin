import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";
import { StorageError } from "./errors";
import { machine, owner, replacedToken } from "./machine-contract";

import type { StorageFactory } from "./contract-support";
import type { PlannerCredential } from "./model";
import type { StorageAdapter } from "./port";

const AT = new Date("2026-01-02T03:04:05.000Z");

function later(seconds: number): Date {
	return new Date(AT.getTime() + seconds * 1_000);
}

function digest(): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(32));
}

async function paired(storage: StorageAdapter) {
	let { channelId, userId, sessionId } = await userAndChannel(storage);
	let input = machine(await owner(storage));
	await storage.machines.create(input);
	let credential = (expiresAt: Date, overrides: Partial<PlannerCredential> = {}) => ({
		digest: digest(),
		machineId: input.id,
		channelId,
		expiresAt,
		...overrides,
	});
	return {
		channelId,
		machineId: input.id,
		credential,
		userId,
		sessionId,
		tokenHash: input.tokenHash,
		replace: () => replacedToken(storage, input.id),
	};
}

export function plannerCredentialContract(name: string, factory: StorageFactory) {
	describe(`${name} machine Planner credentials`, () => {
		test("finds a credential by its digest until it expires, and hands back copies", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential } = await paired(storage);
				let stored = credential(later(900));
				await storage.plannerCredentials.put(stored);
				expect(await storage.plannerCredentials.find(stored.digest, AT)).toEqual(stored);
				expect(await storage.plannerCredentials.find(stored.digest, later(899))).toEqual(stored);
				// The expiry moment itself is already too late, as for every session.
				expect(await storage.plannerCredentials.find(stored.digest, later(900))).toBeUndefined();
				expect(await storage.plannerCredentials.find(digest(), AT)).toBeUndefined();
				let found = (await storage.plannerCredentials.find(stored.digest, AT))!;
				found.digest[0] = found.digest[0]! ^ 0xff;
				expect(await storage.plannerCredentials.find(stored.digest, AT)).toEqual(stored);
				// A starting server lists those not expired (of this machine's, in a shared database).
				let live = async (at: Date) =>
					(await storage.plannerCredentials.live(at)).filter(value =>
						value.machineId === stored.machineId
					);
				expect(await live(later(899))).toEqual([stored]);
				expect(await live(later(900))).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		test("without a time, judges a credential's expiry on the store's own clock as it reads it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, machineId, channelId, tokenHash } = await paired(storage);
				// The store's clock: the database's, or this process's where storage is kept in it.
				let now = (await storage.now?.() ?? new Date()).getTime();
				let live = credential(new Date(now + 60_000));
				let ended = credential(new Date(now - 1_000));
				await storage.plannerCredentials.put(live);
				await storage.plannerCredentials.put(ended);
				expect(await storage.plannerCredentials.find(live.digest)).toEqual(live);
				expect(await storage.plannerCredentials.find(ended.digest)).toBeUndefined();
				expect((await storage.plannerCredentials.standing(live.digest, tokenHash))?.credential)
					.toEqual(live);
				expect(await storage.plannerCredentials.standing(ended.digest, tokenHash))
					.toBeUndefined();
				expect(await storage.plannerCredentials.forDocument(machineId, channelId)).toEqual([live]);
			} finally {
				await storage.close();
			}
		});

		test("reads a credential with its machine's token and its document's archive and reset, together", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, channelId, tokenHash, replace } = await paired(storage);
				let stored = credential(later(900));
				await storage.plannerCredentials.put(stored);
				let standing = () => storage.plannerCredentials.standing(stored.digest, tokenHash, AT);
				expect(await standing()).toEqual({ credential: stored, machineHolds: true, document: {} });
				// Another token is not the machine's.
				expect(
					(await storage.plannerCredentials.standing(stored.digest, digest(), AT))?.machineHolds,
				).toBe(false);
				// Expired, or unknown: nothing.
				expect(await storage.plannerCredentials.standing(stored.digest, tokenHash, later(900)))
					.toBeUndefined();
				expect(await storage.plannerCredentials.standing(digest(), tokenHash, AT)).toBeUndefined();
				// A reset and an archive are read with it.
				await storage.channels.markPlannerReset(channelId, later(1));
				expect((await standing())?.document).toEqual({ plannerResetAt: later(1) });
				await storage.channels.archive({
					id: channelId,
					now: later(2),
					lease: await testLease(storage),
				});
				expect((await standing())?.document).toEqual({
					archivedAt: later(2),
					plannerResetAt: later(1),
				});
				// Once the machine's token is replaced, the token asked about is no longer its.
				await replace();
				expect((await standing())?.machineHolds).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("reads which signers' signatures no longer stand with the credential, only when asked", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, tokenHash } = await paired(storage);
				let stored = credential(later(900));
				await storage.plannerCredentials.put(stored);
				let signer = machine(await owner(storage), {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
				});
				delete signer.credentials;
				await storage.machines.create(signer);
				let standing = (asked?: readonly string[]) =>
					storage.plannerCredentials.standing(stored.digest, tokenHash, AT, asked);
				expect(await standing()).not.toHaveProperty("revokedSigners");
				expect((await standing([]))?.revokedSigners).toEqual([]);
				expect((await standing([signer.id]))?.revokedSigners).toEqual([]);
				// An unknown machine is no signer.
				let unknown = id("machine");
				expect((await standing([signer.id, unknown]))?.revokedSigners).toEqual([unknown]);
				await storage.machines.revokeSnapshotSigner(await testLease(storage), signer.id, AT);
				expect((await standing([unknown, signer.id]))?.revokedSigners).toEqual([
					unknown,
					signer.id,
				]);
			} finally {
				await storage.close();
			}
		});

		test("refuses a digest already stored, an unknown machine and an unknown document", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential } = await paired(storage);
				let stored = credential(later(900));
				await storage.plannerCredentials.put(stored);
				let failure = async (input: PlannerCredential) => {
					let error = await storage.plannerCredentials.put(input).catch(err => err);
					expect(error).toBeInstanceOf(StorageError);
					return (error as StorageError).failure;
				};
				expect(await failure(credential(later(900), { digest: stored.digest }))).toBe("conflict");
				expect(await failure(credential(later(900), { machineId: id("nobody") }))).toBe("missing");
				expect(await failure(credential(later(900), { channelId: id("nowhere") }))).toBe(
					"missing",
				);
			} finally {
				await storage.close();
			}
		});

		test("forgets one credential, one machine's credentials for a document, or all of its own", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, machineId, credential, tokenHash, replace } = await paired(storage);
				let lease = await testLease(storage);
				let other = (await userAndChannel(storage)).channelId;
				let a = credential(later(900));
				let b = credential(later(900));
				let c = credential(later(900), { channelId: other });
				for (let stored of [a, b, c]) await storage.plannerCredentials.put(stored);

				expect(await storage.plannerCredentials.delete(a.digest)).toBe(true);
				expect(await storage.plannerCredentials.delete(a.digest)).toBe(false);
				expect(await storage.plannerCredentials.find(a.digest, AT)).toBeUndefined();

				expect(await storage.plannerCredentials.deleteForMachine(lease, machineId, channelId)).toBe(
					1,
				);
				expect(await storage.plannerCredentials.find(b.digest, AT)).toBeUndefined();
				expect(await storage.plannerCredentials.find(c.digest, AT)).toEqual(c);

				let replaced = credential(later(900), { machineTokenHash: tokenHash });
				expect(await storage.plannerCredentials.put(replaced)).toBe(true);
				let token = await replace();
				// One asked for with the replaced token, written after it was replaced, is not stored.
				let late = credential(later(900), { machineTokenHash: tokenHash });
				expect(await storage.plannerCredentials.put(late)).toBe(false);
				expect(await storage.plannerCredentials.find(late.digest, AT)).toBeUndefined();
				let current = credential(later(900), { machineTokenHash: token });
				expect(await storage.plannerCredentials.put(current)).toBe(true);
				expect(await storage.plannerCredentials.find(current.digest, AT)).toEqual(current);
				expect(await storage.plannerCredentials.deleteReplaced(lease, machineId, token)).toBe(2);
				expect(await storage.plannerCredentials.find(replaced.digest, AT)).toBeUndefined();
				expect(await storage.plannerCredentials.find(current.digest, AT)).toEqual(current);

				expect(await storage.plannerCredentials.deleteForMachine(lease, machineId)).toBe(1);
				expect(await storage.plannerCredentials.find(current.digest, AT)).toBeUndefined();
				expect(await storage.plannerCredentials.deleteForMachine(lease, machineId)).toBe(0);
			} finally {
				await storage.close();
			}
		});

		test("only the current writer can withdraw a Planner credential", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, machineId, credential } = await paired(storage);
				let lease = await testLease(storage);
				expect(await storage.leases.release(lease)).toBe(true);
				let successor = (await storage.leases.acquire(lease.name, id("successor"), 60_000))!;
				let fresh = credential(later(900));
				expect(await storage.plannerCredentials.put(fresh)).toBe(true);

				await expect(storage.plannerCredentials.deleteForMachine(lease, machineId, channelId))
					.rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.plannerCredentials.deleteForMachine(lease, machineId))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.plannerCredentials.find(fresh.digest, AT)).toEqual(fresh);

				expect(await storage.plannerCredentials.deleteForMachine(successor, machineId, channelId))
					.toBe(1);
				expect(await storage.plannerCredentials.find(fresh.digest, AT)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("late token replacement cleanup leaves the current token's Planner credential usable", async () => {
			let storage = await openedStorage(factory);
			try {
				let { machineId, credential, replace } = await paired(storage);
				let former = await testLease(storage);
				let replaced = await replace();
				let older = credential(later(900), { machineTokenHash: replaced });
				expect(await storage.plannerCredentials.put(older)).toBe(true);
				let current = await replace();
				let fresh = credential(later(900), { machineTokenHash: current });
				expect(await storage.plannerCredentials.put(fresh)).toBe(true);

				expect(await storage.leases.release(former)).toBe(true);
				let lease = (await storage.leases.acquire(former.name, id("successor"), 60_000))!;
				await expect(storage.plannerCredentials.deleteReplaced(former, machineId, current))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.plannerCredentials.deleteReplaced(lease, machineId, replaced)).toBe(0);
				expect(await storage.plannerCredentials.find(fresh.digest, AT)).toEqual(fresh);
				expect(await storage.plannerCredentials.deleteReplaced(lease, machineId, current)).toBe(1);
				expect(await storage.plannerCredentials.find(older.digest, AT)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("keeps who a teammate's Planner on the machine is for, and refuses someone it doesn't know", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, userId } = await paired(storage);
				let guest = credential(later(900), { requester: userId });
				await storage.plannerCredentials.put(guest);
				expect(await storage.plannerCredentials.find(guest.digest, AT)).toEqual(guest);
				let own = credential(later(900));
				await storage.plannerCredentials.put(own);
				expect(await storage.plannerCredentials.find(own.digest, AT)).not.toHaveProperty(
					"requester",
				);
				let error = await storage.plannerCredentials.put(
					credential(later(900), { requester: id("nobody") }),
				).catch(err => err);
				expect((error as StorageError).failure).toBe("missing");
			} finally {
				await storage.close();
			}
		});

		test("never reads again a credential whose requester's sign-out generation grew since it was handed out, whatever the times say", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, userId, tokenHash } = await paired(storage);
				let lease = await testLease(storage);
				let { generation } = await storage.sessions.signOutStanding(userId);
				// Handed out at a time later than the sign-out below is stamped with, as when the
				// database's clock stepped back between them.
				let kept = credential(later(900), {
					requester: userId,
					createdAt: later(60),
					signOutGeneration: generation,
				});
				expect(await storage.plannerCredentials.put(kept)).toBe(true);
				let operation = crypto.randomUUID();
				await storage.sessions.deleteForUser(userId, AT, lease, operation);
				await storage.sessions.finishSignOutEverywhere(userId, operation, AT, lease);
				expect(await storage.plannerCredentials.find(kept.digest, AT)).toBeUndefined();
				expect(await storage.plannerCredentials.standing(kept.digest, tokenHash, AT))
					.toBeUndefined();
				// One handed out with the generation read before the sign-out is never stored after it.
				let late = credential(later(900), {
					requester: userId,
					createdAt: later(120),
					signOutGeneration: generation,
				});
				expect(await storage.plannerCredentials.put(late)).toBe(false);
				// One with the generation read after it stands, whatever its time.
				let { generation: now } = await storage.sessions.signOutStanding(userId);
				let fresh = credential(later(900), {
					requester: userId,
					createdAt: later(-60),
					signOutGeneration: now,
				});
				expect(await storage.plannerCredentials.put(fresh)).toBe(true);
				expect(await storage.plannerCredentials.find(fresh.digest, AT)).toEqual(fresh);
			} finally {
				await storage.close();
			}
		});

		test("never reads again a credential handed out at or before its requester was signed out everywhere", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, machineId, credential, userId, tokenHash } = await paired(storage);
				let lease = await testLease(storage);
				let before = credential(later(900), { requester: userId, createdAt: later(-1) });
				let atTheTime = credential(later(900), { requester: userId, createdAt: AT });
				let untimed = credential(later(900), { requester: userId });
				let after = credential(later(900), { requester: userId, createdAt: later(1) });
				let own = credential(later(900), { createdAt: later(-1) });
				for (let stored of [before, atTheTime, untimed, after, own]) {
					await storage.plannerCredentials.put(stored);
				}
				expect(await storage.plannerCredentials.find(before.digest, AT)).toEqual(before);
				let operation = crypto.randomUUID();
				await storage.sessions.deleteForUser(userId, AT, lease, operation);
				// Until the sign-out is finished, none of theirs is read, whenever it was handed out.
				expect(await storage.plannerCredentials.find(after.digest, AT)).toBeUndefined();
				expect(await storage.sessions.finishSignOutEverywhere(userId, operation, AT, lease))
					.toBe(true);
				for (let gone of [before, atTheTime, untimed]) {
					expect(await storage.plannerCredentials.find(gone.digest, AT)).toBeUndefined();
				}
				expect(await storage.plannerCredentials.find(after.digest, AT)).toEqual(after);
				expect(await storage.plannerCredentials.find(own.digest, AT)).toEqual(own);
				// Nor read with what it rests on, for handing out what can't be taken back.
				expect(await storage.plannerCredentials.standing(before.digest, tokenHash, AT))
					.toBeUndefined();
				expect((await storage.plannerCredentials.standing(after.digest, tokenHash, AT))?.credential)
					.toEqual(after);
				let listed = await storage.plannerCredentials.forDocument(machineId, channelId, AT);
				expect(listed.map(value => value.createdAt?.getTime()).toSorted()).toEqual(
					[later(-1).getTime(), later(1).getTime()],
				);
				let live = (await storage.plannerCredentials.live(AT)).filter(value =>
					value.machineId === machineId
				);
				expect(live).toHaveLength(2);
				// One handed out at or before that time, or with no time, is never stored after it.
				let late = credential(later(900), { requester: userId, createdAt: AT });
				expect(await storage.plannerCredentials.put(late)).toBe(false);
				expect(await storage.plannerCredentials.put(credential(later(900), { requester: userId })))
					.toBe(false);
				expect(await storage.plannerCredentials.find(late.digest, AT)).toBeUndefined();
				let fresh = credential(later(900), { requester: userId, createdAt: later(2) });
				expect(await storage.plannerCredentials.put(fresh)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("stores a credential authorized with a login only while that login still has its cookie", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential, userId, sessionId } = await paired(storage);
				let lease = await testLease(storage);
				let authorized = () => credential(later(900), { requester: userId, createdAt: AT });
				expect(await storage.plannerCredentials.put(authorized(), sessionId)).toBe(true);
				expect(await storage.plannerCredentials.put(authorized(), id("another-login"))).toBe(false);
				// Its browser signs out of it, with a turn resting on it or not: nothing more is stored.
				await storage.sessions.rest(
					sessionId,
					id("planner"),
					{ session: id("s"), turn: "t" },
					AT,
					lease,
				);
				expect((await storage.sessions.signOut(sessionId, AT, lease)).outcome).toBe("held");
				let held = authorized();
				expect(await storage.plannerCredentials.put(held, sessionId)).toBe(false);
				expect(await storage.plannerCredentials.find(held.digest, AT)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("lists a machine's unexpired credentials for one document, and no other's", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, machineId, credential, userId } = await paired(storage);
				let other = (await userAndChannel(storage)).channelId;
				let guest = credential(later(900), { requester: userId });
				let own = credential(later(600));
				let expired = credential(later(10));
				let elsewhere = credential(later(900), { channelId: other });
				for (let stored of [guest, own, expired, elsewhere]) {
					await storage.plannerCredentials.put(stored);
				}
				let listed = await storage.plannerCredentials.forDocument(machineId, channelId, later(10));
				expect(listed.map(value => value.expiresAt.getTime()).sort()).toEqual(
					[own, guest].map(value => value.expiresAt.getTime()),
				);
				expect(listed.find(value => value.requester)?.requester).toBe(userId);
				expect(await storage.plannerCredentials.forDocument(id("nobody"), channelId, AT))
					.toEqual([]);
			} finally {
				await storage.close();
			}
		});

		test("sweeps expired credentials and leaves the others", async () => {
			let storage = await openedStorage(factory);
			try {
				let { credential } = await paired(storage);
				let expired = credential(later(10));
				let live = credential(later(900));
				await storage.plannerCredentials.put(expired);
				await storage.plannerCredentials.put(live);
				expect(await storage.plannerCredentials.deleteExpired(later(10))).toBeGreaterThanOrEqual(1);
				expect(await storage.plannerCredentials.find(expired.digest, AT)).toBeUndefined();
				expect(await storage.plannerCredentials.find(live.digest, AT)).toEqual(live);
			} finally {
				await storage.close();
			}
		});

		test("goes with its document", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, credential } = await paired(storage);
				let stored = credential(later(900));
				await storage.plannerCredentials.put(stored);
				let lease = await testLease(storage);
				await storage.channels.archive({ id: channelId, now: AT, lease });
				expect(await storage.channels.delete({ id: channelId, lease })).toHaveLength(1);
				expect(await storage.plannerCredentials.find(stored.digest, AT)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
