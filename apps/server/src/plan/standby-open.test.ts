import { describe, expect, it, spyOn } from "bun:test";
import * as dialect from "@chopin/dialect";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as Service from "./service";
import * as room from "./room";
import { ChannelMissing } from "../storage/errors";
import { openPlan } from "../testing/plan";
import { running } from "./planner-jobs.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { ChatQueueRow, JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

function notes(count: number, queuedIndex?: number): Wire.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `m${index}`,
		author: { kind: "member", handle: "ana" },
		text: `Message ${index}`,
		ts: 1_700_000_000 + index,
		seq: index + 1,
		...(index === queuedIndex ? { queued: { rev: 1, position: 1 } } : {}),
	}));
}

async function editAndCommit(plan: Service.Plan, nextSource: string) {
	let target = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		room.project(plan.document),
		[],
	);
	try {
		let before = room.parsedBlocks(target);
		let afterDoc = await room.create(nextSource, true);
		let after = room.parsedBlocks(afterDoc);
		afterDoc.doc.destroy();
		let mutation = room.reconcile(target, [...before], [...after]);
		expect(mutation).toBeDefined();
		await Service.publishStaged(
			plan,
			plan.server,
			plan.id,
			{ ...plan, document: target },
			mutation,
		);
	} finally {
		target.doc.destroy();
	}
}

