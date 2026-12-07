/**
 * Typing stores only what it changed of the sidecar: the threads whose places it moved, and the
 * document's revision and sequence. A document reopens exactly as committed; anything else a commit
 * changes stores the sidecar whole.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as Comments from "../comments/service";
import * as Room from "./room";
import * as Service from "./service";
import { openPlan, seedOpenThread } from "../testing/plan";

import type { CommitChannel } from "../storage/model";
import type { Socket } from "../wire";

let opens: Service.Plan[] = [];

afterEach(async () => {
	for (let plan of opens) await Service.close(plan);
	opens = [];
});

/** A plan open on `paragraphs` paragraphs of words, a thread on each, and a browser typing. */
async function typing(paragraphs: number) {
	let source = "# Release\n\n"
		+ Array.from({ length: paragraphs }, (_, index) => `Para${index} has some words in it.`)
			.join("\n\n")
		+ "\n";
	let context = await openPlan(source);
	let { plan } = context;
	opens.push(plan);
	for (let index = 1; index <= paragraphs; index++) seedOpenThread(plan, index);
	await Service.persist(plan);
	let peer = await Room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let ws = {
		data: { room: plan.id, handle: "mona", client: "client", canEdit: true },
		send() {},
		publish() {},
		close() {},
	} as unknown as Socket;
	let count = 0;
	/** Types `word` into paragraph `which` (counting from 0): at its start moves its thread. */
	let type = async (which: number, word: string, start = false) => {
		let updates: Uint8Array[] = [];
		let take = (update: Uint8Array) => updates.push(update);
		peer.doc.on("update", take);
		try {
			peer.editor.update(() => {
				let text = $getRoot().getChildren().filter($isParagraphNode)[which]!.getFirstChild();
				if (!$isTextNode(text)) throw new Error("expected a paragraph of words");
				if (start) text.spliceText(0, 0, `${word} `);
				else text.setTextContent(`${text.getTextContent()} ${word}`);
			}, { discrete: true });
			await Room.settle();
		} finally {
			peer.doc.off("update", take);
		}
		count++;
		Service.submit(plan, ws, {
			kind: "plan:update",
			ts: 0,
			rid: `request-${count}`,
			id: `update-${count}`,
			epoch: plan.document.epoch,
			update: Buffer.from(Y.mergeUpdates(updates)).toString("base64"),
		});
		await Service.drain(plan);
	};
	/** What each commit stored of the sidecar while `run` ran. */
	let stored = async (run: () => Promise<void>) => {
		let commits = spyOn(context.storage.collaboration, "commit");
		try {
			await run();
			return commits.mock.calls.map(([input]: [CommitChannel]) =>
				input.anchors
					? { threads: input.anchors.threads.map(thread => (thread as { id: string }).id) }
					: input.sidecar === undefined
					? "nothing"
					: "whole"
			);
		} finally {
			commits.mockRestore();
		}
	};
	return { ...context, type, stored };
}

describe("what typing stores of the sidecar", () => {
	it("stores only the thread on the paragraph typed into, of one or of forty", async () => {
		for (let paragraphs of [1, 40]) {
			let { plan, type, stored } = await typing(paragraphs);
			let first = [...plan.threads.keys()][0]!;
			await type(0, "settle");
			expect(
				await stored(async () => {
					// Before its thread's word, which moves it, and after every word, which changes its block.
					await type(0, "Now", true);
					await type(0, "later");
				}),
			).toEqual([{ threads: [first] }, { threads: [first] }]);
		}
	}, 30_000);

	it(
		"reopens after typing exactly as committed: every thread where it moved, and the counters",
		async () => {
			let { plan, type, channel, backend, server } = await typing(6);
			for (let step = 0; step < 6; step++) await type(step % 6, `w${step}`, step % 2 === 0);
			let committed = {
				threads: Object.fromEntries(plan.threads),
				revision: plan.revision,
				seq: plan.document.seq,
				source: Service.source(plan),
			};
			// Killed: nothing of its shutdown writes, and the next process opens what storage holds.
			await Service.abortOpening(plan);
			opens = opens.filter(item => item !== plan);
			let next = await Service.open(channel.id, backend, server);
			opens.push(next);
			expect({
				threads: Object.fromEntries(next.threads),
				revision: next.revision,
				seq: next.document.seq,
				source: Service.source(next),
			}).toEqual(committed);
		},
		30_000,
	);

	it("saves the sidecar whole as it closes, after typing stored threads alone", async () => {
		let { plan, type, stored } = await typing(3);
		await type(0, "settle");
		await type(0, "more", true);
		opens = opens.filter(item => item !== plan);
		// What a release that reads only the sidecar opens next is then the document as committed.
		expect(await stored(() => Service.close(plan))).toEqual(["whole"]);
	}, 30_000);

	it(
		"stores the sidecar whole where anything else changed, and threads alone again after",
		async () => {
			let { plan, type, stored } = await typing(3);
			await type(0, "settle");
			let [, thread, third] = [...plan.threads.values()] as [
				unknown,
				Comments.Record,
				Comments.Record,
			];
			expect(
				await stored(async () => {
					// A note on a thread: its content, not its place.
					plan.threads.set(thread.id, {
						...thread,
						notes: [...thread.notes, { ...thread.notes[0]!, id: "later-note", text: "And this." }],
					});
					await type(2, "one");
					// The Planner's jobs replaced: the jobs module only ever replaces them whole.
					plan.conversationPlanJobs = [...plan.conversationPlanJobs];
					await type(2, "two");
					// Anything else of the core.
					plan.plannerTitle = "Renamed";
					await type(2, "three");
					await type(2, "four");
					// A thread written in place, then moved by typing: its content saves it whole.
					Object.assign(plan.threads.get(third.id)!, { failed: true });
					await type(2, "five");
				}),
			).toEqual(["whole", "whole", "whole", { threads: [third.id] }, "whole"]);
		},
		30_000,
	);
});
