import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";

const MINUTE = 60_000;

export function versionContract(name: string, factory: StorageFactory) {
	describe(`${name} document versions`, () => {
		test("extends a session until edits pause or Chopin's own edits begin", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, userId } = await userAndChannel(storage);
				let at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 3, minutes));
				let record = (
					revision: number,
					minutes: number,
					authorId?: string,
				) =>
					storage.versions.record({
						channelId,
						...(authorId ? { authorId } : {}),
						revision,
						source: `# Plan ${revision}\n`,
						sourceHash: `hash-${revision}`,
						now: at(minutes),
						idleMs: 10 * MINUTE,
					});

				let first = await record(1, 0, userId);
				let extended = await record(2, 5, userId);
				expect(extended?.id).toBe(first?.id);
				expect(extended?.startedAt).toEqual(at(0));
				expect(extended?.updatedAt).toEqual(at(5));

				let chopin = await record(3, 6);
				expect(chopin?.id).not.toBe(first?.id);
				expect(chopin?.authorId).toBeUndefined();
				let paused = await record(4, 30, userId);
				expect(paused?.id).not.toBe(first?.id);
				// The same source as the latest session records nothing.
				expect(await record(4, 31, userId)).toBeUndefined();

				let listed = await storage.versions.list(channelId, 10);
				expect(listed.map(version => version.revision)).toEqual([4, 3, 2]);
				expect(listed[0]).toMatchObject({ authorId: userId, authorLogin: "octocat" });
				expect(await storage.versions.list(channelId, 1)).toHaveLength(1);

				let stored = await storage.versions.get(channelId, first!.id);
				expect(stored).toMatchObject({ revision: 2, source: "# Plan 2\n" });
				expect(await storage.versions.get(id("channel"), first!.id)).toBeUndefined();

				expect(await storage.versions.previous(channelId, paused!.id)).toMatchObject({
					id: chopin!.id,
					source: "# Plan 3\n",
				});
				expect(await storage.versions.previous(channelId, first!.id)).toBeUndefined();

				// A summary sticks to the source it describes and lapses when the session moves on.
				expect(
					await storage.versions.summarize({
						channelId,
						id: paused!.id,
						sourceHash: "hash-stale",
						summary: "Never stored",
					}),
				).toBe(false);
				expect(
					await storage.versions.summarize({
						channelId,
						id: paused!.id,
						sourceHash: "hash-4",
						summary: "Rewrote the plan",
					}),
				).toBe(true);
				expect((await storage.versions.list(channelId, 1))[0]?.summary).toBe("Rewrote the plan");
				await record(5, 32, userId);
				expect((await storage.versions.list(channelId, 1))[0]?.summary).toBeUndefined();

				// A restore never extends the session before it, so that session stays restorable.
				let restored = await storage.versions.record({
					channelId,
					authorId: userId,
					revision: 6,
					source: "# Plan 2\n",
					sourceHash: "hash-restored",
					now: at(33),
					idleMs: 10 * MINUTE,
					newSession: true,
				});
				expect(restored?.id).not.toBe(paused!.id);
				expect(await storage.versions.get(channelId, paused!.id)).toMatchObject({ revision: 5 });
			} finally {
				await storage.close();
			}
		});

		test("keeps people editing together in one session, crediting each once in order", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, userId } = await userAndChannel(storage);
				let other = id("user");
				await storage.users.put({ id: other, login: "hubot", avatarUrl: "", now: new Date(0) });
				let at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 3, minutes));
				let record = (revision: number, minutes: number, authorIds: string[]) =>
					storage.versions.record({
						channelId,
						authorIds,
						revision,
						source: `# Plan ${revision}\n`,
						sourceHash: `hash-${revision}`,
						now: at(minutes),
						idleMs: 10 * MINUTE,
						spanMs: 10 * MINUTE,
					});

				let first = await record(1, 0, [other, userId]);
				expect(first?.authors.map(author => author.login)).toEqual(["hubot", "octocat"]);
				expect(first).toMatchObject({ authorId: other, authorLogin: "hubot" });
				let together = await record(2, 4, [userId, other]);
				expect(together?.id).toBe(first?.id);
				expect(together?.authors.map(author => author.login)).toEqual(["hubot", "octocat"]);
				expect(together?.authors[1]).toEqual({
					id: userId,
					login: "octocat",
					avatarUrl: "https://example.test/a",
				});
				// A session that began ten minutes ago is not extended, however busy.
				let later = await record(3, 10, [userId]);
				expect(later?.id).not.toBe(first?.id);
				expect(later?.authors.map(author => author.login)).toEqual(["octocat"]);
				expect((await storage.versions.list(channelId, 10)).map(version => version.revision))
					.toEqual([3, 2]);
				expect((await storage.versions.get(channelId, first!.id))?.source).toBe("# Plan 2\n");
			} finally {
				await storage.close();
			}
		});

		test("starts a session when its first edit was made, and never goes back a revision", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, userId } = await userAndChannel(storage);
				let at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 3, minutes));
				let started = await storage.versions.record({
					channelId,
					authorId: userId,
					revision: 5,
					source: "# Plan 5\n",
					sourceHash: "hash-5",
					startedAt: at(1),
					now: at(2),
					idleMs: 10 * MINUTE,
				});
				expect(started?.startedAt).toEqual(at(1));
				expect(started?.updatedAt).toEqual(at(2));
				// A record of an earlier revision, as from a writer that handed the document over late.
				expect(
					await storage.versions.record({
						channelId,
						authorId: userId,
						revision: 4,
						source: "# Plan 4\n",
						sourceHash: "hash-4",
						now: at(3),
						idleMs: 10 * MINUTE,
					}),
				).toBeUndefined();
				expect(
					await storage.versions.record({
						channelId,
						revision: 3,
						source: "# Plan 3\n",
						sourceHash: "hash-3",
						now: at(40),
						idleMs: 10 * MINUTE,
						newSession: true,
					}),
				).toBeUndefined();
				let versions = await storage.versions.list(channelId, 10);
				expect(versions.map(version => [version.revision, version.sourceHash])).toEqual([
					[5, "hash-5"],
				]);
				// A clock that went back never makes a session end before it began.
				let back = await storage.versions.record({
					channelId,
					revision: 6,
					source: "# Plan 6\n",
					sourceHash: "hash-6",
					startedAt: at(50),
					now: at(45),
					idleMs: 10 * MINUTE,
				});
				expect(back?.startedAt).toEqual(at(45));
				expect(back?.updatedAt).toEqual(at(45));
				expect(back?.authors).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		test("moves on with edits that come back to what the newest session holds", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, userId } = await userAndChannel(storage);
				let other = id("user");
				await storage.users.put({ id: other, login: "hubot", avatarUrl: "", now: new Date(0) });
				let at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 3, minutes));
				let record = (revision: number, source: string, minutes: number, authorIds: string[]) =>
					storage.versions.record({
						channelId,
						authorIds,
						revision,
						source,
						sourceHash: `hash:${source}`,
						now: at(minutes),
						idleMs: 10 * MINUTE,
					});
				let first = await record(2, "# Plan\n", 0, [userId]);
				// Someone typed and took it out again: revision 4 holds what revision 2 did.
				expect(await record(4, "# Plan\n", 1, [other])).toBeUndefined();
				let [listed] = await storage.versions.list(channelId, 10);
				expect(listed?.id).toBe(first!.id);
				expect(listed?.revision).toBe(4);
				expect(listed?.updatedAt).toEqual(at(1));
				expect(listed?.authors.map(author => author.login)).toEqual(["octocat", "hubot"]);
				// So revision 3, recorded late, is still older than the newest session.
				expect(await record(3, "# Plan, edited\n", 2, [other])).toBeUndefined();
				expect((await storage.versions.get(channelId, first!.id))?.source).toBe("# Plan\n");
			} finally {
				await storage.close();
			}
		});

		test("lists and steps back through sessions by revision, whatever the clocks said", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, userId } = await userAndChannel(storage);
				let at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 3, minutes));
				let first = await storage.versions.record({
					channelId,
					authorId: userId,
					revision: 1,
					source: "# Plan 1\n",
					sourceHash: "hash-1",
					now: at(30),
					idleMs: 10 * MINUTE,
				});
				// The next writer's clock reads earlier.
				let second = await storage.versions.record({
					channelId,
					revision: 2,
					source: "# Plan 2\n",
					sourceHash: "hash-2",
					now: at(5),
					idleMs: 10 * MINUTE,
				});
				expect((await storage.versions.list(channelId, 10)).map(version => version.revision))
					.toEqual([2, 1]);
				expect((await storage.versions.previous(channelId, second!.id))?.id).toBe(first!.id);
				expect(await storage.versions.previous(channelId, first!.id)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