describe("standby pre-read and takeover catch-up", () => {
	it("pre-reads without writing storage, and opens an unchanged document with zero load/transcript/queue reads", async () => {
		let context = await openPlan("# Plan\n\nAlpha.\n", { transcript: notes(5) });
		await Service.close(context.plan);

		let commits = spyOn(context.storage.collaboration, "commit");
		let checkpoints = spyOn(context.storage.collaboration, "checkpoint");
		let replaces = spyOn(context.storage.collaboration, "replace");
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();
		expect(commits).toHaveBeenCalledTimes(0);
		expect(checkpoints).toHaveBeenCalledTimes(0);
		expect(replaces).toHaveBeenCalledTimes(0);
		commits.mockRestore();
		checkpoints.mockRestore();
		replaces.mockRestore();

		let loads = spyOn(context.storage.collaboration, "load");
		let transcripts = spyOn(context.storage.collaboration, "transcript");
		let queueLists = spyOn(context.storage.chatQueue, "list");
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(loads).toHaveBeenCalledTimes(0);
			expect(transcripts).toHaveBeenCalledTimes(0);
			expect(queueLists).toHaveBeenCalledTimes(0);
			expect(Service.source(reopened)).toContain("Alpha.");
			expect(reopened.chat.entries.map(entry => entry.id)).toEqual(notes(5).map(e => e.id));
		} finally {
			loads.mockRestore();
			transcripts.mockRestore();
			queueLists.mockRestore();
			await Service.close(reopened);
		}
	});

	it("catches up journal updates after a standby pre-read with zero lost edits and zero double application", async () => {
		let context = await openPlan("# Plan\n\nFirst paragraph.\n", { transcript: notes(2) });
		await Service.settle(context.plan);

		// Standby pre-reads while the old writer is still open and serving.
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Old writer commits another edit and a new Chat message WITHOUT checkpointing yet.
		await editAndCommit(context.plan, "# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n");
		context.plan.chat.entries.push({
			id: "m2",
			author: { kind: "member", handle: "ana" },
			text: "After pre-read",
			ts: 1_700_000_010,
			seq: 3,
		});
		await Service.persistExclusive(context.plan);
		await Service.drain(context.plan);
		// Simulate crash / handover without checkpointing so edits remain in channel_updates.
		await Service.abortOpening(context.plan);

		let loads = spyOn(context.storage.collaboration, "load");
		let transcripts = spyOn(context.storage.collaboration, "transcript");
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(loads).toHaveBeenCalledTimes(0);
			expect(transcripts).toHaveBeenCalledTimes(0);
			let text = Service.source(reopened);
			expect(text).toContain("First paragraph.");
			expect(text).toContain("Second paragraph.");
			// Verify no edit was applied twice.
			expect(text.split("First paragraph.").length - 1).toBe(1);
			expect(text.split("Second paragraph.").length - 1).toBe(1);
			expect(reopened.chat.entries.map(entry => entry.id)).toEqual(["m0", "m1", "m2"]);
		} finally {
			loads.mockRestore();
			transcripts.mockRestore();
			await Service.close(reopened);
		}
	});

	it("catches up edits folded into a cut checkpoint (including deletions) with zero lost edits and zero double application", async () => {
		let context = await openPlan("# Plan\n\nKeep me.\n\nRemove me.\n", { transcript: notes(2) });
		await Service.settle(context.plan);

		// Standby pre-reads before the old writer's final edits and cut checkpoint.
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Old writer deletes a paragraph, inserts a new one, adds a Chat message, and checkpoints on close.
		await editAndCommit(context.plan, "# Plan\n\nKeep me.\n\nAdded before cut.\n");
		context.plan.chat.entries.push({
			id: "m-cut",
			author: { kind: "member", handle: "ana" },
			text: "Before cut",
			ts: 1_700_000_099,
			seq: 3,
		});
		await Service.close(context.plan);

		let loads = spyOn(context.storage.collaboration, "load");
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(loads).toHaveBeenCalledTimes(0);
			let text = Service.source(reopened);
			expect(text).toContain("Keep me.");
			expect(text).toContain("Added before cut.");
			expect(text).not.toContain("Remove me.");
			expect(text.split("Added before cut.").length - 1).toBe(1);
			expect(reopened.chat.entries.map(entry => entry.id)).toEqual(["m0", "m1", "m-cut"]);
		} finally {
			loads.mockRestore();
			await Service.close(reopened);
		}
	});

	it("falls back cleanly to full reload when the epoch changed after standby pre-read", async () => {
		let context = await openPlan("# Plan\n\nOriginal.\n", { transcript: notes(2) });
		await Service.close(context.plan);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Replace storage with a new epoch.
		let loaded = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		let freshDoc = await room.create("# Plan\n\nReplaced epoch.\n", true);
		let freshSource = room.project(freshDoc);
		let freshBytes = Y.encodeStateAsUpdate(freshDoc.doc);
		let freshEpoch = freshDoc.epoch;
		freshDoc.doc.destroy();
		let sourceDigest = `sha256:${new Bun.CryptoHasher("sha256").update(freshSource).digest("hex")}`;
		await context.storage.collaboration.replace({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: loaded.channel.revision,
			operationId: crypto.randomUUID(),
			generation: crypto.randomUUID(),
			epoch: freshEpoch,
			source: freshSource,
			sourceHash: sourceDigest,
			document: freshBytes,
			sidecar: (loaded.sidecar ?? loaded.snapshot!.sidecar) as JsonValue,
			now: context.now,
		});

		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(reopened.document.epoch).toBe(freshEpoch);
			expect(Service.source(reopened)).toContain("Replaced epoch.");
		} finally {
			await Service.close(reopened);
		}
	});

	it("never serves a deleted document from a standby pre-read, and sees archival after pre-read", async () => {
		let context = await openPlan("# Plan\n\nSecret.\n", { transcript: notes(1) });
		await Service.close(context.plan);
		let preReadArchived = await Service.prepareStandby(
			context.channel.id,
			context.storage,
			context.now,
		);
		let preReadDeleted = await Service.prepareStandby(
			context.channel.id,
			context.storage,
			context.now,
		);
		expect(preReadArchived).toBeDefined();
		expect(preReadDeleted).toBeDefined();

		await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		let openedArchived = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preReadArchived,
		);
		try {
			expect(Service.openedChannel(openedArchived).archivedAt).toBeInstanceOf(Date);
		} finally {
			await Service.close(openedArchived);
		}

		await context.storage.channels.delete({ id: context.channel.id, lease: context.lease });
		await expect(
			Service.open(
				context.channel.id,
				context.backend,
				context.server,
				undefined,
				preReadDeleted,
			),
		).rejects.toBeInstanceOf(ChannelMissing);
	});

	it("reads waiting Chat queue rows written after standby pre-read even when revision is unchanged", async () => {
		let context = await openPlan("# Plan\n\nBody.\n", { transcript: notes(2) });
		await Service.close(context.plan);
		let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		let sidecar = structuredClone(stored.sidecar ?? stored.snapshot!.sidecar) as Record<
			string,
			JsonValue
		>;
		sidecar.transcript = notes(2, 1) as unknown as JsonValue;
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: stored.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: stored.snapshot!.epoch,
			sidecar,
			events: [],
			now: context.now,
		});

		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Queue row written without changing channels.revision or next_sequence!
		let queuedRow: ChatQueueRow = {
			channelId: context.channel.id,
			thread: "",
			entryId: "m1",
			userId: context.channel.createdBy,
			handle: "ana",
			createdAt: context.now,
		};
		await context.storage.chatQueue.put(context.lease, queuedRow);

		// Standby refresh passes includeChatQueue=false and does not read waiting Chat queue rows.
		let refreshFlags: Array<boolean | undefined> = [];
		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let catchUpSpy = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async (channelId, cursor, now, includeChatQueue) => {
				refreshFlags.push(includeChatQueue);
				let res = await origCatchUp(channelId, cursor, now, includeChatQueue);
				if (includeChatQueue === false && res.kind !== "missing") {
					expect(res.hasChatQueue).toBe(false);
				}
				return res;
			},
		);
		preRead = await Service.refreshStandby(preRead!, context.storage, context.now);
		expect(preRead).toBeDefined();
		expect(refreshFlags).toEqual([false]);
		catchUpSpy.mockRestore();

		// On takeover, ready(plan) fires immediately without waiting on a held chatQueue.list() read,
		// and once the queue read resolves, the queued message is restored.
		let holdQueue = Promise.withResolvers<void>();
		let queueStarted = Promise.withResolvers<void>();
		let origList = context.storage.chatQueue.list.bind(context.storage.chatQueue);
		let listSpy = spyOn(context.storage.chatQueue, "list").mockImplementation(async channelId => {
			queueStarted.resolve();
			await holdQueue.promise;
			return origList(channelId);
		});
		let readyCalled = Promise.withResolvers<void>();
		let opening = Service.open(
			context.channel.id,
			context.backend,
			context.server,
			() => readyCalled.resolve(),
			preRead,
		);
		try {
			await queueStarted.promise;
			await readyCalled.promise;
			// Early answer fired while chatQueue.list() is still held.
			holdQueue.resolve();
			let reopened = await opening;
			try {
				expect(reopened.chat.queue.map(item => item.entry)).toEqual(["m1"]);
			} finally {
				await Service.close(reopened);
			}
		} finally {
			listSpy.mockRestore();
		}
	});

	it("catches up via delta across two checkpoints and more edits, while cold load replays nothing before the snapshot", async () => {
		let context = await openPlan("# Retained\n\nAlpha.\n", { transcript: notes(2) });
		await Service.settle(context.plan);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Checkpoint 1 after an edit.
		await editAndCommit(context.plan, "# Retained\n\nAlpha.\n\nBeta.\n");
		await Service.settle(context.plan);

		// Checkpoint 2 after a second edit (including deletion) + Chat message.
		await editAndCommit(context.plan, "# Retained\n\nBeta.\n\nGamma.\n");
		context.plan.chat.entries.push({
			id: "m-post-ckpt",
			author: { kind: "member", handle: "ana" },
			text: "After two checkpoints",
			ts: 1_700_000_077,
			seq: 3,
		});
		await Service.persistExclusive(context.plan);
		await Service.settle(context.plan);

		// One more edit after the second checkpoint.
		await editAndCommit(context.plan, "# Retained\n\nBeta.\n\nGamma.\n\nDelta.\n");
		let expectedSource = Service.source(context.plan);
		let expectedRevision = context.plan.revision;
		let expectedSeq = context.plan.document.seq;
		await Service.close(context.plan);

		// Cold load must replay ONLY updates > throughSequence (never pre-snapshot retained rows).
		let coldLoaded = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(coldLoaded.snapshot).toBeDefined();
		expect(coldLoaded.updates.every(u => u.sequence > coldLoaded.snapshot!.throughSequence)).toBe(
			true,
		);
		expect(coldLoaded.updates).toEqual([]);

		// Standby takeover must take `delta` (not `checkpoint`) and match old writer edit for edit.
		let catchUpKinds: string[] = [];
		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let catchUpSpy = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async (channelId, cursor, now) => {
				let res = await origCatchUp(channelId, cursor, now);
				catchUpKinds.push(res.kind);
				return res;
			},
		);
		let loads = spyOn(context.storage.collaboration, "load");
		let transcripts = spyOn(context.storage.collaboration, "transcript");
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(catchUpKinds).toEqual(["delta"]);
			expect(loads).toHaveBeenCalledTimes(0);
			expect(transcripts).toHaveBeenCalledTimes(0);
			expect(Service.source(reopened)).toBe(expectedSource);
			expect(reopened.revision).toBe(expectedRevision);
			expect(reopened.document.seq).toBe(expectedSeq);
			expect(reopened.chat.entries.map(entry => entry.id)).toEqual(["m0", "m1", "m-post-ckpt"]);
		} finally {
			catchUpSpy.mockRestore();
			loads.mockRestore();
			transcripts.mockRestore();
			await Service.close(reopened);
		}
	});

	it("falls back to full restore if checkpoint source verification fails during catch-up", async () => {
		let context = await openPlan("# Plan\n\nStart.\n", { transcript: notes(1) });
		await Service.settle(context.plan);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		await editAndCommit(context.plan, "# Plan\n\nUpdated.\n");
		await Service.close(context.plan);

		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let collaboration = {
			...context.storage.collaboration,
			catchUp: async (
				channelId: string,
				cursor: Parameters<StorageAdapter["collaboration"]["catchUp"]>[1],
				now: Date,
			) => {
				let res = await origCatchUp(channelId, cursor, now);
				if (res.kind === "checkpoint") {
					// Corrupt the checkpoint sourceHash on catchUp only, simulating a verification mismatch.
					return { ...res, snapshot: { ...res.snapshot, sourceHash: "sha256:mismatch" } };
				}
				if (res.kind === "delta") {
					let loaded = (await context.storage.collaboration.load(channelId, now, true))!;
					return {
						kind: "checkpoint" as const,
						channel: res.channel,
						latestSequence: res.latestSequence,
						snapshot: { ...loaded.snapshot!, sourceHash: "sha256:mismatch" },
						updates: loaded.updates,
						sidecar: res.sidecar,
						...(res.transcriptRows ? { transcriptRows: true as const } : {}),
						...(res.threadsCurrent ? { threadsCurrent: true as const } : {}),
						...(res.transcriptDelta ? { transcriptDelta: res.transcriptDelta } : {}),
						agent: res.agent,
						hasChatQueue: res.hasChatQueue,
					};
				}
				return res;
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let reopened = await Service.open(
			context.channel.id,
			backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(Service.source(reopened)).toContain("Updated.");
		} finally {
			await Service.close(reopened);
		}
	});

	it("refreshes a standby pre-read across unchanged, journal delta, checkpoint, and archival eviction", async () => {
		let context = await openPlan("# Refresh\n\nOne.\n", { transcript: notes(1) });
		await Service.settle(context.plan);
		let entry = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(entry).toBeDefined();

		// Unchanged refresh keeps the same document and revision.
		entry = await Service.refreshStandby(entry!, context.storage, context.now);
		expect(entry).toBeDefined();
		expect(entry!.source).toContain("One.");

		// Journal delta refresh brings the new edit in without losing the first.
		await editAndCommit(context.plan, "# Refresh\n\nOne.\n\nTwo.\n");
		entry = await Service.refreshStandby(entry!, context.storage, context.now);
		expect(entry).toBeDefined();
		expect(entry!.source).toContain("One.");
		expect(entry!.source).toContain("Two.");

		// Checkpoint refresh (after Service.close) brings in the final edit cleanly.
		await editAndCommit(context.plan, "# Refresh\n\nOne.\n\nThree.\n");
		await Service.close(context.plan);
		entry = await Service.refreshStandby(entry!, context.storage, context.now);
		expect(entry).toBeDefined();
		expect(entry!.source).toContain("Three.");
		expect(entry!.source).not.toContain("Two.");

		// Archiving evicts and destroys the standby entry.
		await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		let afterArchive = await Service.refreshStandby(entry!, context.storage, context.now);
		expect(afterArchive).toBeUndefined();
	});

	it("detects interrupted Planner jobs written after standby pre-read and persists their failure on open", async () => {
		let context = await openPlan("# Jobs\n\nBody.\n", { transcript: notes(1) });
		await Service.close(context.plan);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();
		expect(preRead!.interruptedJobs).toBe(false);

		// A running Planner job is persisted after standby pre-read.
		let loaded = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		let sidecar = structuredClone(loaded.sidecar ?? loaded.snapshot!.sidecar) as Record<
			string,
			JsonValue
		>;
		sidecar.conversationPlanJobs = [running as unknown as JsonValue];
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: loaded.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: loaded.snapshot!.epoch,
			sidecar,
			events: [],
			now: context.now,
		});

		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(reopened.conversationPlanJobs[0]).toMatchObject({
				id: running.id,
				status: "failed",
				reason: "interrupted",
			});
			let after = (await context.storage.collaboration.load(context.channel.id, context.now))!;
			let afterSidecar = (after.sidecar ?? after.snapshot!.sidecar) as {
				conversationPlanJobs: Array<{ status: string }>;
			};
			expect(afterSidecar.conversationPlanJobs[0]?.status).toBe("failed");
		} finally {
			await Service.close(reopened);
		}
	});

	it("catches up Chat-only entry appends and edits after standby pre-read without a Yjs edit", async () => {
		let context = await openPlan("# ChatOnly\n\nBody.\n", { transcript: notes(2) });
		await Service.settle(context.plan);

		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Old writer updates an existing Chat entry (e.g., streamed reply / queued mark) and appends
		// a new entry without touching the Yjs document at all.
		context.plan.chat.entries[1] = {
			...context.plan.chat.entries[1]!,
			text: "Message 1 updated",
		};
		context.plan.chat.entries.push({
			id: "m2-only",
			author: { kind: "member", handle: "ana" },
			text: "Chat-only append after pre-read",
			ts: 1_700_000_050,
			seq: 3,
		});
		await Service.persistExclusive(context.plan);
		await Service.drain(context.plan);
		await Service.abortOpening(context.plan);

		let catchUpKinds: string[] = [];
		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let catchUpSpy = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async (channelId, cursor, now) => {
				let res = await origCatchUp(channelId, cursor, now);
				catchUpKinds.push(res.kind);
				return res;
			},
		);
		let loads = spyOn(context.storage.collaboration, "load");
		let transcripts = spyOn(context.storage.collaboration, "transcript");
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(catchUpKinds).toEqual(["delta"]);
			expect(loads).toHaveBeenCalledTimes(0);
			expect(transcripts).toHaveBeenCalledTimes(0);
			expect(reopened.chat.entries.map(entry => [entry.id, entry.text])).toEqual([
				["m0", "Message 0"],
				["m1", "Message 1 updated"],
				["m2-only", "Chat-only append after pre-read"],
			]);
		} finally {
			catchUpSpy.mockRestore();
			loads.mockRestore();
			transcripts.mockRestore();
			await Service.close(reopened);
		}
	});

	it("merges multi-item journal updates in catchUpProjected into one Yjs apply and matches one-by-one replay", async () => {
		let source = await room.create("# Plan\n\nAlpha.\n", true);
		let cloneOneByOne: room.Document | undefined;
		let cloneMerged: room.Document | undefined;
		let cloneWithCheckpoint: room.Document | undefined;
		let cloneBadEpoch: room.Document | undefined;
		try {
			let baseState = Y.encodeStateAsUpdate(source.doc);
			let baseSource = room.project(source);
			let epoch = source.epoch;

			// Record 25 sequential updates where later updates edit and delete text added by earlier ones.
			let journal: room.RestoredUpdate[] = [];
			let steps: string[] = [];
			for (let i = 1; i <= 10; i++) {
				steps.push(`# Plan\n\nAlpha.\n\nDraft ${i}.\n`);
			}
			// Dependent mutations on content inserted by earlier journal updates:
			steps.push("# Plan\n\nAlpha.\n\nDraft 10 revised.\n\n## Details\n\nItem one.\n");
			for (let i = 2; i <= 10; i++) {
				steps.push(
					`# Plan\n\nAlpha.\n\nDraft 10 revised (${i}).\n\n## Details\n\nItem one.\n\nItem ${i}.\n`,
				);
			}
			// Delete an earlier inserted section and retitle:
			steps.push("# Renamed Plan\n\nAlpha.\n\n## Details\n\nItem one updated.\n\nItem 10.\n");
			steps.push("# Renamed Plan\n\nAlpha.\n\n## Details\n\nItem one final.\n\nItem 10.\n");
			steps.push("# Renamed Plan\n\nAlpha.\n\n## Details\n\nItem one final.\n\nItem 10 final.\n");
			steps.push(
				"# Renamed Plan\n\nAlpha.\n\n## Details\n\nItem one final.\n\nItem 10 final.\n\nDone.\n",
			);
			steps.push(
				"# Renamed Plan\n\nAlpha updated.\n\n## Details\n\nItem one final.\n\nItem 10 final.\n\nDone.\n",
			);
			steps.push(
				"# Renamed Plan\n\nAlpha final.\n\n## Details\n\nItem one final.\n\nItem 10 final.\n\nDone.\n",
			);
			expect(steps.length).toBe(26);

			let checkpointMidState: Uint8Array | undefined;
			let checkpointMidSource: string | undefined;
			for (let index = 0; index < steps.length; index++) {
				let vector = Y.encodeStateVector(source.doc);
				let before = room.parsedBlocks(source);
				let nextDoc = await room.create(steps[index]!, true);
				let after = room.parsedBlocks(nextDoc);
				nextDoc.doc.destroy();
				let mutation = room.reconcile(source, [...before], [...after]);
				expect(mutation).toBeDefined();
				await room.settle();
				let update = Y.encodeStateAsUpdate(source.doc, vector);
				journal.push({ epoch, update });
				if (index === 9) {
					checkpointMidState = Y.encodeStateAsUpdate(source.doc);
					checkpointMidSource = room.project(source);
				}
			}

			// Reference: apply all 25 updates one by one with settle() after each.
			cloneOneByOne = await room.restore(epoch, baseState, baseSource, []);
			for (let item of journal) {
				Y.applyUpdate(cloneOneByOne.doc, item.update);
				await room.settle();
			}
			let expectedSource = room.project(cloneOneByOne);
			let expectedState = Y.encodeStateAsUpdate(cloneOneByOne.doc);
			let expectedVector = Y.encodeStateVector(cloneOneByOne.doc);

			// Merged catchUpProjected on all 25 journal items: must call Y.applyUpdate once and match state.
			cloneMerged = await room.restore(epoch, baseState, baseSource, []);
			let lexicalUpdates = 0;
			let unregister = cloneMerged.editor.registerUpdateListener(() => {
				lexicalUpdates++;
			});
			let applyCalls = 0;
			let origApply = Y.applyUpdate;
			let applySpy = spyOn(Y, "applyUpdate").mockImplementation((...args) => {
				applyCalls++;
				return origApply(...args);
			});
			try {
				let caught = await room.catchUpProjected(cloneMerged, { journal });
				expect(caught.source).toBe(expectedSource);
				expect(room.project(cloneMerged)).toBe(expectedSource);
				expect(Y.encodeStateVector(cloneMerged.doc)).toEqual(expectedVector);
				expect(Y.encodeStateAsUpdate(cloneMerged.doc)).toEqual(expectedState);
				expect(applyCalls).toBe(1);
				expect(lexicalUpdates).toBeLessThanOrEqual(2);
			} finally {
				applySpy.mockRestore();
				unregister();
			}

			// Checkpoint + trailing 15-item journal: 1 checkpoint delta apply + 1 merged journal apply.
			cloneWithCheckpoint = await room.restore(epoch, baseState, baseSource, []);
			let cpApplyCalls = 0;
			let cpSpy = spyOn(Y, "applyUpdate").mockImplementation((...args) => {
				cpApplyCalls++;
				return origApply(...args);
			});
			try {
				let caught = await room.catchUpProjected(cloneWithCheckpoint, {
					checkpoint: checkpointMidState!,
					checkpointSource: checkpointMidSource!,
					journal: journal.slice(10),
				});
				expect(caught.source).toBe(expectedSource);
				expect(Y.encodeStateVector(cloneWithCheckpoint.doc)).toEqual(expectedVector);
				expect(cpApplyCalls).toBe(2);
			} finally {
				cpSpy.mockRestore();
			}

			// Epoch mismatch still rejects without mutating the target document.
			cloneBadEpoch = await room.restore(epoch, baseState, baseSource, []);
			await expect(
				room.catchUpProjected(cloneBadEpoch, {
					journal: [journal[0]!, { epoch: "wrong-epoch", update: journal[1]!.update }],
				}),
			).rejects.toThrow("stored plan journal changes epoch without a checkpoint");
			expect(room.project(cloneBadEpoch)).toBe(baseSource);
		} finally {
			source.doc.destroy();
			cloneOneByOne?.doc.destroy();
			cloneMerged?.doc.destroy();
			cloneWithCheckpoint?.doc.destroy();
			cloneBadEpoch?.doc.destroy();
		}
	});

	it("retries prepareStandby once when transcriptEntries misses a concurrent revision bump, without retrying archived skips", async () => {
		let context = await openPlan("# Plan\n\nTyped.\n", { transcript: notes(2) });
		await editAndCommit(context.plan, "# Plan\n\nTyped more.\n");
		await Service.settle(context.plan);
		await Service.close(context.plan);

		let origEntries = context.storage.collaboration.transcriptEntries!.bind(
			context.storage.collaboration,
		);
		let loadCalls = 0;
		let entryCalls = 0;
		let origLoad = context.storage.collaboration.load.bind(context.storage.collaboration);
		let loadSpy = spyOn(context.storage.collaboration, "load").mockImplementation(
			async (...args) => {
				loadCalls++;
				return origLoad(...args);
			},
		);
		let entriesSpy = spyOn(context.storage.collaboration, "transcriptEntries").mockImplementation(
			async (id, revision) => {
				entryCalls++;
				// First call simulates the active writer bumping channels.revision mid-read.
				if (entryCalls === 1) return undefined;
				return origEntries(id, revision);
			},
		);
		let preRead: Service.StandbyPreRead | undefined;
		try {
			preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
			expect(preRead).toBeDefined();
			expect(loadCalls).toBe(2);
			expect(entryCalls).toBe(2);

			// Archived documents still return undefined immediately on the first read (no retry).
			await context.storage.channels.archive({
				id: context.channel.id,
				now: context.now,
				lease: context.lease,
			});
			loadCalls = 0;
			expect(
				await Service.prepareStandby(context.channel.id, context.storage, context.now),
			).toBeUndefined();
			expect(loadCalls).toBe(1);
		} finally {
			if (preRead) Service.destroyStandby(preRead);
			loadSpy.mockRestore();
			entriesSpy.mockRestore();
		}
	});

	it("caps stale transcript retries at two total reads across both prepareStandby and refreshStandby full rebuilds", async () => {
		let context = await openPlan("# Plan\n\nContinuously edited.\n", { transcript: notes(2) });
		await editAndCommit(context.plan, "# Plan\n\nContinuously edited 2.\n");
		await Service.settle(context.plan);
		await Service.close(context.plan);

		let origLoad = context.storage.collaboration.load.bind(context.storage.collaboration);
		let origEntries = context.storage.collaboration.transcriptEntries!.bind(
			context.storage.collaboration,
		);
		let origCatchUp = context.storage.collaboration.catchUp!.bind(context.storage.collaboration);

		// 1. Two consecutive revision misses in prepareStandby stop after 2 loads / 2 transcript reads.
		let prepLoads = 0;
		let prepEntries = 0;
		let loadSpy = spyOn(context.storage.collaboration, "load").mockImplementation(
			async (...args) => {
				prepLoads++;
				return origLoad(...args);
			},
		);
		let entriesSpy = spyOn(context.storage.collaboration, "transcriptEntries").mockImplementation(
			async () => {
				prepEntries++;
				return undefined;
			},
		);
		try {
			expect(
				await Service.prepareStandby(context.channel.id, context.storage, context.now),
			).toBeUndefined();
			expect(prepLoads).toBe(2);
			expect(prepEntries).toBe(2);
		} finally {
			loadSpy.mockRestore();
			entriesSpy.mockRestore();
		}

		// 2. refreshStandby taking the `caught.kind === "full"` path shares the same 2-read budget
		// (1 on caught.loaded + at most 1 retry load, never 3).
		let entry = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(entry).toBeDefined();
		let fullLoaded = (await origLoad(context.channel.id, context.now, true))!;
		let refreshLoads = 0;
		let refreshEntries = 0;
		let catchUpSpy = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async () => ({ kind: "full", loaded: fullLoaded, hasChatQueue: false }),
		);
		let loadSpy2 = spyOn(context.storage.collaboration, "load").mockImplementation(
			async (...args) => {
				refreshLoads++;
				return origLoad(...args);
			},
		);
		let entriesSpy2 = spyOn(context.storage.collaboration, "transcriptEntries").mockImplementation(
			async () => {
				refreshEntries++;
				return undefined;
			},
		);
		try {
			expect(await Service.refreshStandby(entry!, context.storage, context.now)).toBeUndefined();
			expect(refreshLoads).toBe(1);
			expect(refreshEntries).toBe(2);
		} finally {
			catchUpSpy.mockRestore();
			loadSpy2.mockRestore();
			entriesSpy2.mockRestore();
		}

		// 3. When the single retry inside refreshStandby succeeds, the refreshed entry is returned.
		let entry2 = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(entry2).toBeDefined();
		let fullLoaded2 = (await origLoad(context.channel.id, context.now, true))!;
		let retryCalls = 0;
		let catchUpSpy3 = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async () => ({ kind: "full", loaded: fullLoaded2, hasChatQueue: false }),
		);
		let entriesSpy3 = spyOn(context.storage.collaboration, "transcriptEntries").mockImplementation(
			async (id, rev) => {
				retryCalls++;
				if (retryCalls === 1) return undefined;
				return origEntries(id, rev);
			},
		);
		let refreshed: Service.StandbyPreRead | undefined;
		try {
			refreshed = await Service.refreshStandby(entry2!, context.storage, context.now);
			expect(refreshed).toBeDefined();
			expect(retryCalls).toBe(2);
		} finally {
			if (refreshed) Service.destroyStandby(refreshed);
			catchUpSpy3.mockRestore();
			entriesSpy3.mockRestore();
		}

		// 4. Delta/checkpoint catch-up where inline transcript switched to stored rows (no entry
		// transcriptMap -> applyCatchUpToStandby calls transcriptEntries directly) shares the same
		// 2-read budget on persistent revision misses (1 in apply + 1 fallback load, never 3 reads / 2 loads),
		// while a non-transcript verification fallback still keeps its full rebuild budget.
		let inlineEntry = await Service.prepareStandby(
			context.channel.id,
			context.storage,
			context.now,
		);
		expect(inlineEntry).toBeDefined();
		// Simulate an entry pre-read before transcript rows existed (inline transcript).
		delete inlineEntry!.transcriptMap;
		delete inlineEntry!.cursor.transcriptDigests;
		let deltaLoads = 0;
		let deltaEntries = 0;
		let deltaCatchUp = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async () => ({
				kind: "delta",
				channel: fullLoaded.channel,
				sidecar: fullLoaded.sidecar ?? null,
				throughSequence: fullLoaded.snapshot?.throughSequence ?? 0,
				latestSequence: fullLoaded.latestSequence,
				updates: [],
				transcriptRows: true,
				hasChatQueue: false,
				agent: fullLoaded.agent,
			}),
		);
		let deltaLoadSpy = spyOn(context.storage.collaboration, "load").mockImplementation(
			async (...args) => {
				deltaLoads++;
				return origLoad(...args);
			},
		);
		let deltaEntriesSpy = spyOn(context.storage.collaboration, "transcriptEntries")
			.mockImplementation(async () => {
				deltaEntries++;
				return undefined;
			});
		try {
			expect(
				await Service.refreshStandby(inlineEntry!, context.storage, context.now),
			).toBeUndefined();
			expect(deltaLoads).toBe(1);
			expect(deltaEntries).toBe(2);
		} finally {
			deltaCatchUp.mockRestore();
			deltaLoadSpy.mockRestore();
			deltaEntriesSpy.mockRestore();
		}

		// Non-transcript verification fallback (bad checkpoint sourceHash) still allows 1 stale retry
		// during its full rebuild (2 loads total).
		let hashEntry = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(hashEntry).toBeDefined();
		let verifyLoads = 0;
		let verifyEntries = 0;
		let badHashCatchUp = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async () => ({
				kind: "checkpoint",
				channel: fullLoaded.channel,
				snapshot: { ...fullLoaded.snapshot!, sourceHash: "bad-hash" },
				sidecar: fullLoaded.sidecar ?? null,
				latestSequence: fullLoaded.latestSequence,
				updates: [],
				transcriptRows: true,
				hasChatQueue: false,
				agent: fullLoaded.agent,
			}),
		);
		let verifyLoadSpy = spyOn(context.storage.collaboration, "load").mockImplementation(
			async (...args) => {
				verifyLoads++;
				return origLoad(...args);
			},
		);
		let verifyEntriesSpy = spyOn(context.storage.collaboration, "transcriptEntries")
			.mockImplementation(async (id, rev) => {
				verifyEntries++;
				if (verifyEntries === 1) return undefined;
				return origEntries(id, rev);
			});
		let recovered: Service.StandbyPreRead | undefined;
		try {
			recovered = await Service.refreshStandby(hashEntry!, context.storage, context.now);
			expect(recovered).toBeDefined();
			expect(verifyLoads).toBe(2);
			expect(verifyEntries).toBe(2);
		} finally {
			if (recovered) Service.destroyStandby(recovered);
			badHashCatchUp.mockRestore();
			verifyLoadSpy.mockRestore();
			verifyEntriesSpy.mockRestore();
			void origCatchUp;
		}
	});

	it("warms block offsets and digests during prepareStandby and refreshStandby so takeover catch-up and first edits stay on the incremental blockwise path", async () => {
		let initial =
			"# Plan\n\nFirst paragraph words\n\nSecond paragraph words\n\nThird paragraph words\n";
		let context = await openPlan(initial);

		let makeInlineEdit = async (
			doc: room.Document,
			paragraphIndex: number,
			prefix: string,
		): Promise<Uint8Array> => {
			let peer = await room.restore(
				doc.epoch,
				Y.encodeStateAsUpdate(doc.doc),
				room.project(doc),
				[],
			);
			try {
				let before = Y.encodeStateVector(peer.doc);
				peer.editor.update(() => {
					let block = $getRoot().getChildren()[paragraphIndex];
					if (!$isParagraphNode(block)) throw new Error("expected paragraph block");
					let text = block.getFirstChild();
					if (!$isTextNode(text)) throw new Error("expected text node");
					text.setTextContent(`${prefix} ${text.getTextContent()}`);
				}, { discrete: true });
				await room.settle();
				return Y.encodeStateAsUpdate(peer.doc, before);
			} finally {
				peer.doc.destroy();
			}
		};

		// 1. prepareStandby warms parsed block offsets & digests before takeover.
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Pre-build the post-takeover delta from a peer before spying so the spy observes only open + apply.
		let deltaBeforeCut = await makeInlineEdit(context.plan.document, 2, "beforecut");
		let epoch = context.plan.document.epoch;
		await Service.close(context.plan);
		let beforeEdit = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			expectedRevision: beforeEdit.channel.revision,
			operationId: "op-inline-before-cut",
			epoch,
			update: deltaBeforeCut,
			sidecar: beforeEdit.snapshot!.sidecar!,
			events: [],
			now: context.now,
			lease: context.backend.lease(),
		});

		let openParse = spyOn(dialect, "parse");
		let openSerialize = spyOn(dialect, "serialize");
		let reopened: Service.Plan | undefined;
		try {
			reopened = await Service.open(
				context.channel.id,
				context.backend,
				context.server,
				undefined,
				preRead,
			);
			expect(room.project(reopened.document)).toContain("beforecut Second paragraph words");
			expect(room.digests(reopened.document)).toHaveLength(4);
			expect(openParse).toHaveBeenCalledTimes(0);
			expect(openSerialize).toHaveBeenCalledTimes(0);
		} finally {
			openParse.mockRestore();
			openSerialize.mockRestore();
		}

		// First post-takeover plain-paragraph edit also stays on the incremental `blockwise` path
		// with zero full-document parse or serialize.
		try {
			let postTakeoverDelta = await makeInlineEdit(reopened!.document, 2, "aftertakeover");
			let applyParse = spyOn(dialect, "parse");
			let applySerialize = spyOn(dialect, "serialize");
			try {
				let appliedAfter = await room.apply(reopened!.document, [postTakeoverDelta]);
				expect(appliedAfter.ok).toBe(true);
				if (appliedAfter.ok) {
					expect(appliedAfter.changed).toEqual([2]);
				}
				expect(room.project(reopened!.document)).toContain(
					"aftertakeover beforecut Second paragraph words",
				);
				expect(applyParse).toHaveBeenCalledTimes(0);
				expect(applySerialize).toHaveBeenCalledTimes(0);
			} finally {
				applyParse.mockRestore();
				applySerialize.mockRestore();
			}

			// 2. refreshStandby after a structural edit (adding a new paragraph, forcing whole
			// conversion during standby refresh) also re-warms block offsets & digests before takeover.
			let structuralEntry = await Service.prepareStandby(
				context.channel.id,
				context.storage,
				context.now,
			);
			expect(structuralEntry).toBeDefined();
			await editAndCommit(
				reopened!,
				`${room.project(reopened!.document)}\nFourth paragraph words\n`,
			);
			let refreshed = await Service.refreshStandby(
				structuralEntry!,
				context.storage,
				context.now,
			);
			expect(refreshed).toBeDefined();
			let deltaAfterRefresh = await makeInlineEdit(refreshed!.document, 3, "refreshed");
			let refreshParse = spyOn(dialect, "parse");
			let refreshSerialize = spyOn(dialect, "serialize");
			try {
				let appliedRefreshed = await room.apply(refreshed!.document, [deltaAfterRefresh]);
				expect(appliedRefreshed.ok).toBe(true);
				if (appliedRefreshed.ok) {
					expect(appliedRefreshed.changed).toEqual([3]);
				}
				expect(room.digests(refreshed!.document)).toHaveLength(5);
				expect(refreshParse).toHaveBeenCalledTimes(0);
				expect(refreshSerialize).toHaveBeenCalledTimes(0);
			} finally {
				refreshParse.mockRestore();
				refreshSerialize.mockRestore();
				Service.destroyStandby(refreshed!);
			}
		} finally {
			if (reopened) await Service.close(reopened);
		}
	});
});
