import { describe, expect, it } from "bun:test";

import * as Service from "./service";
import { openPlan } from "../testing/plan";
import { storedRunning } from "./planner-jobs.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { ChatQueueRow, JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

function notes(count: number, queuedIndex?: number): Wire.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `m${index}`,
		author: { kind: "member", handle: "test" },
		text: `Note ${index}`,
		ts: 1_700_000_000 + index,
		seq: index + 1,
		...(index === queuedIndex ? { queued: { rev: 1, position: 1 } } : {}),
	}));
}

async function savedDocument(count: number, source = "# Plan\n\nBody.\n", queuedIndex?: number) {
	let context = await openPlan(source, { transcript: notes(count) });
	await Service.close(context.plan);
	let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
	let baseSidecar = structuredClone(stored.sidecar ?? stored.snapshot!.sidecar) as Record<
		string,
		JsonValue
	>;
	if (queuedIndex !== undefined) {
		baseSidecar.transcript = notes(count, queuedIndex) as unknown as JsonValue;
	}
	await context.storage.collaboration.commit({
		channelId: context.channel.id,
		lease: context.lease,
		expectedRevision: stored.channel.revision,
		operationId: crypto.randomUUID(),
		epoch: stored.snapshot!.epoch,
		sidecar: baseSidecar,
		events: [],
		now: context.now,
	});
	return context;
}

