import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { BuildHold } from "./model";

function press(
	channelId: string,
	holdId: string,
	extra: Partial<Omit<BuildHold, "seq">> = {},
): Omit<BuildHold, "seq"> {
	return {
		channelId,
		id: holdId,
		userId: "U_ana",
		handle: "ana",
		repository: { id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" },
		planRevision: 4,
		createdAt: new Date("2026-01-02T03:04:05.000Z"),
		expiresAt: new Date("2026-01-02T04:04:05.000Z"),
		...extra,
	};
}

/** 03:`minutes` on the day the presses are made. */
function at(minutes: number): Date {
	return new Date(Date.UTC(2026, 0, 2, 3, minutes));
}

/**
 * A Build plan press kept until its document's Planner runs: one per document, which a second press
 * joins while it is live and replaces once it has ended, and which a starting process finds.
 */
export function buildHoldContract(name: string, factory: StorageFactory) {
	describe(`${name} held Build presses`, () => {
		test("keeps one live press per document, which a second press joins", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				expect(await storage.buildHolds.get(channelId)).toBeUndefined();
				let first = {
					...press(channelId, "first", {
						afterBuild: "build-1",
						options: { requireSettledDecisions: true, operationKey: "key-1", retry: false },
					}),
					seq: 1,
				};
				expect(await storage.buildHolds.hold(lease, first)).toEqual(first);
				// Another press while it waits gets the one already kept, unchanged.
				let second = press(channelId, "second", { userId: "U_lee", handle: "lee" });
				expect(await storage.buildHolds.hold(lease, second)).toEqual(first);
				expect(await storage.buildHolds.get(channelId)).toEqual(first);
			} finally {
				await storage.close();
			}
		});

		test("ends only the live press it names, keeping why one ended", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				await storage.buildHolds.hold(lease, press(channelId, "first"));
				let drafted = new Date("2026-01-02T03:10:00.000Z");
				expect(await storage.buildHolds.drafting(lease, channelId, "other", drafted)).toBe(false);
				expect(await storage.buildHolds.drafting(lease, channelId, "first", drafted)).toBe(true);
				let ended = new Date("2026-01-02T03:20:00.000Z");
				expect(await storage.buildHolds.end(lease, channelId, "other", ended, "Cancelled")).toBe(
					false,
				);
				expect(await storage.buildHolds.end(lease, channelId, "first", ended, "Cancelled")).toBe(
					true,
				);
				expect(await storage.buildHolds.get(channelId)).toEqual({
					...press(channelId, "first", { draftedAt: drafted, endedAt: ended, ended: "Cancelled" }),
					seq: 1,
				});
				expect(await storage.buildHolds.drafting(lease, channelId, "first", drafted)).toBe(false);
				// An ended press ends once.
				expect(await storage.buildHolds.end(lease, channelId, "first", ended)).toBe(false);
				// The next press replaces it, whole, one later.
				expect(await storage.buildHolds.hold(lease, press(channelId, "second"))).toEqual({
					...press(channelId, "second"),
					seq: 2,
				});
				// Its build queued, it ends built, until the next press.
				expect(await storage.buildHolds.end(lease, channelId, "second", ended)).toBe(true);
				expect(await storage.buildHolds.get(channelId)).toEqual({
					...press(channelId, "second", { endedAt: ended }),
					seq: 2,
				});
				expect(await storage.buildHolds.end(lease, channelId, "second", ended)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("refuses a writer whose lease was taken over", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				await storage.buildHolds.hold(lease, press(channelId, "first"));
				let stale = { ...lease, fencing: lease.fencing - 1 };
				let at = new Date("2026-01-02T03:10:00.000Z");
				for (
					let write of [
						() => storage.buildHolds.hold(stale, press(channelId, "second")),
						() => storage.buildHolds.end(stale, channelId, "first", at, "Cancelled"),
					]
				) {
					await expect(write()).rejects.toMatchObject({ failure: "conflict" });
				}
				expect(await storage.buildHolds.get(channelId)).toEqual({
					...press(channelId, "first"),
					seq: 1,
				});
			} finally {
				await storage.close();
			}
		});

		test("names the live presses of unarchived top-level documents, oldest first", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let document = async (title: string, parentChannelId?: string) =>
					(await storage.channels.create({
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						createdBy: userId,
						now,
						id: crypto.randomUUID(),
						title: `${title} ${id("c")}`,
						...(parentChannelId ? { parentChannelId } : {}),
					})).id;
				let later = await document("Later");
				let archived = await document("Archived");
				let ended = await document("Ended");
				let child = await document("Child", channelId);
				await storage.buildHolds.hold(lease, press(later, "later", { createdAt: at(30) }));
				await storage.buildHolds.hold(lease, press(channelId, "first", { createdAt: at(10) }));
				await storage.buildHolds.hold(lease, press(archived, "archived"));
				await storage.buildHolds.hold(lease, press(ended, "ended"));
				await storage.buildHolds.end(lease, ended, "ended", at(20), "Cancelled");
				let built = await document("Built");
				await storage.buildHolds.hold(lease, press(built, "built"));
				await storage.buildHolds.end(lease, built, "built", at(20));
				await storage.buildHolds.hold(lease, press(child, "child"));
				await storage.channels.archive({ id: archived, now, lease: await testLease(storage) });
				// Other tests' documents share the database: only these are read.
				let mine = new Set([channelId, later, archived, ended, child, built]);
				expect(
					(await storage.buildHolds.live()).filter(hold => mine.has(hold.channelId)),
				).toEqual([
					{ ...press(channelId, "first", { createdAt: at(10) }), seq: 1 },
					{ ...press(later, "later", { createdAt: at(30) }), seq: 1 },
				]);
			} finally {
				await storage.close();
			}
		});

		test("keeps no press for a document that doesn't exist, and forgets a deleted document's press", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let missing = crypto.randomUUID();
				await expect(storage.buildHolds.hold(lease, press(missing, "missing"))).rejects.toThrow();
				expect(await storage.buildHolds.get(missing)).toBeUndefined();
				expect(await storage.buildHolds.drafting(lease, missing, "missing", at(5))).toBe(false);
				await storage.buildHolds.hold(lease, press(channelId, "first"));
				expect(await storage.channels.delete({ id: channelId, lease })).toHaveLength(1);
				expect(await storage.buildHolds.get(channelId)).toBeUndefined();
				expect(
					(await storage.buildHolds.live()).filter(hold => hold.channelId === channelId),
				).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		test("gives each read its own copy, so changing one changes nothing kept", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let kept = await storage.buildHolds.hold(lease, press(channelId, "first"));
				kept.planRevision = 9;
				let read = (await storage.buildHolds.get(channelId))!;
				expect(read.planRevision).toBe(4);
				read.repository.name = "changed";
				expect((await storage.buildHolds.get(channelId))!.repository.name).toBe("score");
			} finally {
				await storage.close();
			}
		});

		test("names presses made at the same moment in order of their documents", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let other = (await storage.channels.create({
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					createdBy: userId,
					now: new Date("2026-01-03T03:04:05.000Z"),
					id: crypto.randomUUID(),
					title: `Other ${id("c")}`,
				})).id;
				let mine = [channelId, other];
				// Kept last-named first, so only their order puts them right.
				for (let document of [...mine].sort().reverse()) {
					await storage.buildHolds.hold(lease, press(document, document, { createdAt: at(15) }));
				}
				expect(
					(await storage.buildHolds.live())
						.filter(hold => mine.includes(hold.channelId))
						.map(hold => hold.channelId),
				).toEqual([...mine].sort());
			} finally {
				await storage.close();
			}
		});
	});
}
