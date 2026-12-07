import { describe, expect, it, spyOn } from "bun:test";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as room from "./room";
import * as Service from "./service";
import { openPlan, seedOpenThread } from "../testing/plan";
import { running } from "./planner-jobs.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { CommitChannel, JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { Socket } from "../wire";

function notes(count: number): Wire.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `m${index}`,
		author: { kind: "member", handle: "ana" },
		text: `Message ${index}`,
		ts: 1_700_000_000 + index,
		seq: index + 1,
	}));
}

async function typeEdit(plan: Service.Plan, paragraphIndex: number, word: string, atStart = true) {
	let peer = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let updates: Uint8Array[] = [];
	let take = (update: Uint8Array) => updates.push(update);
	peer.doc.on("update", take);
	try {
		peer.editor.update(() => {
			let para = $getRoot().getChildren().filter($isParagraphNode)[paragraphIndex]!;
			let text = para.getFirstChild();
			if (!$isTextNode(text)) throw new Error("expected a paragraph with text");
			if (atStart) text.spliceText(0, 0, `${word} `);
			else text.setTextContent(`${text.getTextContent()} ${word}`);
		}, { discrete: true });
		await room.settle();
	} finally {
		peer.doc.off("update", take);
		peer.doc.destroy();
	}
	let ws = {
		data: { room: plan.id, handle: "ana", client: "editor-1", canEdit: true },
		send() {},
		publish() {},
		close() {},
	} as unknown as Socket;
	Service.submit(plan, ws, {
		kind: "plan:update",
		ts: 0,
		rid: `req-${crypto.randomUUID().slice(0, 8)}`,
		id: `upd-${crypto.randomUUID().slice(0, 8)}`,
		epoch: plan.document.epoch,
		update: Buffer.from(Y.mergeUpdates(updates)).toString("base64"),
	});
	await Service.drain(plan);
}

async function seedDocumentWithThreads() {
	let source = "# Release\n\n"
		+ Array.from({ length: 4 }, (_, index) => `Para${index} has some words in it.`).join("\n\n")
		+ "\n";
	let context = await openPlan(source, { transcript: notes(3) });
	seedOpenThread(context.plan, 1);
	seedOpenThread(context.plan, 3);
	await Service.persist(context.plan);
	await Service.close(context.plan);
	return context;
}

async function assertReloadMatchesMemory(
	storage: StorageAdapter,
	channelId: string,
	plan: Service.Plan,
	now: Date,
) {
	let stored = (await storage.collaboration.load(channelId, now))!;
	expect(stored).toBeDefined();
	let sidecar = stored.sidecar as Record<string, JsonValue>;
	expect(sidecar.revision).toBe(plan.revision);
	expect(sidecar.documentSeq).toBe(plan.document.seq);
	expect(sidecar.threads).toEqual(JSON.parse(JSON.stringify([...plan.threads.values()])));
	expect((sidecar.transcript as Wire.Entry[]).map(e => [e.id, e.text])).toEqual(
		plan.chat.entries.map(e => [e.id, e.text]),
	);
	if (plan.conversationPlanJobs.length > 0) {
		expect(sidecar.conversationPlanJobs).toEqual(
			JSON.parse(JSON.stringify(plan.conversationPlanJobs)),
		);
	}
	let restored = await room.restoreProjected(
		stored.snapshot!.epoch,
		stored.snapshot!.document,
		stored.snapshot!.source,
		stored.updates.map(u => ({ epoch: u.epoch, update: u.update })),
	);
	try {
		expect(restored.source).toBe(Service.source(plan));
	} finally {
		restored.document.doc.destroy();
	}
}

