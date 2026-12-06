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

				// When GitHub last refused them is kept once a sign-in lifts the refusal, and never moves
				// back.
				await storage.githubRefusals.signedIn(id, new Date(LATER.getTime() + 1));
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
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
	});
}
