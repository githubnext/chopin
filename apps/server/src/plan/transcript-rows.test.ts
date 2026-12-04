import { describe, expect, it, spyOn } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

import * as Service from "./service";
import { answerOpen } from "../conversation-plan/service-opening";
import { openPlan } from "../testing/plan";

import type { Chat as Wire } from "@chopin/protocol";
import type { Socket } from "../wire";
import type { JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

function notes(count: number): Wire.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `m${index}`,
		author: { kind: "member", handle: "test" },
		text: `Note ${index}`,
		ts: 1_700_000_000 + index,
		seq: index + 1,
	}));
}

/**
 * A document whose Chat is saved, its transcript in its own rows, and a way to open it again with
 * the rows' read held until `release`.
 */
async function saved(count: number, source = "# Plan\n\nBody.\n") {
	let context = await openPlan(source, { transcript: notes(count) });
	await Service.close(context.plan);
	let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
	await context.storage.collaboration.commit({
		channelId: context.channel.id,
		lease: context.lease,
		expectedRevision: stored.channel.revision,
		operationId: crypto.randomUUID(),
		epoch: stored.snapshot!.epoch,
		sidecar: (stored.sidecar ?? stored.snapshot!.sidecar) as JsonValue,
		events: [],
		now: context.now,
	});
	let gate = Promise.withResolvers<void>();
	let reads = 0;
	let collaboration = {
		...context.storage.collaboration,
		transcript: async (id: string, revision: number) => {
			reads++;
			await gate.promise;
			return context.storage.collaboration.transcript(id, revision);
		},
	};
	let storage = new Proxy(context.storage, {
		get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
	}) as StorageAdapter;
	let backend: Service.Backend = { ...context.backend, storage };
	return {
		...context,
		backend,
		release: () => gate.resolve(),
		reads: () => reads,
		open: (ready?: (plan: Service.Plan) => void) =>
			Service.open(context.channel.id, backend, context.server, ready),
	};
}

describe("a document whose Chat is in its own rows", () => {
	it("answers its opener with the document before the Chat is read, and opens once it is", async () => {
		let context = await saved(40);
		let answer = Promise.withResolvers<Service.Plan>();
		let opening = context.open(plan => answer.resolve(plan));
		let opened = false;
		void opening.then(() => opened = true);
		let answered = await answer.promise;
		expect(Service.source(answered)).toContain("Body.");
		expect(context.reads()).toBe(1);
		// The rows' read is held, so the plan is not open yet, however long it waits.
		await Bun.sleep(20);
		expect(opened).toBe(false);
		context.release();
		let plan = await opening;
		try {
			expect(plan).toBe(answered);
			expect(plan.chat.entries.map(entry => entry.id)).toEqual(notes(40).map(entry => entry.id));
		} finally {
			await Service.close(plan);
		}
	});

	it("saves nothing while its Chat is read, and saves it whole once it is", async () => {
		let context = await saved(12);
		let refused: unknown;
		let answered = Promise.withResolvers<void>();
		let opening = context.open(plan => {
			try {
				void Service.persistExclusive(plan).catch(error => refused = error);
			} catch (error) {
				refused = error;
			}
			answered.resolve();
		});
		await answered.promise;
		context.release();
		let plan = await opening;
		try {
			expect(String(refused)).toContain("still being read");
			plan.chat.entries.push({
				id: "later",
				author: { kind: "member", handle: "test" },
				text: "Said after it opened.",
				ts: 1_800_000_000,
				seq: 99,
			});
			await Service.persistExclusive(plan);
		} finally {
			await Service.close(plan);
		}
		let stored = await Service.loadStored(context.storage, context.channel.id, context.now);
		let transcript = (stored!.sidecar as { transcript: Wire.Entry[] }).transcript;
		expect(transcript.map(entry => entry.id)).toEqual([
			...notes(12).map(entry => entry.id),
			"later",
		]);
	});

	it("sends no answer once an open that answered has failed", async () => {
		let context = await saved(5);
		let sent: string[] = [];
		let ws = { data: {}, send: (frame: string) => sent.push(frame) } as unknown as Socket;
		let people = Promise.withResolvers<void>();
		let answering = Promise.withResolvers<{ answer: Promise<void> }>();
		let opening = context.open(document => {
			// Who the document names is still being read when the open fails.
			let answer = answerOpen(
				document,
				ws,
				{ kind: "plan:open", ts: 0, rid: "open" },
				() => true,
				() => people.promise,
			);
			answering.resolve({ answer });
		});
		let { answer } = await answering.promise;
		// The document is written to while its Chat is read, so the rows read are not its revision's.
		let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: stored.channel.revision,
			operationId: crypto.randomUUID(),
			epoch: stored.snapshot!.epoch,
			events: [],
			now: context.now,
		});
		context.release();
		expect(opening).rejects.toThrow("was written to while it opened");
		await opening.catch(() => {});
		people.resolve();
		expect(answer).rejects.toThrow("document is unavailable");
		await answer.catch(() => {});
		expect(sent).toEqual([]);
	});

	it("opens with a lean load, its transcript from the rows, and no other read of either", async () => {
		let context = await saved(10);
		context.release();
		let loads = spyOn(context.backend.storage.collaboration, "load");
		let transcripts = spyOn(context.backend.storage.collaboration, "transcript");
		try {
			let plan = await Service.open(context.channel.id, context.backend, context.server);
			try {
				expect(loads.mock.calls.map(([, , lean]) => lean)).toEqual([true]);
				expect(transcripts).toHaveBeenCalledTimes(1);
				expect(plan.chat.entries).toHaveLength(10);
			} finally {
				await Service.close(plan);
			}
		} finally {
			loads.mockRestore();
			transcripts.mockRestore();
		}
	});

	it("opens to what opening from the sidecar's copy gives", async () => {
		let context = await saved(25);
		context.release();
		let fromRows = await context.open();
		let whole = { ...context.backend, storage: context.storage };
		let load = context.storage.collaboration.load;
		context.storage.collaboration.load = (id, now) => load(id, now);
		let fromSidecar = await Service.open(context.channel.id, whole, context.server);
		try {
			for (let key of ["records", "threads"] as const) {
				expect([...fromRows[key]]).toEqual([...fromSidecar[key]]);
			}
			expect(fromRows.chat.entries).toEqual(fromSidecar.chat.entries);
			expect(fromRows.conversationPlan).toEqual(fromSidecar.conversationPlan);
			expect(fromRows.revision).toBe(fromSidecar.revision);
			expect(Service.source(fromRows)).toBe(Service.source(fromSidecar));
		} finally {
			context.storage.collaboration.load = load;
			await Service.close(fromRows);
			await Service.close(fromSidecar);
		}
	});
});