describe("opening a document without waiting on Chat queue or non-content saves", () => {
	it("answers its opener before the waiting Chat line finishes reading, and restores queued messages once", async () => {
		let context = await savedDocument(6, "# Plan\n\nBody.\n", 5);
		let queuedRow: ChatQueueRow = {
			channelId: context.channel.id,
			thread: "",
			entryId: "m5",
			userId: context.channel.createdBy,
			handle: "test",
			createdAt: context.now,
		};
		await context.storage.chatQueue.put(context.lease, queuedRow);

		let queueGate = Promise.withResolvers<void>();
		let queueReads = 0;
		let chatQueue = {
			...context.storage.chatQueue,
			list: async (id: string) => {
				queueReads++;
				await queueGate.promise;
				return context.storage.chatQueue.list(id);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "chatQueue" ? chatQueue : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let answered = Promise.withResolvers<Service.Plan>();
		let opened = false;
		let opening = Service.open(context.channel.id, backend, context.server, plan => {
			answered.resolve(plan);
		});
		void opening.then(() => opened = true);

		let early = await Promise.race([
			answered.promise,
			Bun.sleep(500).then(() => {
				throw new Error("timed out waiting for early answer while chatQueue.list was held");
			}),
		]);
		expect(Service.source(early)).toContain("Body.");
		expect(queueReads).toBe(1);
		await Bun.sleep(20);
		expect(opened).toBe(false);

		queueGate.resolve();
		let plan = await opening;
		try {
			expect(plan).toBe(early);
			expect(plan.chat.queue.map(entry => entry.entry)).toEqual(["m5"]);
			expect(plan.chat.staleRows).toBeUndefined();
			expect(Service.openedChannel(plan).id).toBe(context.channel.id);
			expect(Service.openedChannel(plan).archivedAt).toBeUndefined();
		} finally {
			await Service.close(plan);
		}
	});

	it("preserves archived status and parentChannelId on the opened channel record", async () => {
		let context = await savedDocument(2);
		let archived = await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		try {
			expect(Service.openedChannel(plan)).toEqual(archived.channel);
			expect(Service.openedChannel(plan).archivedAt).toBeInstanceOf(Date);
			expect(Service.openedChannel(plan).parentChannelId).toBeUndefined();
		} finally {
			await Service.close(plan);
		}
	});

	it("marks the early-answered plan closing if reading the waiting Chat line fails", async () => {
		let context = await savedDocument(4);
		let chatQueue = {
			...context.storage.chatQueue,
			list: async () => {
				throw new Error("queue read failed");
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "chatQueue" ? chatQueue : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let early: Service.Plan | undefined;
		await expect(
			Service.open(context.channel.id, backend, context.server, plan => {
				early = plan;
			}),
		).rejects.toThrow("queue read failed");
		expect(early).toBeDefined();
		expect(early!.persistence.closing).toBe(true);
	});

	it("answers its opener before an interrupted Planner job save finishes, and persists the interruption", async () => {
		let context = await storedRunning();
		let commitGate = Promise.withResolvers<void>();
		let commits = 0;
		let collaboration = {
			...context.storage.collaboration,
			commit: async (input: Parameters<StorageAdapter["collaboration"]["commit"]>[0]) => {
				commits++;
				await commitGate.promise;
				return context.storage.collaboration.commit(input);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let answered = Promise.withResolvers<Service.Plan>();
		let opened = false;
		let opening = Service.open(context.channel.id, backend, context.server, plan => {
			answered.resolve(plan);
		});
		void opening.then(() => opened = true);

		let early = await Promise.race([
			answered.promise,
			Bun.sleep(500).then(() => {
				throw new Error("timed out waiting for early answer while interrupted-job commit was held");
			}),
		]);
		expect(early.conversationPlanJobs[0]).toMatchObject({
			status: "failed",
			reason: "interrupted",
		});
		await Bun.sleep(20);
		expect(opened).toBe(false);

		commitGate.resolve();
		let plan = await opening;
		try {
			expect(commits).toBe(1);
			expect(plan).toBe(early);
			let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
			let sidecar = (stored.sidecar ?? stored.snapshot!.sidecar) as {
				conversationPlanJobs: Array<{ status: string }>;
			};
			expect(sidecar.conversationPlanJobs[0]?.status).toBe("failed");
		} finally {
			await Service.close(plan);
		}
	});

	it("marks the early-answered plan closing if the interrupted-job save fails", async () => {
		let context = await storedRunning();
		let collaboration = {
			...context.storage.collaboration,
			commit: async () => {
				throw new Error("storage unavailable");
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage };

		let early: Service.Plan | undefined;
		await expect(
			Service.open(context.channel.id, backend, context.server, plan => {
				early = plan;
			}),
		).rejects.toThrow("storage unavailable");
		expect(early).toBeDefined();
		expect(early!.persistence.closing).toBe(true);
	});

	it("answers its opener before an initial checkpoint write finishes", async () => {
		let context = await openPlan("# Initial\n\nText.\n");
		await Service.close(context.plan);
		// Create a pristine channel with no snapshot yet so opening requires an initial checkpoint.
		let empty = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: context.channel.repositoryId,
			repositoryOwner: context.channel.repositoryOwner,
			repositoryName: context.channel.repositoryName,
			title: "Fresh plan",
			createdBy: context.channel.createdBy,
			now: context.now,
		});
		let checkpointGate = Promise.withResolvers<void>();
		let checkpoints = 0;
		let collaboration = {
			...context.storage.collaboration,
			checkpoint: async (input: Parameters<StorageAdapter["collaboration"]["checkpoint"]>[0]) => {
				checkpoints++;
				await checkpointGate.promise;
				return context.storage.collaboration.checkpoint(input);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage, documentTitles: false };

		let answered = Promise.withResolvers<Service.Plan>();
		let opened = false;
		let opening = Service.open(empty.id, backend, context.server, plan => {
			answered.resolve(plan);
		});
		void opening.then(() => opened = true);

		let early = await Promise.race([
			answered.promise,
			Bun.sleep(500).then(() => {
				throw new Error("timed out waiting for early answer while initial checkpoint was held");
			}),
		]);
		await Bun.sleep(20);
		expect(opened).toBe(false);

		checkpointGate.resolve();
		let plan = await opening;
		try {
			expect(plan).toBe(early);
			expect(checkpoints).toBe(1);
			let loaded = await context.storage.collaboration.load(empty.id, context.now);
			expect(loaded?.snapshot).toBeDefined();
		} finally {
			await Service.close(plan);
		}
	});

	it("waits for a title rewrite before answering its opener, and updates the opened channel record", async () => {
		let context = await openPlan("Body without heading.\n");
		await Service.close(context.plan);
		let replaceGate = Promise.withResolvers<void>();
		let collaboration = {
			...context.storage.collaboration,
			replace: async (input: Parameters<StorageAdapter["collaboration"]["replace"]>[0]) => {
				await replaceGate.promise;
				return context.storage.collaboration.replace(input);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;
		let backend: Service.Backend = { ...context.backend, storage, documentTitles: true };

		let readyCalled = false;
		let opening = Service.open(context.channel.id, backend, context.server, () => {
			readyCalled = true;
		});
		await Bun.sleep(40);
		expect(readyCalled).toBe(false);

		replaceGate.resolve();
		let plan = await opening;
		try {
			expect(readyCalled).toBe(false);
			expect(Service.openedChannel(plan).id).toBe(context.channel.id);
			expect(Service.source(plan)).toContain(`# ${context.channel.title}`);
		} finally {
			await Service.close(plan);
		}
	});
});
