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
				before: new Date(now + 1),
				now: new Date(now + 1),
				token: "old-claim",
				until: new Date(now + 30_000),
			};
			expect(await store.claim(lease, claim)).toEqual(row);
			await storage.leases.release(lease);
			let successor = (await storage.leases.acquire(lease.name, "successor", 60_000))!;
			await expect(store.settle(lease, channelId, row.id, claim.token, true)).rejects.toThrow();
			expect(await store.claim(successor, { ...claim, token: "new-claim" })).toEqual(row);
			await store.settle(successor, channelId, row.id, "new-claim", true);
			expect(await store.claim(successor, claim)).toBeUndefined();
			expect(await store.seen(channelId, row.id, claim.now)).toBe(true);
			await store.keep(successor, row, 10);
			expect(await store.claim(successor, claim)).toBeUndefined();
			let repeated = { ...row, id: "review-again", queuedAt: new Date(now + 2) };
			expect(await store.keep(successor, repeated, 10)).toEqual({ result: "kept", expired: false });
			expect(
				await store.claim(successor, {
					...claim,
					before: new Date(now + 3),
					now: new Date(now + 3),
				}),
			).toEqual(
				repeated,
			);
			await storage.channels.archive({ id: channelId, now: claim.now, lease: successor });
			expect(await store.seen(channelId, repeated.id, claim.now)).toBe(false);
		} finally {
			await storage.close();
		}
	},
);
