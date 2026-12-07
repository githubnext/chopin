import { describe, expect, it } from "bun:test";

import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	ChannelMutationEpochs,
	freshOpenChannel,
	OPEN_CHANNEL_MAX_AGE_MS,
	takeOpenChannel,
	trackChannelMutations,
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

	it("bumps a channel's epoch on every ChannelStore mutator and on title-changing commits", async () => {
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
			// Regular edit without title does not invalidate channel metadata; title-changing commit does.
			let beforePlainCommit = epochs.epoch(channelId);
			await storage.collaboration.commit({
				channelId,
				lease,
				expectedRevision: 0,
				operationId: "op-plain",
				epoch: "e1",
				update: new Uint8Array([1]),
				events: [],
				now: atSecond(7),
			});
			expect(epochs.epoch(channelId)).toBe(beforePlainCommit);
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
			// Delete bumps both the parent and its cascaded child.
			let childBeforeDelete = epochs.epoch(child.id);
			await assertBumps(channelId, () => storage.channels.delete({ id: channelId, lease }));
			expect(epochs.epoch(child.id)).toBeGreaterThan(childBeforeDelete);
		} finally {
			await storage.close();
		}
	});
});