describe("anchored typing commits immediately after open", () => {
	it("uses an anchor-only commit on the first edit after cold open and reloads equal to memory", async () => {
		let context = await seedDocumentWithThreads();
		let reopened = await Service.open(context.channel.id, context.backend, context.server);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "Cold");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([true]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("uses an anchor-only commit on the first edit after standby pre-read unchanged open and reloads equal to memory", async () => {
		let context = await seedDocumentWithThreads();
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "Unchanged");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([true]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("uses an anchor-only commit on the first edit after standby pre-read + delta catch-up and reloads equal to memory", async () => {
		let context = await seedDocumentWithThreads();
		let old = await Service.open(context.channel.id, context.backend, context.server);
		await Service.settle(old);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Advance the old writer past the pre-read cursor (edit + Chat message) without re-checkpointing.
		await typeEdit(old, 1, "Midflight");
		old.chat.entries.push({
			id: "m-delta",
			author: { kind: "member", handle: "ana" },
			text: "Delta note",
			ts: 1_700_000_099,
			seq: 4,
		});
		await Service.persistExclusive(old);
		await Service.drain(old);
		await Service.abortOpening(old);

		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "AfterDelta");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([true]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("uses an anchor-only commit on the first edit after interrupted-jobs recovery and preserves the failed job", async () => {
		let context = await seedDocumentWithThreads();
		let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		let sidecar = structuredClone(stored.sidecar) as Record<string, JsonValue>;
		sidecar.conversationPlanJobs = [running as unknown as JsonValue];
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

		let reopened = await Service.open(context.channel.id, context.backend, context.server);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			expect(reopened.conversationPlanJobs[0]).toMatchObject({
				id: running.id,
				status: "failed",
				reason: "interrupted",
			});
			await typeEdit(reopened, 0, "AfterInterrupted");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([true]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("falls back to a full sidecar commit when threadsCurrent is absent in storage", async () => {
		let context = await seedDocumentWithThreads();
		let origLoad = context.storage.collaboration.load.bind(context.storage.collaboration);
		let collaboration = {
			...context.storage.collaboration,
			load: async (channelId: string, now: Date, lean?: boolean) => {
				let res = await origLoad(channelId, now, lean);
				if (!res) return undefined;
				let { threadsCurrent: _dropped, ...withoutThreadsCurrent } = res;
				return withoutThreadsCurrent;
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let reopened = await Service.open(context.channel.id, backend, context.server);
		let commits = spyOn(collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "Legacy");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([
				false,
			]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeDefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("falls back to a full sidecar commit when opening normalized stored sidecar state", async () => {
		let context = await seedDocumentWithThreads();
		// Store a sidecar whose in-memory restored form differs from what storage holds: e.g. an
		// empty `builds: []` array that `state(plan)` omits on canonical serialization, so stored
		// bytes do not equal the in-memory projection.
		let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		let sidecar = structuredClone(stored.sidecar) as Record<string, JsonValue>;
		sidecar.builds = [];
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

		let reopened = await Service.open(context.channel.id, context.backend, context.server);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "Normalized");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([
				false,
			]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeDefined();
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});

	it("uses an anchor-only commit on the first edit when a reopened document has saved Chat pointers", async () => {
		let source = "# Release\n\n"
			+ Array.from({ length: 4 }, (_, index) => `Para${index} has some words in it.`).join("\n\n")
			+ "\n";
		let pointerEntry: Wire.Entry = {
			id: "m-ptr",
			author: { kind: "member", handle: "ana" },
			text: "See @src/index.ts for details",
			ts: 1_700_000_010,
			seq: 1,
			references: [{
				kind: "file",
				id: "01HQ0000000000000000000000",
				start: 4,
				end: 17,
				label: "@src/index.ts",
				path: "src/index.ts",
			}],
		};
		let context = await openPlan(source, { transcript: [pointerEntry] });
		seedOpenThread(context.plan, 1);
		await Service.persist(context.plan);
		await Service.close(context.plan);

		// Reopen cold: mergePointers mutates persistedSidecar's transcript entries in place, yet
		// stored sidecar core + storedChat still exactly match memory.
		let cold = await Service.open(context.channel.id, context.backend, context.server);
		let coldCommits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(cold, 0, "WithPointerCold");
			expect(coldCommits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([
				true,
			]);
			expect(coldCommits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			expect(cold.chat.entries[0]?.references).toEqual(pointerEntry.references);
			await assertReloadMatchesMemory(context.storage, context.channel.id, cold, context.now);
		} finally {
			coldCommits.mockRestore();
			await Service.close(cold);
		}

		// Reopen via standby pre-read as well.
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();
		let warm = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		let warmCommits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(warm, 0, "WithPointerWarm");
			expect(warmCommits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([
				true,
			]);
			expect(warmCommits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			expect(warm.chat.entries[0]?.references).toEqual(pointerEntry.references);
			await assertReloadMatchesMemory(context.storage, context.channel.id, warm, context.now);
		} finally {
			warmCommits.mockRestore();
			await Service.close(warm);
		}
	});

	it("preserves raw saved Chat pointers across standby delta refresh so the first edit after takeover stays anchor-only", async () => {
		let source = "# Release\n\n"
			+ Array.from({ length: 4 }, (_, index) => `Para${index} has some words in it.`).join("\n\n")
			+ "\n";
		let pointerEntry: Wire.Entry = {
			id: "m-ptr",
			author: { kind: "member", handle: "ana" },
			text: "See @src/index.ts for details",
			ts: 1_700_000_010,
			seq: 1,
			references: [{
				kind: "file",
				id: "01HQ0000000000000000000000",
				start: 4,
				end: 17,
				label: "@src/index.ts",
				path: "src/index.ts",
			}],
		};
		let context = await openPlan(source, { transcript: [pointerEntry] });
		seedOpenThread(context.plan, 1);
		await Service.persist(context.plan);
		await Service.settle(context.plan);

		// Standby pre-reads the document with the saved file pointer (`pointers` in storage).
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Old writer appends an unrelated Chat entry so the pointer row is unchanged on delta.
		context.plan.chat.entries.push({
			id: "m-next",
			author: { kind: "member", handle: "ana" },
			text: "Unrelated follow-up",
			ts: 1_700_000_020,
			seq: 2,
		});
		await Service.persistExclusive(context.plan);
		await Service.drain(context.plan);

		// First standby delta refresh keeps the unchanged pointer row raw in `transcriptMap`.
		preRead = await Service.refreshStandby(preRead!, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Another unrelated Chat append before takeover triggers a second delta on open.
		context.plan.chat.entries.push({
			id: "m-third",
			author: { kind: "member", handle: "ana" },
			text: "Second follow-up",
			ts: 1_700_000_030,
			seq: 3,
		});
		await Service.persistExclusive(context.plan);
		await Service.drain(context.plan);
		await Service.abortOpening(context.plan);

		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await typeEdit(reopened, 0, "AfterPointerDelta");
			expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors)).toEqual([true]);
			expect(commits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			expect(reopened.chat.entries[0]?.references).toEqual(pointerEntry.references);
			await assertReloadMatchesMemory(context.storage, context.channel.id, reopened, context.now);
		} finally {
			commits.mockRestore();
			await Service.close(reopened);
		}
	});
});

describe("graceful cut close without redundant checkpoint", () => {
	it("skips the closing checkpoint after settle and lets takeover catchUp take the delta path edit for edit", async () => {
		let context = await seedDocumentWithThreads();
		let old = await Service.open(context.channel.id, context.backend, context.server);
		// Pre-cut settle writes a fresh checkpoint while still serving.
		await Service.settle(old);
		let preRead = await Service.prepareStandby(context.channel.id, context.storage, context.now);
		expect(preRead).toBeDefined();

		// Edits arrive during the unready window right before cut.commit.
		await typeEdit(old, 0, "FirstUnready");
		await typeEdit(old, 2, "SecondUnready", false);
		let expectedSource = Service.source(old);
		let expectedRevision = old.revision;
		let expectedSeq = old.document.seq;
		let expectedThreads = JSON.parse(JSON.stringify([...old.threads.values()]));

		let checkpoints = spyOn(context.storage.collaboration, "checkpoint");
		try {
			await Service.close(old, { checkpoint: false });
			expect(checkpoints).toHaveBeenCalledTimes(0);
		} finally {
			checkpoints.mockRestore();
		}

		let catchUpKinds: string[] = [];
		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let catchUpSpy = spyOn(context.storage.collaboration, "catchUp").mockImplementation(
			async (channelId, cursor, now) => {
				let res = await origCatchUp(channelId, cursor, now);
				catchUpKinds.push(res.kind);
				return res;
			},
		);
		let reopened = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
			undefined,
			preRead,
		);
		try {
			expect(catchUpKinds).toEqual(["delta"]);
			expect(Service.source(reopened)).toBe(expectedSource);
			expect(reopened.revision).toBe(expectedRevision);
			expect(reopened.document.seq).toBe(expectedSeq);
			expect(JSON.parse(JSON.stringify([...reopened.threads.values()]))).toEqual(expectedThreads);
		} finally {
			catchUpSpy.mockRestore();
			await Service.close(reopened);
		}
	});

	it("still checkpoints on close({ checkpoint: false }) if settle did not checkpoint this process, and always checkpoints on default close()", async () => {
		let context = await seedDocumentWithThreads();
		let opened = await Service.open(context.channel.id, context.backend, context.server);
		// No Service.settle() ran on `opened`!
		await typeEdit(opened, 0, "Unsettled");
		let checkpoints = spyOn(context.storage.collaboration, "checkpoint");
		try {
			await Service.close(opened, { checkpoint: false });
			expect(checkpoints).toHaveBeenCalledTimes(1);
		} finally {
			checkpoints.mockRestore();
		}

		// Default close() (eviction / archive / standalone shutdown) ALWAYS checkpoints even after settle.
		let second = await Service.open(context.channel.id, context.backend, context.server);
		await Service.settle(second);
		await typeEdit(second, 1, "DefaultClose");
		let defaultCheckpoints = spyOn(context.storage.collaboration, "checkpoint");
		try {
			await Service.close(second);
			expect(defaultCheckpoints).toHaveBeenCalledTimes(1);
		} finally {
			defaultCheckpoints.mockRestore();
		}
	});
});
