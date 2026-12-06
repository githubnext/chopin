import { describe, expect, test } from "bun:test";

import { openedStorage } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { GitHubRevocation } from "./port";

const SIGNED_IN = new Date("2026-01-03T03:00:00.000Z");
const AT = new Date("2026-01-03T03:04:05.000Z");
const LATER = new Date("2026-01-03T03:34:05.000Z");
const WEEK_LATER = new Date("2026-01-10T03:04:05.000Z");

export function githubRevocationContract(name: string, factory: StorageFactory) {
	describe(`${name} GitHub revocation deliveries`, () => {
		test("takes a delivery once, with its refusal, and a redelivery changes nothing", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				let delivery = crypto.randomUUID();
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				await storage.githubRefusals.signedIn(id, SIGNED_IN);
				expect(await storage.githubRefusals.revocation(delivery)).toBeUndefined();

				expect(await storage.githubRefusals.revoked(id, delivery, AT, false)).toEqual({
					userId: id,
					at: AT,
					refused: true,
					first: true,
				});
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(AT);

				// They sign in again; the same delivery, redelivered later, refuses nothing anew.
				await storage.githubRefusals.signedIn(id, LATER);
				expect(await storage.githubRefusals.revoked(id, delivery, WEEK_LATER, false)).toEqual({
					userId: id,
					at: AT,
					refused: true,
					first: false,
				});
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				// Their sign-in lifted the refusal, which is still when GitHub last refused them.
				expect(await storage.githubRefusals.lastRefusedAt(id)).toEqual(AT);
				expect(await storage.githubRefusals.revocation(delivery)).toEqual({
					userId: id,
					at: AT,
					refused: true,
				});
			} finally {
				await storage.close();
			}
		});

		test("keeps a stale delivery without refusing, and knows no stranger", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				let delivery = crypto.randomUUID();
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				expect(await storage.githubRefusals.revoked(id, delivery, AT, true)).toEqual({
					userId: id,
					at: AT,
					refused: false,
					first: true,
				});
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				expect(await storage.githubRefusals.revoked(id, delivery, LATER, false)).toMatchObject({
					refused: false,
				});
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();

				let stranger = `U_${crypto.randomUUID()}`;
				let unknown = crypto.randomUUID();
				expect(await storage.githubRefusals.revoked(stranger, unknown, AT, false)).toBeUndefined();
				expect(await storage.githubRefusals.revocation(unknown)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("takes one of two deliveries of the same ID at once", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				let delivery = crypto.randomUUID();
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let both = (await Promise.all([
					storage.githubRefusals.revoked(id, delivery, AT, false),
					storage.githubRefusals.revoked(id, delivery, LATER, false),
				])).map(taken => taken as GitHubRevocation & { first: boolean });
				expect(both.map(taken => taken.first).toSorted()).toEqual([false, true]);
				let taken = both.find(taken => taken.first);
				expect(both.map(other => other.at)).toEqual([taken!.at, taken!.at]);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(taken!.at);
			} finally {
				await storage.close();
			}
		});

		test("never moves a standing refusal's time back for a delivery taken earlier", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				expect(await storage.githubRefusals.refuse(id, LATER, LATER)).toBe(true);
				let taken = await storage.githubRefusals.revoked(id, crypto.randomUUID(), AT, false);
				expect(taken).toEqual(expect.objectContaining({ at: AT, refused: true, first: true }));
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(LATER);
				// Two deliveries taken in one order and recorded in the other.
				let other = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id: other, login: other, avatarUrl: "", now: SIGNED_IN });
				await storage.githubRefusals.revoked(other, crypto.randomUUID(), LATER, false);
				await storage.githubRefusals.revoked(other, crypto.randomUUID(), AT, false);
				expect(await storage.githubRefusals.refusedAt(other)).toEqual(LATER);
			} finally {
				await storage.close();
			}
		});

		test("reads a person's newest sealed sign-ins, refused or not, and no one else's", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				let other = `U_${crypto.randomUUID()}`;
				for (let user of [id, other]) {
					await storage.users.put({ id: user, login: user, avatarUrl: "", now: SIGNED_IN });
				}
				let credentials = {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				};
				let login = (userId: string, minute: number, expiresAt = WEEK_LATER) => ({
					id: crypto.randomUUID(),
					userId,
					createdAt: new Date(SIGNED_IN.getTime() + minute * 60_000),
					expiresAt,
					credentials,
				});
				let logins = [1, 2, 3, 4].map(minute => login(id, minute));
				for (let each of [...logins, login(other, 5), login(id, 6, AT)]) {
					await storage.sessions.create(each);
				}
				await storage.sessions.create({ ...login(id, 7), credentials: undefined });
				await storage.githubRefusals.refuse(id, AT, AT);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(AT);
				let newest = await storage.sessions.sealedOf(id, LATER, 3);
				expect(newest.map(each => each.id)).toEqual([logins[3]!.id, logins[2]!.id, logins[1]!.id]);
			} finally {
				await storage.close();
			}
		});

		test("takes nothing where their sealed logins aren't as they were checked", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				let login = {
					id: crypto.randomUUID(),
					userId: id,
					createdAt: SIGNED_IN,
					expiresAt: WEEK_LATER,
					credentials: {
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: new Uint8Array(64).fill(2),
						revision: 1,
					},
				};
				await storage.sessions.create(login);
				let delivery = crypto.randomUUID();
				for (let kept of [new Map(), new Map([[login.id, 2]])]) {
					expect(await storage.githubRefusals.revoked(id, delivery, AT, false, kept)).toBe(
						"changed",
					);
				}
				expect(await storage.githubRefusals.revocation(delivery)).toBeUndefined();
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				expect(
					await storage.githubRefusals.revoked(id, delivery, AT, false, new Map([[login.id, 1]])),
				).toMatchObject({ refused: true, first: true });
			} finally {
				await storage.close();
			}
		});

		test("forgets deliveries taken before a time", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				let old = crypto.randomUUID();
				let recent = crypto.randomUUID();
				await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
				await storage.githubRefusals.revoked(id, old, AT, false);
				await storage.githubRefusals.revoked(id, recent, WEEK_LATER, false);
				expect(await storage.githubRefusals.forgetRevocations(LATER)).toBeGreaterThanOrEqual(1);
				expect(await storage.githubRefusals.revocation(old)).toBeUndefined();
				expect(await storage.githubRefusals.revocation(recent)).toBeDefined();
			} finally {
				await storage.close();
			}
		});
	});
}
