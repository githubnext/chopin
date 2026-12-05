/**
 * A comment leaves with its text.
 *
 * An edit that takes every word a thread marks resolves the thread, in the same durable commit as
 * the edit, and tells the room. Undoing that edit brings the words back, and the thread with them.
 * A thread keeps whatever is left of its text, and one whose turn wrote prose keeps pointing at it.
 */

import { createUndoManager } from "@lexical/yjs";
import { afterEach, describe, expect, it } from "bun:test";
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode } from "lexical";
import * as Y from "yjs";
import { $createHeadingNode } from "@chopin/dialect";

import * as room from "../plan/room";
import * as Service from "../plan/service";
import * as Comments from "./service";
import { openPlan } from "../testing/plan";

import type { UndoManager } from "yjs";
import type { Document } from "../plan/room";
import type { Plan } from "../plan/service";
import type { Socket } from "../wire";

const SOURCE = `# Title

The renderer caches tiles for 60 seconds.

The second paragraph.
`;

const QUOTE = "caches tiles for 60 seconds";

type Frame = { kind: string; [key: string]: unknown };

let opens: Plan[] = [];

afterEach(async () => {
	for (let plan of opens) await Service.close(plan);
	opens = [];
});

/** A member whose socket records what it was told and what went past it to the room. */
function member(handle: string) {
	let replies: Frame[] = [];
	let socket = {
		data: { handle, client: `client-${handle}`, room: "test" },
		send(raw: string) {
			replies.push(JSON.parse(raw) as Frame);
		},
		publish() {},
	} as unknown as Socket;
	return { replies, socket };
}

let rid = 0;
function ask<T extends object>(payload: T) {
	return { ts: 0, rid: `r${++rid}`, ...payload } as T & { ts: number; rid: string };
}

/** A room with a thread on the sentence, and a browser editing it with undo, as a person does. */
async function commented() {
	let fixture = await openPlan(SOURCE);
	opens.push(fixture.plan);
	let { plan, server } = fixture;
	let ana = member("ana");
	await Comments.start(
		plan,
		server,
		"test",
		ana.socket,
		ask({
			kind: "comment:start" as const,
			blocks: [1],
			quote: QUOTE,
			offset: 0,
			length: QUOTE.length,
			text: "60s is too long.",
		}),
	);
	let started = ana.replies.findLast(frame => frame.kind === "comment:start");
	let id = (started?.thread as { id: string } | undefined)?.id;
	if (!id) throw new Error(`no thread was started: ${JSON.stringify(started)}`);

	let browser = await room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let undo = createUndoManager(browser.binding, browser.binding.root.getSharedType());
	let bo = member("bo");
	return { ...fixture, id, browser, undo, bo };
}

/** Make a change in the browser and send it the way the browser does, then wait for its commit. */
async function send(
	plan: Plan,
	who: ReturnType<typeof member>,
	browser: Document,
	change: () => void,
) {
	let before = Y.encodeStateVector(browser.doc);
	change();
	await room.settle();
	let update = Y.encodeStateAsUpdate(browser.doc, before);
	Service.submit(
		plan,
		who.socket,
		ask({
			kind: "plan:update" as const,
			id: `update-${rid}`,
			epoch: plan.document.epoch,
			update: Buffer.from(update).toString("base64"),
		}),
	);
	await Bun.sleep(20);
	await plan.flushing;
}

/** Splice `find` out of the block that holds it, the way deleting a selection does. */
function cut(browser: Document, find: string, replacement = ""): void {
	browser.editor.update(() => {
		for (let block of $getRoot().getChildren()) {
			if (!$isElementNode(block)) continue;
			for (let leaf of block.getAllTextNodes()) {
				let text = leaf.getTextContent();
				let at = text.indexOf(find);
				if (at === -1) continue;
				leaf.setTextContent(text.slice(0, at) + replacement + text.slice(at + find.length));
				return;
			}
		}
		throw new Error(`no "${find}" in the document`);
	}, { discrete: true });
}

/** Remove the block that holds `find`. */
function drop(browser: Document, find: string): void {
	browser.editor.update(() => {
		let block = $getRoot().getChildren().find(node => node.getTextContent().includes(find));
		if (!block) throw new Error(`no block holds "${find}"`);
		block.remove();
	}, { discrete: true });
}

/** Turn the paragraph that holds `find` into a heading, its words and all. */
function retag(browser: Document, find: string): void {
	browser.editor.update(() => {
		let block = $getRoot().getChildren().find(node => node.getTextContent().includes(find));
		if (!$isElementNode(block)) throw new Error(`no block holds "${find}"`);
		let heading = $createHeadingNode("h2");
		heading.append(...block.getChildren());
		block.replace(heading);
	}, { discrete: true });
}

/** Append a paragraph reading `text` at the end of the document. */
function append(browser: Document, text: string): void {
	browser.editor.update(() => {
		$getRoot().append($createParagraphNode().append($createTextNode(text)));
	}, { discrete: true });
}

function undone(undo: UndoManager): () => void {
	return () => {
		undo.undo();
	};
}

function subjectOf(plan: Plan, id: string) {
	return Comments.anchors(plan).find(entry => entry.thread === id)?.subject;
}

