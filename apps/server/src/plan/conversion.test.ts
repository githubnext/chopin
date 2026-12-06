/**
 * How the room converts a document after an edit: only the paragraphs a batch changed, when that
 * converts exactly as the whole document would, and the whole document otherwise.
 */

import { describe, expect, it, spyOn } from "bun:test";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$isElementNode,
	$isParagraphNode,
	$isTextNode,
} from "lexical";
import * as Y from "yjs";

import type { ElementNode } from "lexical";

import * as dialect from "@chopin/dialect";

import { peer, REGISTRY } from "../testing/peer";
import * as room from "./room";

/** Lexical's link node, as the dialect registers it. */
const LinkNode = (REGISTRY.nodes ?? []).find(node =>
	typeof node === "function" && (node as { getType?: () => string }).getType?.() === "link"
) as unknown as new(url: string) => ElementNode;

function $createLinkNode(url: string): ElementNode {
	return new LinkNode(url);
}

/** A tree as `parsed` gives it: without source positions. */
function unplaced<T>(value: T): T {
	return JSON.parse(JSON.stringify(value, (key, item) => key === "position" ? undefined : item));
}

/** What a document that never converted this state finds for it. */
async function fresh(document: room.Document) {
	let copy = await room.restore(
		document.epoch,
		Y.encodeStateAsUpdate(document.doc),
		room.project(document),
		[],
	);
	try {
		let source = room.project(copy);
		return { source, tree: unplaced(dialect.parse(source)), digests: room.digests(copy) };
	} finally {
		copy.doc.destroy();
	}
}

/** A room document and a browser's copy of it, editing it through `apply` as a batch does. */
async function editing(source: string) {
	let document = await room.create(source);
	let client = peer();
	Y.applyUpdate(client.doc, room.sync(document), "remote");
	await room.settle();
	return {
		document,
		client,
		async edit(change: () => void) {
			let before = Y.encodeStateVector(client.doc);
			client.editor.update(change, { discrete: true });
			return room.apply(document, [Y.encodeStateAsUpdate(client.doc, before)]);
		},
	};
}

