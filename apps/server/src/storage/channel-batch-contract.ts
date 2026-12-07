import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";

export function channelBatchContract(name: string, factory: StorageFactory) {
	describe(`${name} channels read together`, () => {
		test("reads every channel named that exists, archived ones too, each once", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let archived = await storage.channels.create({
					id: id("channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: `Archived ${id("t")}`,
					createdBy: userId,
					now: new Date("2026-01-03T04:00:00.000Z"),
				});
				await storage.channels.archive({
					id: archived.id,
					now: new Date("2026-01-03T05:00:00.000Z"),
					lease: await testLease(storage),
				});
				let missing = id("channel");
				let read = await storage.channels.getMany([channelId, missing, archived.id, channelId]);
				expect([...read.keys()].sort()).toEqual([channelId, archived.id].sort());
				expect(read.get(channelId)).toEqual(await storage.channels.get(channelId));
				expect(read.get(archived.id)).toEqual(await storage.channels.get(archived.id));
				expect(read.get(archived.id)?.archivedAt).toBeInstanceOf(Date);
				expect(read.has(missing)).toBe(false);
				expect((await storage.channels.getMany([])).size).toBe(0);
			} finally {
				await storage.close();
			}
		});
	});
}