describe("removing every word a thread marks", () => {
	it("resolves the thread with the words it marked, and tells the room", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => cut(browser, QUOTE));

		let record = plan.threads.get(id)!;
		expect(record.status).toBe("resolved");
		expect(record.quote).toBe(QUOTE);
		expect(record.resolver).toBe("bo");
		expect(subjectOf(plan, id)).toBeUndefined();
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toEqual([
			expect.objectContaining({ id, status: "resolved", resolver: "bo", quote: QUOTE }),
		]);
	});

	it("resolves a thread whose whole block was removed", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => drop(browser, QUOTE));

		expect(plan.threads.get(id)!.status).toBe("resolved");
		expect(plan.threads.get(id)!.quote).toBe(QUOTE);
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toHaveLength(1);
	});

	it("saves the resolution with the edit that caused it", async () => {
		let { plan, backend, channel, server, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => cut(browser, QUOTE));
		await Service.close(plan);
		opens = opens.filter(open => open !== plan);

		let reopened = await Service.open(channel.id, backend, server);
		opens.push(reopened);
		expect(Service.source(reopened)).not.toContain(QUOTE);
		expect(reopened.threads.get(id)!.status).toBe("resolved");
		expect(reopened.threads.get(id)!.quote).toBe(QUOTE);
	});

	it("resolves it once, however many edits follow", async () => {
		let { plan, broadcasts, browser, bo } = await commented();

		await send(plan, bo, browser, () => cut(browser, QUOTE));
		await send(plan, bo, browser, () => append(browser, "A later paragraph."));
		await send(plan, bo, browser, () => cut(browser, "second", "next"));

		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toHaveLength(1);
	});
});

describe("undoing the edit that removed a thread's words", () => {
	it("brings the thread back on its words", async () => {
		let { plan, broadcasts, id, browser, undo, bo } = await commented();
		await send(plan, bo, browser, () => cut(browser, QUOTE));
		undo.stopCapturing();

		await send(plan, bo, browser, undone(undo));

		expect(Service.source(plan)).toContain(QUOTE);
		let record = plan.threads.get(id)!;
		expect(record.status).toBe("open");
		expect(record.quote).toBeUndefined();
		expect(record.resolver).toBeUndefined();
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ quote: QUOTE }));
		expect(subjectOf(plan, id)!.drifted).toBeUndefined();
		let reopened = broadcasts.filter(frame => frame.kind === "comment:reopened");
		expect(reopened).toHaveLength(1);
		expect(reopened[0]!.thread as { id: string; status: string }).toEqual(
			expect.objectContaining({ id, status: "open" }),
		);
	});

	it("brings back a thread whose whole block came back", async () => {
		let { plan, id, browser, undo, bo } = await commented();
		await send(plan, bo, browser, () => drop(browser, QUOTE));
		undo.stopCapturing();

		await send(plan, bo, browser, undone(undo));

		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ quote: QUOTE }));
	});

	it("keeps it resolved when the same words are written somewhere else", async () => {
		let { plan, id, browser, bo } = await commented();
		await send(plan, bo, browser, () => cut(browser, QUOTE));

		await send(plan, bo, browser, () => append(browser, `It ${QUOTE}.`));

		expect(plan.threads.get(id)!.status).toBe("resolved");
	});

	it("leaves a thread somebody resolved by hand resolved", async () => {
		let { plan, server, id, browser, bo } = await commented();
		let ana = member("ana");
		await Comments.resolve(
			plan,
			server,
			"test",
			ana.socket,
			ask({ kind: "comment:resolve" as const, id }),
		);
		await send(plan, bo, browser, () => cut(browser, QUOTE));
		await send(plan, bo, browser, () => cut(browser, "The renderer .", `The renderer ${QUOTE}.`));

		expect(plan.threads.get(id)!.status).toBe("resolved");
		expect(plan.threads.get(id)!.resolver).toBe("ana");
	});
});

describe("a thread that keeps some of its text", () => {
	it("stays open on what is left", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => cut(browser, "tiles for "));

		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ quote: "caches 60 seconds" }));
		expect(broadcasts.some(frame => frame.kind === "comment:resolved")).toBe(false);
	});

	it("stays open while prose its turn wrote is still there", async () => {
		let { plan, id, browser, bo } = await commented();
		Comments.attribute(plan, id, [2]);

		await send(plan, bo, browser, () => cut(browser, QUOTE));

		expect(plan.threads.get(id)!.status).toBe("open");
	});
});

describe("a thread whose block an edit rewrote", () => {
	it("follows its words into a paragraph turned heading", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => retag(browser, QUOTE));

		expect(Service.source(plan)).toContain(`## The renderer ${QUOTE}.`);
		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ quote: QUOTE }));
		expect(subjectOf(plan, id)!.drifted).toBeUndefined();
		expect(broadcasts.some(frame => frame.kind === "comment:resolved")).toBe(false);
	});

	it("is removed when the words it marks were already in another block", async () => {
		let { plan, id, browser, bo } = await commented();
		await send(plan, bo, browser, () => append(browser, `Again it ${QUOTE}.`));

		await send(plan, bo, browser, () => drop(browser, `The renderer ${QUOTE}`));

		expect(plan.threads.get(id)!.status).toBe("resolved");
	});
});
