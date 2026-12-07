import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { ChatQueueRow } from "./model";

/**
 * A message waiting in line for a Planner turn keeps what its turn needs in a store of its own,
 * apart from the transcript; a starting process finds every unarchived top-level document with
 * one, its threads' included.
 */
export function waitingChatContract(name: string, factory: StorageFactory) {
	describe(`${name} messages waiting in line`, () => {
		test("keeps a row per waiting message, lists a document's in order, and lets one go", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let row = (
					entryId: string,
					at: number,
					extra: Partial<ChatQueueRow> = {},
				): ChatQueueRow => ({
					channelId,
					thread: "",
					entryId,
					userId: "U_ana",
					handle: "ana",
					createdAt: new Date(1_700_000_000_000 + at),
					...extra,
				});
				await storage.chatQueue.put(
					lease,
					row("b", 2, {
						sessionId: "s",
						focus: { channelId: "child", title: "Child" },
						orchestrated: { source: "doc", from: "Whole app" },
						invoked: true,
						caller: { asked: "2026-12-07T00:00:00.000Z", generation: 4, grant: "g" },
						repository: { id: "R", owner: "o", name: "n", defaultBranch: "main" },
					}),
				);
				await storage.chatQueue.put(lease, row("a", 1));
				await storage.chatQueue.put(lease, row("c", 3, { thread: "root" }));
				let listed = await storage.chatQueue.list(channelId);
				expect(listed.map(value => [value.thread, value.entryId])).toEqual([
					["", "a"],
					["", "b"],
					["root", "c"],
				]);
				expect(listed[1]).toEqual(row("b", 2, {
					sessionId: "s",
					focus: { channelId: "child", title: "Child" },
					orchestrated: { source: "doc", from: "Whole app" },
					invoked: true,
					caller: { asked: "2026-12-07T00:00:00.000Z", generation: 4, grant: "g" },
					repository: { id: "R", owner: "o", name: "n", defaultBranch: "main" },
				}));
				await storage.chatQueue.delete(lease, channelId, "", "a");
				// A writer whose lease was taken over writes nothing.
				let stale = { ...lease, fencing: lease.fencing - 1 };
				await expect(storage.chatQueue.put(stale, row("z", 9))).rejects.toMatchObject({
					failure: "conflict",
				});
				await expect(storage.chatQueue.delete(stale, channelId, "", "b")).rejects.toMatchObject({
					failure: "conflict",
				});
				expect((await storage.chatQueue.list(channelId)).map(value => value.entryId)).toEqual([
					"b",
					"c",
				]);
			} finally {
				await storage.close();
			}
		});

		test("names the unarchived top-level documents with a waiting message, a thread's included", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let document = (title: string, parentChannelId?: string) =>
					storage.channels.create({
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						createdBy: userId,
						now,
						id: crypto.randomUUID(),
						title: `${title} ${id("c")}`,
						...(parentChannelId ? { parentChannelId } : {}),
					});
				let waiting = await document("Waiting");
				let threaded = await document("Thread");
				let none = await document("None");
				let archived = await document("Archived");
				let put = (target: string, thread = "") =>
					storage.chatQueue.put(lease, {
						channelId: target,
						thread,
						entryId: crypto.randomUUID(),
						userId,
						handle: "ana",
						createdAt: now,
					});
				await put(waiting.id);
				await put(threaded.id, "root");
				await put(archived.id);
				await storage.channels.archive({ id: archived.id, now, lease: await testLease(storage) });

				let found = await storage.chatQueue.channels();
				expect(found).toContain(waiting.id);
				expect(found).toContain(threaded.id);
				expect(found).not.toContain(none.id);
				expect(found).not.toContain(archived.id);
				expect(found).not.toContain(channelId);
			} finally {
				await storage.close();
			}
		});
	});
}
