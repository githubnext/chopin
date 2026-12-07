/**
 * A comment leaves with its text.
 *
 * An edit that takes every word a thread marks resolves the thread, in the same durable commit as
 * the edit, and tells the room. Undoing that edit brings the words back, and the thread with them.
 * A thread keeps whatever is left of its text, and one whose turn wrote prose keeps pointing at it.
 */

import { createUndoManager } from "@lexical/yjs";
import { afterEach, describe, expect, it } from "bun:test";
import {
	$createParagraphNode,
	$createRangeSelection,
	$createTextNode,
	$getRoot,
	$isElementNode,
	$setSelection,
} from "lexical";
import * as Y from "yjs";
import { $createHeadingNode, registry } from "@chopin/dialect";

import * as room from "../plan/room";
import * as Service from "../plan/service";
import * as Comments from "./service";
import * as Store from "./store";
import { openPlan, seedOpenThread } from "../testing/plan";

import type { ElementNode, Klass, LexicalNode, RangeSelection, TextFormatType } from "lexical";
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

/** A room with a thread on `quote`, and a browser editing it with undo, as a person does. */
async function commented(source = SOURCE, quote = QUOTE, offset = 0) {
	let fixture = await openPlan(source);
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
			quote,
			offset,
			length: quote.length,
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

/** Select the first `find` in the document's text, across text nodes, as a drag does. */
function $select(find: string): RangeSelection {
	for (let block of $getRoot().getChildren()) {
		if (!$isElementNode(block)) continue;
		let leaves = block.getAllTextNodes();
		let text = leaves.map(leaf => leaf.getTextContent()).join("");
		let from = text.indexOf(find);
		if (from === -1) continue;
		let point = (at: number) => {
			let start = 0;
			for (let leaf of leaves) {
				let size = leaf.getTextContentSize();
				if (at <= start + size) return { key: leaf.getKey(), offset: at - start };
				start += size;
			}
			throw new Error(`no text at ${at}`);
		};
		let anchor = point(from);
		let focus = point(from + find.length);
		let selection = $createRangeSelection();
		selection.anchor.set(anchor.key, anchor.offset, "text");
		selection.focus.set(focus.key, focus.offset, "text");
		$setSelection(selection);
		return selection;
	}
	throw new Error(`no "${find}" in the document`);
}

/** Toggle a format on `find`, as Cmd+B or the toolbar does. */
function format(browser: Document, find: string, kind: TextFormatType): void {
	browser.editor.update(() => {
		$select(find).formatText(kind);
	}, { discrete: true });
}

/** Turn `find` into a link, as the link control does: its text moves into a link element. */
function link(browser: Document, find: string): void {
	let Link = (registry().nodes ?? []).find(
		(node): node is Klass<LexicalNode> => typeof node === "function" && node.getType() === "link",
	) as unknown as (new(url: string) => ElementNode) | undefined;
	if (!Link) throw new Error("the dialect has no link node");
	browser.editor.update(() => {
		let nodes = $select(find).extract();
		let wrapper = new Link("https://example.com/tiles");
		nodes[0]!.insertBefore(wrapper);
		wrapper.append(...nodes);
	}, { discrete: true });
}

/** Append a paragraph reading `text` at the end of the document. */
function append(browser: Document, text: string): void {
	browser.editor.update(() => {
		$getRoot().append($createParagraphNode().append($createTextNode(text)));
	}, { discrete: true });
}

/**
 * Put `text` before the text node that holds `find`, as a node of its own: Lexical merges the two,
 * writing the words that were there again into one node.
 */
function prefix(browser: Document, find: string, text: string): void {
	browser.editor.update(() => {
		for (let block of $getRoot().getChildren()) {
			if (!$isElementNode(block)) continue;
			let leaf = block.getAllTextNodes().find(node => node.getTextContent().includes(find));
			if (!leaf) continue;
			leaf.insertBefore($createTextNode(text));
			return;
		}
		throw new Error(`no "${find}" in the document`);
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

describe("a thread whose words stay put while their spans change", () => {
	for (let kind of ["bold", "italic", "code", "strikethrough"] as const) {
		it(`stays open, on all its words, when they are made ${kind}`, async () => {
			let { plan, broadcasts, id, browser, bo } = await commented();

			await send(plan, bo, browser, () => format(browser, QUOTE, kind));

			expect(plan.threads.get(id)!.status).toBe("open");
			expect(subjectOf(plan, id)).toEqual(
				expect.objectContaining({ quote: QUOTE, length: QUOTE.length }),
			);
			expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toEqual([]);
		});
	}

	it("stays open, on all its words, when they become a link", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => link(browser, QUOTE));

		expect(Service.source(plan)).toContain(`[${QUOTE}](https://example.com/tiles)`);
		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(
			expect.objectContaining({ quote: QUOTE, length: QUOTE.length }),
		);
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toEqual([]);
	});

	it("keeps all its words when only some of them are made bold", async () => {
		let { plan, id, browser, bo } = await commented();

		await send(plan, bo, browser, () => format(browser, "tiles", "bold"));

		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(
			expect.objectContaining({ quote: QUOTE, length: QUOTE.length }),
		);
	});

	it("stays open when a format across its runs merges them into one", async () => {
		let source = "# Title\n\nThe renderer caches **tiles** for 60 seconds.\n";
		let { plan, broadcasts, id, browser, bo } = await commented(source, "caches tiles for");

		await send(plan, bo, browser, () => format(browser, "caches tiles for", "bold"));

		expect(Service.source(plan)).toContain("**caches tiles for**");
		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(
			expect.objectContaining({ quote: "caches tiles for", length: "caches tiles for".length }),
		);
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toEqual([]);
	});

	it("stays open, never resolved and reopened, through a format and a later edit beside it", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented();
		await send(plan, bo, browser, () => format(browser, QUOTE, "bold"));

		await send(plan, bo, browser, () => cut(browser, "The renderer ", "The tile renderer "));

		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(
			expect.objectContaining({ quote: QUOTE, length: QUOTE.length }),
		);
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toEqual([]);
		expect(broadcasts.filter(frame => frame.kind === "comment:reopened")).toEqual([]);
	});

	it("is still removed when the words it marks go and the same words follow", async () => {
		let { plan, id, browser, bo } = await commented("# Title\n\nfoo and foo\n", "foo");

		await send(plan, bo, browser, () => cut(browser, "foo"));

		expect(Service.source(plan)).toContain("and foo");
		expect(Service.source(plan)).not.toContain("foo and");
		expect(plan.threads.get(id)!.status).toBe("resolved");
	});
});

/**
 * Words written again by a batch, whether a merge rewrote them or they were taken out and the same
 * words typed back. The server cannot tell the two apart: either way the marked words are gone and
 * equal ones are new. So a thread on them is resolved now, and only recovering its quote on a later
 * edit opens it again, wherever the quote is then found.
 */
describe("a thread whose words a batch wrote again", () => {
	for (let quote of ["The renderer", QUOTE]) {
		it(`is resolved when text put before "${quote}" merges with its node, and reopened by the next edit`, async () => {
			let { plan, broadcasts, id, browser, bo } = await commented(SOURCE, quote);

			await send(plan, bo, browser, () => prefix(browser, quote, "Now "));

			expect(Service.source(plan)).toContain("Now The renderer caches tiles for 60 seconds.");
			expect(plan.threads.get(id)!.status).toBe("resolved");
			expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toHaveLength(1);

			await send(plan, bo, browser, () => append(browser, "Later."));

			expect(plan.threads.get(id)!.status).toBe("open");
			expect(subjectOf(plan, id)).toEqual(
				expect.objectContaining({ quote, length: quote.length }),
			);
			expect(broadcasts.filter(frame => frame.kind === "comment:reopened")).toHaveLength(1);
		});
	}

	it("is resolved when its words are taken out and the same words written later in the batch", async () => {
		let line = "The cache foo is here and there.";
		let written = "The cache  is here and foo there.";
		let { plan, broadcasts, id, browser, bo } = await commented(
			`# Title\n\n${line}\n`,
			"foo",
			line.indexOf("foo"),
		);

		await send(plan, bo, browser, () => cut(browser, line, written));

		expect(Service.source(plan)).toContain(written);
		expect(plan.threads.get(id)!.status).toBe("resolved");
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toHaveLength(1);
	});

	it("is resolved when its words are taken out of their node and typed back into it", async () => {
		let { plan, broadcasts, id, browser, bo } = await commented(
			"# Title\n\nKeep foo here.\n",
			"foo",
			5,
		);

		await send(plan, bo, browser, () => {
			cut(browser, "foo ");
			cut(browser, "here", "x foo here");
		});

		expect(Service.source(plan)).toContain("Keep x foo here.");
		expect(plan.threads.get(id)!.status).toBe("resolved");
		expect(broadcasts.filter(frame => frame.kind === "comment:resolved")).toHaveLength(1);
	});

	it("reopens on the nearer of equal words when the next edit writes one closer to where they were", async () => {
		let { plan, id, browser, bo } = await commented("# Title\n\nabc foo end.\n", "foo", 4);
		await send(plan, bo, browser, () => prefix(browser, "abc foo", "Now, after a longer start, "));
		expect(plan.threads.get(id)!.status).toBe("resolved");

		// The marked words are now at 31; the quote is found nearest to 4, where they were.
		await send(plan, bo, browser, () => cut(browser, "Now,", "foo Now,"));

		expect(Service.source(plan)).toContain("foo Now, after a longer start, abc foo end.");
		expect(plan.threads.get(id)!.status).toBe("open");
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ quote: "foo", offset: 0 }));
	});

	it(`gives the room the next edit frees to an earlier resolved thread, at ${Store.MAX_OPEN} open`, async () => {
		let source = "# Title\n\nEarlier words go here.\n\nTarget words stay.\n\nOther words.\n";
		let { plan, id: earlier, browser, bo } = await commented(source, "Earlier words");
		await send(plan, bo, browser, () => cut(browser, "Earlier words"));
		expect(plan.threads.get(earlier)!.status).toBe("resolved");
		let target = seedOpenThread(plan, 2);
		while (Store.open(plan.threads).length < Store.MAX_OPEN) seedOpenThread(plan, 3);

		// Its words are back, but every place for an open thread is taken.
		await send(plan, bo, browser, () => cut(browser, " go here.", "Earlier words go here."));
		expect(plan.threads.get(earlier)!.status).toBe("resolved");

		await send(plan, bo, browser, () => prefix(browser, "Target words", "Now "));
		expect(plan.threads.get(target)!.status).toBe("resolved");
		expect(plan.threads.get(earlier)!.status).toBe("resolved");

		await send(plan, bo, browser, () => append(browser, "Later."));

		expect(plan.threads.get(earlier)!.status).toBe("open");
		expect(plan.threads.get(target)!.status).toBe("resolved");
		expect(Store.open(plan.threads)).toHaveLength(Store.MAX_OPEN);
	});

	it("leaves an accepted thread's words as they came when text put before them merges", async () => {
		let { plan, id, browser, bo } = await commented(SOURCE, "The renderer");
		plan.threads.set(id, { ...plan.threads.get(id)!, status: "accepted" });

		await send(plan, bo, browser, () => prefix(browser, "The renderer", "Now "));

		// Settling neither resolves nor recovers an accepted thread: its positions are left as they came.
		expect(plan.threads.get(id)!.status).toBe("accepted");
		expect(subjectOf(plan, id)).toEqual(expect.objectContaining({ length: 0 }));
	});
});