describe("readers of a stored document", () => {
	it(
		"read it through the one loader, which takes the transcript from its rows or its sidecar",
		async () => {
			let root = join(import.meta.dir, "..");
			let direct: string[] = [];
			for await (let file of new Glob("**/*.ts").scan(root)) {
				if (/\.test(-fixtures)?\.ts$/.test(file) || file.startsWith("storage/")) continue;
				// The loader and the open, and the rollback check, which runs under an earlier release too.
				if (file === "plan/service.ts" || file === "chat/rollback-reader.ts") continue;
				if ((await Bun.file(join(root, file)).text()).includes("collaboration.load(")) {
					direct.push(file);
				}
			}
			expect(direct).toEqual([]);

			let context = await saved(8);
			context.release();
			let rows = await Service.loadStored(context.backend.storage, context.channel.id, context.now);
			let whole = await context.storage.collaboration.load(context.channel.id, context.now);
			expect(rows!.transcriptRows).toBeUndefined();
			expect(rows!.sidecar).toEqual(whole!.sidecar);
		},
		60_000,
	);

	it("an opening that saves (a title, interrupted jobs, a first checkpoint) reads the Chat first", async () => {
		let context = await saved(6, "# Not the title\n\nBody.\n");
		let titled = { ...context.backend, documentTitles: true };
		let answered = false;
		let opening = Service.open(context.channel.id, titled, context.server, () => answered = true);
		await Bun.sleep(20);
		// The title is written back as the document opens, and that write carries the Chat.
		expect(answered).toBe(false);
		context.release();
		let plan = await opening;
		try {
			expect(plan.chat.entries).toHaveLength(6);
		} finally {
			await Service.close(plan);
		}
		let stored = await Service.loadStored(context.storage, context.channel.id, context.now);
		expect((stored!.sidecar as { transcript: unknown[] }).transcript).toHaveLength(6);
		// The write that settled the title: the channel is named for the document.
		expect(stored!.channel.title).toBe("Not the title");
	});
});
