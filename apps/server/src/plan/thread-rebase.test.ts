/**
 * Typing into some paragraphs brings forward only the threads on those paragraphs: every other
 * thread reads exactly as bringing it forward would make it read, and is left as it is.
 */

import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { ulid } from "@chopin/dialect";
import { $createTextNode, $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as Comments from "../comments/service";
import * as Room from "./room";
import * as Service from "./service";
import { openPlan, seedOpenThread } from "../testing/plan";

import type { EditorState } from "lexical";
import type { Socket } from "../wire";

/** A deterministic stream of numbers in [0, 1), so a failing seed can be run again. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

/** A plan open on `paragraphs` paragraphs of words, and a browser typing into them as batches. */
async function typing(paragraphs: number) {
	let source = "# Release\n\n"
		+ Array.from({ length: paragraphs }, (_, index) => `Para${index} has some words in it.`)
			.join("\n\n")
		+ "\n";
	let context = await openPlan(source);
	let { plan } = context;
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
	/**
	 * Types `word` into paragraph `which` (counting from 0), at its start or its end, as one batch; or,
	 * given `instead`, writes that in place of the first `word` in it.
	 */
	let type = async (which: number, word: string, start = false, instead?: string) => {
		let updates: Uint8Array[] = [];
		let take = (update: Uint8Array) => updates.push(update);
		peer.doc.on("update", take);
		try {
			peer.editor.update(() => {
				let paragraph = $getRoot().getChildren().filter($isParagraphNode)[which]!;
				let text = paragraph.getFirstChild();
				if (!$isTextNode(text)) throw new Error("expected a paragraph of words");
				if (instead !== undefined) {
					text.setTextContent(text.getTextContent().replace(word, instead));
				} else if (start) text.insertBefore($createTextNode(`${word} `));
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
	return { ...context, peer, type };
}

/**
 * The threads as a commit leaves `threads` after a batch by "mona" from the editor state `before`
 * when it brings every one of them forward onto `plan`'s document, `blocks` being the digests of the
 * blocks before the batch.
 */
function rebasedWhole(
	plan: Service.Plan,
	threads: Map<string, Comments.Record>,
	before: EditorState,
	blocks: ReadonlySet<string>,
) {
	let copy = { ...plan, threads: new Map(threads) } as Service.Plan;
	// A copy no batch has brought forward before: every thread is brought forward.
	Comments.rebase(copy, { before, changed: new Set() });
	Comments.settle(copy, threads, "mona", blocks);
	return Object.fromEntries(copy.threads);
}

afterEach(() => setSystemTime());

/**
 * An open thread on block `index` of `plan`, marking the word "some", and with `result` naming what
 * a turn about it wrote in that block.
 */
function seedLaterThread(plan: Service.Plan, index: number, result?: number): void {
	let text = Room.project(plan.document).split("\n\n")[index]!;
	let offset = text.indexOf("some");
	let id = ulid();
	plan.threads.set(id, {
		id,
		status: "open",
		passage: Room.passageAt(plan.document, [index], "some", offset, 4),
		notes: [{ id: ulid(), author: "member", handle: "ana", text: "Which ones?", ts: 1 }],
		...(result === undefined ? {} : {
			result: {
				anchors: [Room.anchorAt(plan.document, result, Room.digests(plan.document)[result]!)],
				pending: false,
			},
		}),
	});
}

describe("bringing threads forward after typing", () => {
	it("tells the room where the threads are when typing moves one, and only then", async () => {
		let { plan, type, broadcasts } = await typing(6);
		try {
			// On the second paragraph, with what a turn about it wrote in the fourth; and on the third.
			seedLaterThread(plan, 2, 4);
			seedLaterThread(plan, 3);
			await type(0, "first");
			let told = () => broadcasts.filter(frame => frame.kind === "plan:anchors").length;
			let start = told();
			await type(5, "nowhere");
			expect(told()).toBe(start);
			await type(1, "before", true);
			expect(told()).toBe(start + 1);
			await type(3, "written");
			expect(told()).toBe(start + 2);
			await type(0, "elsewhere");
			expect(told()).toBe(start + 2);
			// Every word of the thread on the third taken out, and then put back: it is resolved, then
			// open again.
			await type(2, "some ", false, "");
			expect([...plan.threads.values()].map(thread => thread.status)).toEqual(["open", "resolved"]);
			expect(told()).toBe(start + 3);
			await type(2, "has ", false, "has some ");
			expect([...plan.threads.values()].map(thread => thread.status)).toEqual(["open", "open"]);
			expect(told()).toBe(start + 4);
		} finally {
			await Service.close(plan);
		}
	}, 20_000);
	it("leaves every thread as bringing it forward makes it read", async () => {
		for (let seed = 1; seed <= 5; seed++) {
			let next = random(seed);
			let { plan, type, peer } = await typing(12);
			try {
				// Threads on most paragraphs, marking the first word, a later one, or both; some with what a
				// turn about them wrote in another paragraph.
				for (let index = 1; index <= 12; index++) {
					let roll = next();
					if (roll < 0.7) seedOpenThread(plan, index);
					if (roll > 0.4) {
						seedLaterThread(plan, index, next() < 0.5 ? 1 + Math.floor(next() * 12) : undefined);
					}
				}
				// A thread a batch takes every word of is resolved at the same time in both.
				setSystemTime(new Date());
				for (let step = 0; step < 15; step++) {
					let before = new Map(plan.threads);
					if (next() < 0.25) {
						// A change the server's editor makes on its own, between batches; the browser takes it in.
						let which = Math.floor(next() * 12);
						let vector = Y.encodeStateVector(plan.document.doc);
						plan.document.editor.update(() => {
							let text = $getRoot().getChildren().filter($isParagraphNode)[which]!.getFirstChild();
							if ($isTextNode(text)) text.setTextContent(`${text.getTextContent()} s${step}`);
						}, { discrete: true });
						await Room.settle();
						Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(plan.document.doc, vector), "remote");
						await Room.settle();
					}
					let blocks = new Set(Room.digests(plan.document));
					let state = plan.document.editor.getEditorState();
					await type(Math.floor(next() * 12), `w${step}`, next() < 0.4);
					expect({ seed, step, threads: Object.fromEntries(plan.threads) }).toEqual({
						seed,
						step,
						threads: rebasedWhole(plan, before, state, blocks),
					});
				}
			} finally {
				await Service.close(plan);
			}
		}
	}, 60_000);

	it("brings forward only the threads on the paragraph typed into", async () => {
		let { plan, type } = await typing(30);
		try {
			for (let index = 1; index <= 30; index++) seedOpenThread(plan, index);
			await type(4, "first");
			let passages = spyOn(Room, "rebasePassage");
			try {
				await type(4, "second");
				await type(17, "third", true);
				// One thread on each of the two paragraphs, of the thirty.
				expect(passages).toHaveBeenCalledTimes(2);
			} finally {
				passages.mockRestore();
			}
		} finally {
			await Service.close(plan);
		}
	}, 20_000);
});