/** A deterministic stream of numbers in [0, 1), so a failing seed can be run again. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

const BLOCKS = [
	"# Title",
	"Plain words in a paragraph.",
	"Some *emphasis*, **strength** and `code`.",
	"A [link](https://example.com/a) in prose.",
	"- One\n- Two",
	"1. First\n2. Second",
	"> Quoted words.",
	"| Name | Note |\n| ---- | ---- |\n| a    | b    |",
	"```\nplain code\n```",
	'<Callout id="ID" type="note" title="Note">\n  Inside.\n</Callout>',
	"## Section",
	"Another paragraph, after the section.",
];

const NOTE = "01K0N4W3B7P27CBAEC7A8C8WEB";

const WORDS = [
	"word",
	`[^${NOTE}]`,
	"x*y",
	"_under_",
	"1.",
	"- ",
	"# ",
	"<b>",
	"[a]",
	"[^1]",
	"www.example.com",
	"https://example.com/b",
	"a|b",
	"\\",
	"`tick`",
	"$x$",
	"&amp;",
	"  ",
	"*",
];

describe("converting a document after an edit", () => {
	it("converts each edit exactly as converting the whole document does", async () => {
		for (let seed = 1; seed <= 12; seed++) {
			let next = random(seed);
			let pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
			let blocks = Array.from(
				{ length: 6 + Math.floor(next() * 6) },
				() => pick(BLOCKS).replace("ID", dialect.ulid()),
			);
			// A footnote's definition changes how a paragraph elsewhere parses.
			if (seed % 2 === 0) blocks.push(`A claim[^${NOTE}].`, `[^${NOTE}]: The note.`);
			let source = blocks.join("\n\n") + "\n";
			let { document, client, edit } = await editing(source);
			try {
				for (let step = 0; step < 25; step++) {
					let roll = next();
					let outcome = await edit(() => {
						let blocks = $getRoot().getChildren();
						let block = pick(blocks);
						if (roll < 0.6) {
							// Type into a paragraph's text, as people mostly do.
							let paragraphs = blocks.filter($isParagraphNode);
							let paragraph = paragraphs.length > 0 ? pick(paragraphs) : undefined;
							let text = paragraph?.getChildren().find($isTextNode);
							if (text) text.setTextContent(`${text.getTextContent()} ${pick(WORDS)}`);
							else paragraph?.append($createTextNode(pick(WORDS)));
						} else if (roll < 0.7) {
							let paragraph = $createParagraphNode();
							paragraph.append($createTextNode(pick(WORDS)));
							block.insertAfter(paragraph);
						} else if (roll < 0.78 && blocks.length > 2) {
							block.remove();
						} else if (roll < 0.86) {
							// Change a block that isn't a plain paragraph.
							let text = $isElementNode(block)
								? block.getAllTextNodes().find(node => node.getTextContent().length > 0)
								: undefined;
							text?.setTextContent(`${text.getTextContent()} edited`);
						} else if (roll < 0.93) {
							let paragraph = blocks.find($isParagraphNode);
							paragraph?.append(
								$createLinkNode("https://example.com/c").append(
									$createTextNode("linked"),
								),
							);
						} else {
							// Empty a paragraph, which takes it out of the source.
							let paragraph = blocks.findLast($isParagraphNode);
							paragraph?.clear();
						}
					});
					if (!outcome.ok) continue;
					let expected = await fresh(document);
					let label = `seed ${seed}, step ${step}`;
					expect({ label, source: room.project(document) }).toEqual({
						label,
						source: expected.source,
					});
					expect({ label, tree: room.parsed(document) }).toEqual({ label, tree: expected.tree });
					expect({ label, digests: room.digests(document) }).toEqual({
						label,
						digests: expected.digests,
					});
				}
			} finally {
				client.doc.destroy();
				document.doc.destroy();
			}
		}
	}, 120_000);

	it("converts as much for one word in a long document as in a short one", async () => {
		let converted = async (paragraphs: number) => {
			let source = Array.from(
				{ length: paragraphs },
				(_, index) => `Paragraph ${index} holds a sentence of about this length, and no more.`,
			).join("\n\n") + "\n";
			let { document, client, edit } = await editing(source);
			let type = (word: string) =>
				edit(() => {
					let text = $getRoot().getChildren().filter($isParagraphNode)[3]!.getFirstChild();
					if (!$isTextNode(text)) throw new Error("expected text");
					text.setTextContent(`${text.getTextContent()} ${word}`);
				});
			try {
				await type("first");
				room.digests(document);
				// The length of everything parsed, and of everything written, while the word goes in.
				let parsed: number[] = [];
				let written: number[] = [];
				let parse = spyOn(dialect, "parse").mockImplementation((value, options) => {
					parsed.push(value.length);
					return parseReal(value, options);
				});
				let serialize = spyOn(dialect, "serialize").mockImplementation(tree => {
					let value = serializeReal(tree);
					written.push(value.length);
					return value;
				});
				try {
					expect((await type("second")).ok).toBe(true);
					room.digests(document);
					room.project(document);
				} finally {
					parse.mockRestore();
					serialize.mockRestore();
				}
				expect(room.project(document)).toBe((await fresh(document)).source);
				return { parsed, written, size: source.length };
			} finally {
				client.doc.destroy();
				document.doc.destroy();
			}
		};
		let parseReal = dialect.parse;
		let serializeReal = dialect.serialize;
		let short = await converted(5);
		let long = await converted(200);
		expect(long.size).toBeGreaterThan(100 * short.size / 5);
		// Only the paragraph the word went into is parsed and written: nothing as long as two.
		expect(long.parsed).toEqual(short.parsed);
		for (let length of [...long.parsed, ...long.written]) expect(length).toBeLessThan(150);
		expect(long.written.length).toBeLessThan(10);
	}, 20_000);

	it("refuses an unsafe link put into a paragraph, as for the whole document", async () => {
		let { document, client, edit } = await editing("# Title\n\nFirst.\n\nSecond.\n");
		try {
			await edit(() => {
				let paragraph = $getRoot().getChildren()[1];
				let text = $isElementNode(paragraph) ? paragraph.getFirstChild() : undefined;
				if (!$isTextNode(text)) throw new Error("expected text");
				text.setTextContent("First, edited.");
			});
			let outcome = await edit(() => {
				let paragraph = $getRoot().getChildren()[2]!;
				if (!$isElementNode(paragraph)) throw new Error("expected a paragraph");
				paragraph.append($createLinkNode("//evil.example/x").append($createTextNode("here")));
			});
			expect(outcome).toEqual({ ok: false, issues: ["bad-link"] });
		} finally {
			client.doc.destroy();
			document.doc.destroy();
		}
	}, 20_000);
});
