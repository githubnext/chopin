import { describe, expect, it } from "bun:test";

import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	ChannelMutationEpochs,
	freshOpenChannel,
	OPEN_CHANNEL_MAX_AGE_MS,
	takeOpenChannel,
	trackChannelMutations,
	withFreshOpenChannel,
} from "./open-channel";

import type { ChannelRecord } from "../storage/model";

function atSecond(sec: number): Date {
	return new Date(Date.parse("2026-01-03T00:01:00.000Z") + sec * 1_000);
}

function channel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
	let now = new Date("2026-01-03T00:00:00.000Z");
	return {
		id: "ch-1",
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Plan",
		slug: "plan",
		createdBy: "U_octocat",
		createdAt: now,
		updatedAt: now,
		revision: 1,
		unansweredDecisions: 0,
		...overrides,
	};
}

describe("socket open-channel freshness and one-shot consumption", () => {
	it("reuses a fresh admitted channel within the window and invalidates on any epoch bump, lifecycle flag, repo mismatch, or TTL expiry", () => {
		let epochs = new ChannelMutationEpochs();
		let now = 1_000;
		let deleting = false;
		let archiving = false;
		let recentlyDeleted = false;
		let check = {
			epochs,
			repositoryId: "R_score",
			deleting: () => deleting,
			archiving: () => archiving,
			recentlyDeleted: () => recentlyDeleted,
			now: () => now,
		};
		let rec = channel();
		let carried = { channel: rec, epoch: epochs.epoch(rec.id), at: now };

		// Fresh right after admission and up to OPEN_CHANNEL_MAX_AGE_MS.
		expect(freshOpenChannel(carried, rec.id, check)).toBe(rec);
		now += OPEN_CHANNEL_MAX_AGE_MS;
		expect(freshOpenChannel(carried, rec.id, check)).toBe(rec);

		// Past OPEN_CHANNEL_MAX_AGE_MS -> stale (forces fresh storage read).
		now += 1;
		expect(freshOpenChannel(carried, rec.id, check)).toBeUndefined();
		now = 1_500;

		// Clock moving backward -> fail closed.
		expect(freshOpenChannel(carried, rec.id, { ...check, now: () => 999 })).toBeUndefined();

		// Wrong room id or repository mismatch -> fail closed.
		expect(freshOpenChannel(carried, "other-room", check)).toBeUndefined();
		expect(freshOpenChannel(carried, rec.id, { ...check, repositoryId: "R_other" }))
			.toBeUndefined();

		// Any active delete/archive/recent-delete flag -> fail closed.
		deleting = true;
		expect(freshOpenChannel(carried, rec.id, check)).toBeUndefined();
		deleting = false;
		archiving = true;
		expect(freshOpenChannel(carried, rec.id, check)).toBeUndefined();
		archiving = false;
		recentlyDeleted = true;
		expect(freshOpenChannel(carried, rec.id, check)).toBeUndefined();
		recentlyDeleted = false;

		// Unrelated channel mutation does not invalidate this channel.
		epochs.mark("ch-other");
		expect(freshOpenChannel(carried, rec.id, check)).toBe(rec);

		// Any mutation on this channel bumps its epoch and invalidates the snapshot immediately.
		epochs.mark(rec.id);
		expect(freshOpenChannel(carried, rec.id, check)).toBeUndefined();

		// While a mutation is in flight (`begin` .. `end`), even a snapshot stamped with the current
		// epoch is rejected until the write finishes.
		epochs.begin(rec.id);
		let duringWrite = { channel: rec, epoch: epochs.epoch(rec.id), at: now };
		expect(epochs.busy(rec.id)).toBe(true);
		expect(freshOpenChannel(duringWrite, rec.id, check)).toBeUndefined();
		epochs.end(rec.id);
		expect(epochs.busy(rec.id)).toBe(false);
		expect(freshOpenChannel(duringWrite, rec.id, check)).toBeUndefined();
	});

	it("invalidates a child channel snapshot while its parent is deleting, busy, or recently deleted", async () => {
		let storage = new MemoryStorage();
		let epochs = new ChannelMutationEpochs();
		let held = Promise.withResolvers<void>();
		let entered = Promise.withResolvers<void>();
		let origDelete = storage.channels.delete.bind(storage.channels);
		storage.channels.delete = async input => {
			entered.resolve();
			await held.promise;
			return origDelete(input);
		};
		trackChannelMutations(storage, epochs);
		try {
			let { channelId: parentId, userId, repositoryId, lease } = await userAndChannel(storage);
			let child = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Archived child",
				createdBy: userId,
				parentChannelId: parentId,
				now: atSecond(1),
			});
			// Archive child so DocumentDeletion's unarchived child list would not include it.
			await storage.channels.archive({ id: child.id, now: atSecond(2), lease });
			let archivedChild = (await storage.channels.get(child.id))!;
			let deletingIds = new Set<string>();
			let recentDeletedIds = new Set<string>();
			let now = 5_000;
			let carried = {
				channel: archivedChild,
				epoch: epochs.epoch(child.id),
				parentEpoch: epochs.epoch(parentId),
				at: now,
			};
			let check = {
				epochs,
				repositoryId,
				deleting: (id: string) => deletingIds.has(id),
				archiving: () => false,
				recentlyDeleted: (id: string) => recentDeletedIds.has(id),
				now: () => now,
			};
			expect(freshOpenChannel(carried, child.id, check)).toBe(archivedChild);

			// Parent deleting flag alone invalidates child even before storage.channels.delete starts.
			deletingIds.add(parentId);
			expect(freshOpenChannel(carried, child.id, check)).toBeUndefined();
			deletingIds.delete(parentId);

			// Parent delete held in flight (without child in deletingIds): parent busy invalidates child.
			let deletingParent = storage.channels.delete({ id: parentId, lease });
			await entered.promise;
			expect(epochs.busy(parentId)).toBe(true);
			expect(freshOpenChannel(carried, child.id, check)).toBeUndefined();

			// After parent delete finishes and forgets both parent and cascaded child, snapshot stays invalid.
			held.resolve();
			await deletingParent;
			expect(epochs.busy(parentId)).toBe(false);
			expect(freshOpenChannel(carried, child.id, check)).toBeUndefined();
			recentDeletedIds.add(parentId);
			expect(freshOpenChannel(carried, child.id, check)).toBeUndefined();
		} finally {
			await storage.close();
		}
	});

	it("bounds tracked channel entries with a fail-closed eviction floor", () => {
		let epochs = new ChannelMutationEpochs(2);
		let now = 3_000;
		let check = {
			epochs,
			repositoryId: "R_score",
			deleting: () => false,
			archiving: () => false,
			recentlyDeleted: () => false,
			now: () => now,
		};
		let first = channel({ id: "ch-1" });
		epochs.mark("ch-1");
		let carried = { channel: first, epoch: epochs.epoch("ch-1"), at: now };
		expect(freshOpenChannel(carried, "ch-1", check)).toBe(first);

		// Mutating two more channels evicts ch-1 and raises the floor past ch-1's old epoch.
		epochs.mark("ch-2");
		epochs.mark("ch-3");
		expect(epochs.size).toBe(2);
		expect(freshOpenChannel(carried, "ch-1", check)).toBeUndefined();
		expect(epochs.epoch("ch-1")).toBeGreaterThan(carried.epoch);
	});

	it("consumes openChannel once on first plan:open and forces a fresh read on any subsequent open or post-archive open", () => {
		let epochs = new ChannelMutationEpochs();
		let now = 2_000;
		let check = {
			epochs,
			deleting: () => false,
			archiving: () => false,
			recentlyDeleted: () => false,
			now: () => now,
		};
		let rec = channel();

		// Unchanged socket: first take returns carried and clears the slot; second take returns undefined.
		let data: {
			room: string;
			repositoryId: string;
			openChannel?: { channel: ChannelRecord; epoch: number; at: number };
		} = {
			room: rec.id,
			repositoryId: rec.repositoryId,
			openChannel: { channel: rec, epoch: epochs.epoch(rec.id), at: now },
		};
		expect(takeOpenChannel(data, check)).toBe(rec);
		expect(data.openChannel).toBeUndefined();
		expect(takeOpenChannel(data, check)).toBeUndefined();

		// Archived concurrently between admit() and plan:open: returns undefined AND clears the slot
		// so a stale pre-archive channel row can never overwrite a newer access decision.
		let raced: typeof data = {
			room: rec.id,
			repositoryId: rec.repositoryId,
			openChannel: { channel: rec, epoch: epochs.epoch(rec.id), at: now },
		};
		epochs.mark(rec.id);
		expect(takeOpenChannel(raced, check)).toBeUndefined();
		expect(raced.openChannel).toBeUndefined();
	});

	it("bumps a channel's epoch on every ChannelStore mutator, commit, and replace, and forgets deleted ids", async () => {
		let storage = new MemoryStorage();
		let epochs = new ChannelMutationEpochs();
		trackChannelMutations(storage, epochs);
		try {
			let { channelId, userId, repositoryId, lease } = await userAndChannel(storage);
			let child = await storage.channels.create({
				id: crypto.randomUUID(),
				repositoryId,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Child",
				createdBy: userId,
				parentChannelId: channelId,
				now: new Date("2026-01-03T00:00:00.000Z"),
			});
			let assertBumps = async (id: string, action: () => Promise<unknown>) => {
				let before = epochs.epoch(id);
				await action();
				expect(epochs.epoch(id)).toBeGreaterThan(before);
			};

			await assertBumps(
				channelId,
				() => storage.channels.rename({ id: channelId, title: "Renamed", now: atSecond(1) }),
			);
			await assertBumps(
				channelId,
				() => storage.channels.setFullWidth({ id: channelId, fullWidth: true, now: atSecond(2) }),
			);
			await assertBumps(
				channelId,
				() => storage.channels.setNeeds({ id: channelId, needs: ["os:linux"] }),
			);
			await assertBumps(
				channelId,
				() => storage.channels.fixOs({ id: channelId, fallback: ["os:linux"] }),
			);
			await assertBumps(channelId, () => storage.channels.markPlannerReset(channelId, atSecond(3)));
			await assertBumps(channelId, () =>
				storage.channels.publishDescription({
					channelId,
					description: "Summary",
					planRevision: 0,
					sourceHash: "sha256:0",
					generatorVersion: 1,
					jobId: "j1",
					lease,
					now: atSecond(4),
				}));
			await assertBumps(
				channelId,
				() => storage.channels.archive({ id: channelId, now: atSecond(5), lease }),
			);
			await assertBumps(
				channelId,
				() => storage.channels.restore({ id: channelId, now: atSecond(6) }),
			);
			// Both plain commits (which advance revision and updatedAt) and title-changing commits bump
			// the epoch, as does collaboration.replace (which updates updatedAt and optionally title).
			await assertBumps(channelId, () =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: "op-plain",
					epoch: "e1",
					update: new Uint8Array([1]),
					events: [],
					now: atSecond(7),
				}));
			await assertBumps(channelId, () =>
				storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: 1,
					operationId: "op-retitle",
					epoch: "e1",
					update: new Uint8Array([2]),
					events: [],
					title: "Retitled via commit",
					now: atSecond(8),
				}));
			await assertBumps(channelId, () =>
				storage.collaboration.replace({
					channelId,
					lease,
					expectedRevision: 2,
					operationId: "op-replace",
					generation: "gen-replace",
					epoch: "e2",
					source: "# Replaced\n",
					sourceHash: "sha256:replaced",
					document: new Uint8Array([3]),
					sidecar: { version: 1, revision: 3 },
					title: "Replaced title",
					now: atSecond(9),
				}));
			// Delete bumps the epoch for both parent and cascaded child, and forgets both entries so
			// deleted ids never accumulate in memory.
			let childBeforeDelete = epochs.epoch(child.id);
			await assertBumps(channelId, () => storage.channels.delete({ id: channelId, lease }));
			expect(epochs.epoch(child.id)).toBeGreaterThan(childBeforeDelete);
			expect(epochs.size).toBe(0);
		} finally {
			await storage.close();
		}
	});

	it("re-runs with a fresh read in withFreshOpenChannel when an archive lands after validation or during the downstream wait", async () => {
		let storage = new MemoryStorage();
		let epochs = new ChannelMutationEpochs();
		trackChannelMutations(storage, epochs);
		try {
			let { channelId, repositoryId, lease } = await userAndChannel(storage);
			let active = (await storage.channels.get(channelId))!;
			let now = 4_000;
			let snapshot = { channel: active, epoch: epochs.epoch(channelId), at: now };
			let check = {
				epochs,
				repositoryId,
				deleting: () => false,
				archiving: () => false,
				recentlyDeleted: () => false,
				now: () => now,
			};

			// Case 1: unchanged — uses carried snapshot once with zero storage re-reads.
			let calls1: Array<ChannelRecord | undefined> = [];
			let fast = await withFreshOpenChannel(snapshot, channelId, check, async known => {
				calls1.push(known);
				return known?.archivedAt ? "archived" : "starting";
			});
			expect(fast).toBe("starting");
			expect(calls1).toEqual([active]);

			// Case 2: archive lands AFTER validation while the downstream call awaits pool state —
			// withFreshOpenChannel detects the epoch bump after await and re-runs with undefined.
			let calls2: Array<ChannelRecord | undefined> = [];
			let raced = await withFreshOpenChannel(snapshot, channelId, check, async known => {
				calls2.push(known);
				if (known) {
					// Simulate an archive landing while plannerStarting awaits readPoolRunners().
					await storage.channels.archive({ id: channelId, now: atSecond(10), lease });
					return "stale-starting";
				}
				let fresh = await storage.channels.get(channelId);
				return fresh?.archivedAt ? "archived-none" : "starting";
			});
			expect(raced).toBe("archived-none");
			expect(calls2).toEqual([active, undefined]);

			// Case 3: subsequent downstream step on the same snapshot immediately sees it is stale
			// and passes undefined on the first try.
			let calls3: Array<ChannelRecord | undefined> = [];
			let afterArchive = await withFreshOpenChannel(snapshot, channelId, check, async known => {
				calls3.push(known);
				let fresh = known ?? await storage.channels.get(channelId);
				return fresh?.archivedAt ? "archived-none" : "starting";
			});
			expect(afterArchive).toBe("archived-none");
			expect(calls3).toEqual([undefined]);
		} finally {
			await storage.close();
		}
	});
});
