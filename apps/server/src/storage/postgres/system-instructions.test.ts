import { expect, test } from "bun:test";

import { userAndChannel } from "../contract-support";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

test.skipIf(!url)(
	"a new writer can deliver a waiting system instruction; the old writer can't settle it",
	async () => {
		let storage = new PostgresStorage(url!);
		try {
			await storage.migrate();
			let { channelId, userId, lease } = await userAndChannel(storage);
			let now = Date.now();
			let row = {
				channelId,
				id: "review-notes",
				key: "notes",
				queuedAt: new Date(now),
				expiresAt: new Date(now + 60_000),
				instruction: { userId, handle: "octocat", text: "Review the notes." },
			};
			let store = storage.systemInstructions;
			expect(await store.keep(lease, row, 10)).toEqual({ result: "kept", expired: false });
			expect(await store.keep(lease, row, 10)).toEqual({ result: "kept", expired: false });
			let claim = {
				channelId,
				now: new Date(now + 1),
				token: "old-claim",
				until: new Date(now + 30_000),
			};
			expect(await store.claim(lease, claim)).toBeUndefined();
			await store.allow(lease, channelId, new Date(now + 1));
			expect(await store.claim(lease, claim)).toEqual({ ...row, sending: false, unsentTries: 0 });
			await storage.leases.release(lease);
			let successor = (await storage.leases.acquire(lease.name, "successor", 60_000))!;
			await expect(store.settle(lease, channelId, row.id, claim.token, "delivered")).rejects
				.toThrow();
			await expect(store.sending(lease, channelId, row.id, claim.token, claim.now)).rejects
				.toThrow();
			expect(await store.claim(successor, { ...claim, token: "new-claim" })).toEqual({
				...row,
				sending: false,
				unsentTries: 0,
			});
			expect(await store.sending(successor, channelId, row.id, "old-claim", claim.now)).toBe(false);
			expect(await store.sending(successor, channelId, row.id, "new-claim", claim.now)).toBe(true);
			await store.settle(successor, channelId, row.id, "new-claim", "delivered");
			expect(await store.claim(successor, claim)).toBeUndefined();
			expect(await store.seen(channelId, row.id, claim.now)).toBe(true);
			expect(await store.waiting(channelId, row.key, claim.now)).toBe(false);
			await store.keep(successor, row, 10);
			expect(await store.claim(successor, claim)).toBeUndefined();
			let repeated = { ...row, id: "review-again", queuedAt: new Date(now + 2) };
			expect(await store.keep(successor, repeated, 10)).toEqual({ result: "kept", expired: false });
			expect(await store.waiting(channelId, row.key, claim.now)).toBe(true);
			let later = { ...claim, now: new Date(now + 3) };
			expect(await store.claim(successor, later)).toBeUndefined();
			await store.allow(successor, channelId, new Date(now + 3));
			expect(await store.claim(successor, later)).toEqual({
				...repeated,
				sending: false,
				unsentTries: 0,
			});
			await storage.channels.archive({ id: channelId, now: claim.now, lease: successor });
			expect(await store.seen(channelId, repeated.id, claim.now)).toBe(false);
		} finally {
			await storage.close();
		}
	},
);

test.skipIf(!url)(
	"an unsent instruction can be sent again, one that may have been sent comes back marked, and archiving its focus removes it",
	async () => {
		let storage = new PostgresStorage(url!);
		try {
			await storage.migrate();
			let { channelId, userId, lease } = await userAndChannel(storage);
			let root = (await storage.channels.get(channelId))!;
			let child = await storage.channels.create({
				id: crypto.randomUUID(),
				title: "Finding",
				repositoryId: root.repositoryId,
				repositoryOwner: root.repositoryOwner,
				repositoryName: root.repositoryName,
				createdBy: userId,
				parentChannelId: channelId,
				now: new Date(),
			});
			let now = Date.now();
			let row = {
				channelId,
				id: "review-finding",
				key: "finding",
				queuedAt: new Date(now),
				expiresAt: new Date(now + 60_000),
				instruction: {
					userId,
					handle: "octocat",
					text: "Review the finding.",
					focus: { channelId: child.id, title: child.title },
				},
			};
			let store = storage.systemInstructions;
			expect(await store.keep(lease, row, 10)).toEqual({ result: "kept", expired: false });
			await store.allow(lease, channelId, new Date(now + 1));
			let claim = { channelId, now: new Date(now + 1), token: "first", until: new Date(now + 1) };
			expect(await store.claim(lease, claim)).toEqual({ ...row, sending: false, unsentTries: 0 });
			expect(await store.sending(lease, channelId, row.id, "first", claim.now)).toBe(true);
			await store.settle(lease, channelId, row.id, "first", "unsent");
			let second = { ...claim, token: "second", until: new Date(now + 2) };
			expect(await store.claim(lease, second)).toEqual({ ...row, sending: false, unsentTries: 1 });
			expect(await store.sending(lease, channelId, row.id, "second", claim.now)).toBe(true);
			let third = { ...claim, now: new Date(now + 2), token: "third", until: new Date(now + 3) };
			expect(await store.claim(lease, third)).toEqual({ ...row, sending: true, unsentTries: 1 });

			await storage.channels.archive({ id: child.id, now: new Date(), lease });
			expect(await store.seen(channelId, row.id, claim.now)).toBe(false);
			let again = { ...row, id: "review-again", key: "again" };
			expect(await store.keep(lease, again, 10)).toEqual({ result: "closed", expired: false });
			await storage.channels.restore({ id: child.id, now: new Date() });
			await store.allow(lease, channelId, new Date(now + 4));
			expect(await store.claim(lease, { ...third, now: new Date(now + 4), token: "fourth" }))
				.toBeUndefined();
		} finally {
			await storage.close();
		}
	},
);

test.skipIf(!url)(
	"an instruction kept let through can be claimed by the next writer with no request first",
	async () => {
		let storage = new PostgresStorage(url!);
		try {
			await storage.migrate();
			let { channelId, userId, lease } = await userAndChannel(storage);
			let now = Date.now();
			let row = {
				channelId,
				id: "follow-up",
				key: "follow-up",
				queuedAt: new Date(now),
				expiresAt: new Date(now + 60_000),
				instruction: { userId, handle: "octocat", text: "Read the run's results." },
			};
			let store = storage.systemInstructions;
			expect(await store.keep(lease, { ...row, eligible: true }, 10)).toEqual({
				result: "kept",
				expired: false,
			});
			await storage.leases.release(lease);
			let successor = (await storage.leases.acquire(lease.name, "successor", 60_000))!;
			// The successor's clock reads earlier than the row's, and no person has asked yet.
			let claim = {
				channelId,
				now: new Date(now - 5_000),
				token: "next-writer",
				until: new Date(now + 30_000),
			};
			expect(await store.claim(successor, claim)).toEqual({
				...row,
				sending: false,
				unsentTries: 0,
			});
			expect(await store.sending(successor, channelId, row.id, claim.token, claim.now)).toBe(true);
			await store.settle(successor, channelId, row.id, claim.token, "delivered");
			expect(await store.claim(successor, { ...claim, token: "again" })).toBeUndefined();
		} finally {
			await storage.close();
		}
	},
);

test.skipIf(!url)(
	"a keep committing after an empty allow/claim pre-check is delivered, and a stale writer never mutates or claims",
	async () => {
		let storage = new PostgresStorage(url!);
		try {
			await storage.migrate();
			let { channelId, userId, lease } = await userAndChannel(storage);
			let now = Date.now();
			let store = storage.systemInstructions;

			// Empty allow and claim pre-checks find nothing and leave state untouched.
			await store.allow(lease, channelId, new Date(now + 5));
			expect(
				await store.claim(lease, {
					channelId,
					now: new Date(now + 5),
					token: "early-empty",
					until: new Date(now + 30_000),
				}),
			).toBeUndefined();

			// A keep(eligible=false) that commits after that earlier allow is made eligible by the next
			// allow and claimed once the Planner is attached.
			let deferred = {
				channelId,
				id: "after-empty-allow",
				key: "after-empty-allow",
				queuedAt: new Date(now + 1),
				expiresAt: new Date(now + 60_000),
				instruction: { userId, handle: "octocat", text: "Deliver after later allow." },
			};
			expect(await store.keep(lease, deferred, 10)).toEqual({ result: "kept", expired: false });
			expect(
				await store.claim(lease, {
					channelId,
					now: new Date(now + 6),
					token: "before-second-allow",
					until: new Date(now + 30_000),
				}),
			).toBeUndefined();
			await store.allow(lease, channelId, new Date(now + 10));
			expect(
				await store.claim(lease, {
					channelId,
					now: new Date(now + 10),
					token: "claimed-deferred",
					until: new Date(now + 30_000),
				}),
			).toEqual({ ...deferred, sending: false, unsentTries: 0 });
			await store.settle(lease, channelId, deferred.id, "claimed-deferred", "delivered");

			// A keep(eligible=true) committing after an empty claim is immediately claimable.
			let asked = {
				channelId,
				id: "after-empty-claim",
				key: "after-empty-claim",
				queuedAt: new Date(now + 15),
				expiresAt: new Date(now + 60_000),
				instruction: { userId, handle: "octocat", text: "Deliver immediately once attached." },
				eligible: true as const,
			};
			expect(
				await store.claim(lease, {
					channelId,
					now: new Date(now + 15),
					token: "empty-before-asked",
					until: new Date(now + 30_000),
				}),
			).toBeUndefined();
			expect(await store.keep(lease, asked, 10)).toEqual({ result: "kept", expired: false });

			// Lease handover: stale writer cannot claim or mutate when a row waits, and on an empty
			// document its pre-check writes nothing and never claims.
			await storage.leases.release(lease);
			let successor = (await storage.leases.acquire(lease.name, "successor", 60_000))!;
			await expect(
				store.claim(lease, {
					channelId,
					now: new Date(now + 16),
					token: "stale-claim",
					until: new Date(now + 30_000),
				}),
			).rejects.toThrow();
			expect(
				await store.claim(successor, {
					channelId,
					now: new Date(now + 16),
					token: "fresh-claim",
					until: new Date(now + 30_000),
				}),
			).toEqual({
				channelId,
				id: asked.id,
				key: asked.key,
				queuedAt: asked.queuedAt,
				expiresAt: asked.expiresAt,
				instruction: asked.instruction,
				sending: false,
				unsentTries: 0,
			});
			await store.settle(successor, channelId, asked.id, "fresh-claim", "delivered");
			// Empty document with stale lease: writes nothing and never answers claimed.
			await store.allow(lease, channelId, new Date(now + 20));
			expect(
				await store.claim(lease, {
					channelId,
					now: new Date(now + 20),
					token: "stale-empty",
					until: new Date(now + 30_000),
				}),
			).toBeUndefined();
		} finally {
			await storage.close();
		}
	},
);
