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

import type { ElementNode, LexicalNode } from "lexical";

import * as dialect from "@chopin/dialect";

import { peer, REGISTRY } from "../testing/peer";
import * as projections from "./projections";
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
				// Nor is the whole document checked: only the paragraph's own links are.
				let wholeChecks = [
					spyOn(dialect, "assertIntroducedUrls"),
					spyOn(projections, "newResearchProjections"),
					spyOn(projections, "removedResearchProjections"),
					spyOn(projections, "protectProjections"),
				];
				try {
					expect((await type("second")).ok).toBe(true);
					room.digests(document);
					room.project(document);
					for (let check of wholeChecks) expect(check).not.toHaveBeenCalled();
				} finally {
					parse.mockRestore();
					serialize.mockRestore();
					for (let check of wholeChecks) check.mockRestore();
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

	/** How many characters `edit`'s batch parsed: a paragraph's length, or the whole document's. */
	async function parsedBy(edit: () => Promise<room.Applied>): Promise<number> {
		let real = dialect.parse;
		let total = 0;
		let parse = spyOn(dialect, "parse").mockImplementation((value, options) => {
			total += value.length;
			return real(value, options);
		});
		try {
			expect((await edit()).ok).toBe(true);
		} finally {
			parse.mockRestore();
		}
		return total;
	}

	const MIXED = [
		"# Title",
		"Words with *emphasis*, **strength**, ~~struck~~, `code` and a [link](https://example.com/a).",
		"- One\n- Two",
		"| a | b |\n| - | - |\n| c | d |",
		"```\ncode\n```",
		"A second paragraph of plain words.",
	].join("\n\n") + "\n";

	it(
		"converts a paragraph of plain prose on its own, beside every other kind of block",
		async () => {
			let { document, client, edit } = await editing(MIXED);
			try {
				let paragraph = () => $getRoot().getChildren().find($isParagraphNode)!;
				let type = (word: string) =>
					edit(() => {
						let text = paragraph().getLastChild();
						if (!$isTextNode(text)) throw new Error("expected text");
						text.setTextContent(`${text.getTextContent()} ${word}`);
					});
				await type("one");
				room.digests(document);
				let parsed = await parsedBy(() => type("two"));
				expect(parsed).toBeGreaterThan(0);
				expect(parsed).toBeLessThan(room.project(document).length / 2);
			} finally {
				client.doc.destroy();
				document.doc.destroy();
			}
		},
		20_000,
	);

	it(
		"converts the whole document for a new block, a changed heading, or a footnote in it",
		async () => {
			let cases: Array<{ source: string; change: () => void }> = [
				{
					source: MIXED,
					change: () => {
						let paragraph = $createParagraphNode();
						paragraph.append($createTextNode("A new block."));
						$getRoot().getLastChild()!.insertAfter(paragraph);
					},
				},
				{
					source: MIXED,
					change: () => {
						let heading = $getRoot().getFirstChild();
						let text = $isElementNode(heading) ? heading.getFirstChild() : undefined;
						if (!$isTextNode(text)) throw new Error("expected the title's text");
						text.setTextContent("Retitled");
					},
				},
				{
					// An image is not plain prose, though the words around it are.
					source: `${MIXED}\nWords around ![an image](https://example.com/i.png) and after.\n`,
					change: () => {
						let paragraph = $getRoot().getChildren().filter($isParagraphNode).at(-1)!;
						let text = paragraph.getLastChild();
						if (!$isTextNode(text)) throw new Error("expected text");
						text.setTextContent(`${text.getTextContent()} more`);
					},
				},
				{
					source: `${MIXED}\nA claim[^${NOTE}].\n\n[^${NOTE}]: The note.\n`,
					change: () => {
						let text = $getRoot().getChildren().filter($isParagraphNode)[1]!.getFirstChild();
						if (!$isTextNode(text)) throw new Error("expected text");
						text.setTextContent(`${text.getTextContent()} more`);
					},
				},
			];
			for (let { source, change } of cases) {
				let { document, client, edit } = await editing(source);
				try {
					room.digests(document);
					let parsed = await parsedBy(() => edit(change));
					expect(parsed).toBeGreaterThanOrEqual(room.project(document).length);
				} finally {
					client.doc.destroy();
					document.doc.destroy();
				}
			}
		},
		20_000,
	);

	it("forgets a link once no paragraph holds it, so putting it back is checked again", async () => {
		let source = "First [a](//evil.example/x) and [b](//evil.example/x).\n\nSecond.\n";
		let document = await room.create(source, true);
		let client = peer();
		Y.applyUpdate(client.doc, room.sync(document), "remote");
		await room.settle();
		let edit = async (change: () => void) => {
			let before = Y.encodeStateVector(client.doc);
			client.editor.update(change, { discrete: true });
			return room.apply(document, [Y.encodeStateAsUpdate(client.doc, before)]);
		};
		try {
			room.digests(document);
			expect(
				(await edit(() => {
					let first = $getRoot().getChildren()[0];
					if (!$isElementNode(first)) throw new Error("expected a paragraph");
					first.clear();
					first.append($createTextNode("First, without links."));
				})).ok,
			).toBe(true);
			let outcome = await edit(() => {
				let second = $getRoot().getChildren()[1];
				if (!$isElementNode(second)) throw new Error("expected a paragraph");
				second.append($createLinkNode("//evil.example/x").append($createTextNode("here")));
			});
			expect(outcome).toEqual({ ok: false, issues: ["bad-link"] });
		} finally {
			client.doc.destroy();
			document.doc.destroy();
		}
	}, 20_000);

	it(
		"writes and parses nothing for a word typed into a paragraph of plain words, the last one too",
		async () => {
			for (let last of [false, true]) {
				let { document, client, edit } = await editing("# Title\n\ned0 w1x w2x\n\ned1 w3x\n");
				try {
					let type = (word: string) =>
						edit(() => {
							let paragraphs = $getRoot().getChildren().filter($isParagraphNode);
							let text = paragraphs.at(last ? -1 : 0)!.getFirstChild();
							if (!$isTextNode(text)) throw new Error("expected text");
							text.setTextContent(`${text.getTextContent()} ${word}`);
						});
					await type("w4x");
					room.digests(document);
					let parsedBy = spyOn(dialect, "parse");
					let writtenBy = spyOn(dialect, "serialize");
					try {
						expect((await type("w5x")).ok).toBe(true);
						room.digests(document);
						expect({ last, parsed: parsedBy.mock.calls.length }).toEqual({ last, parsed: 0 });
						expect({ last, written: writtenBy.mock.calls.length }).toEqual({ last, written: 0 });
					} finally {
						parsedBy.mockRestore();
						writtenBy.mockRestore();
					}
					let expected = await fresh(document);
					expect(room.project(document)).toBe(expected.source);
					expect(room.parsed(document)).toEqual(expected.tree);
					expect(room.digests(document)).toEqual(expected.digests);
				} finally {
					client.doc.destroy();
					document.doc.destroy();
				}
			}
		},
		20_000,
	);

	it(
		"converts typing in paragraphs of words exactly as converting the whole document does",
		async () => {
			// Words, and now and then something that isn't one: a mark, a space at an end, two spaces.
			const TYPED = [
				"w1x",
				"abc",
				"Zed",
				"42",
				"x",
				"a.b",
				"*",
				"www.example.com",
				" ",
				"  ",
				"1.",
			];
			for (let seed = 1; seed <= 8; seed++) {
				let next = random(seed);
				let pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
				let { document, client, edit } = await editing(
					"# Title\n\ned0 w0x\n\ned1\n\nAnother one.\n",
				);
				try {
					for (let step = 0; step < 40; step++) {
						let roll = next();
						let outcome = await edit(() => {
							let paragraphs = $getRoot().getChildren().filter($isParagraphNode);
							let text = pick(paragraphs).getFirstChild();
							if (!$isTextNode(text)) return;
							let value = text.getTextContent();
							if (roll < 0.7) text.setTextContent(`${value} ${pick(TYPED)}`);
							else if (roll < 0.85) {
								text.setTextContent(value.slice(0, Math.max(1, value.length - 3)));
							} else text.setTextContent(`${pick(TYPED)}${value}`);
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
		},
		120_000,
	);

	it("writes words as they are only for one unformatted run of them", async () => {
		let cases: Array<{ source: string; text: (paragraph: ElementNode) => LexicalNode | null }> = [
			// One run of words, but bold.
			{
				source: "# Title\n\n**ab cd**\n",
				text: paragraph => paragraph.getAllTextNodes()[0] ?? null,
			},
			// Words, then a bold run after them.
			{ source: "# Title\n\nab**cd**\n", text: paragraph => paragraph.getFirstChild() },
		];
		for (let { source, text: textOf } of cases) {
			let { document, client, edit } = await editing(source);
			try {
				let outcome = await edit(() => {
					let text = textOf($getRoot().getChildren().find($isParagraphNode)!);
					if (!$isTextNode(text)) throw new Error("expected text");
					text.setTextContent(`${text.getTextContent()} ef`);
				});
				expect(outcome.ok).toBe(true);
				let expected = await fresh(document);
				expect({ source, projected: room.project(document) }).toEqual({
					source,
					projected: expected.source,
				});
				expect(room.parsed(document)).toEqual(expected.tree);
				expect(room.digests(document)).toEqual(expected.digests);
			} finally {
				client.doc.destroy();
				document.doc.destroy();
			}
		}
	}, 20_000);

	it("refuses a styled run of words, as converting the whole document does", async () => {
		let { document, client, edit } = await editing("# Title\n\nab cd\n\nOther words.\n");
		try {
			let outcome = await edit(() => {
				let text = $getRoot().getChildren().find($isParagraphNode)!.getFirstChild();
				if (!$isTextNode(text)) throw new Error("expected text");
				text.setStyle("color: red");
			});
			// MDX has no inline style, so the whole document's conversion refuses it too.
			expect(outcome).toEqual({ ok: false, issues: ["unknown-component"] });
		} finally {
			client.doc.destroy();
			document.doc.destroy();
		}
	}, 20_000);

	it(
		"keeps a link the document already had while any paragraph holds it, and no longer",
		async () => {
			// Created trusted, so the document holds a link a person could not put in now.
			let source = "First [a](//evil.example/x) words.\n\nSecond [b](//evil.example/x) words.\n";
			let document = await room.create(source, true);
			let client = peer();
			Y.applyUpdate(client.doc, room.sync(document), "remote");
			await room.settle();
			let edit = async (change: () => void) => {
				let before = Y.encodeStateVector(client.doc);
				client.editor.update(change, { discrete: true });
				return room.apply(document, [Y.encodeStateAsUpdate(client.doc, before)]);
			};
			let type = (index: number, word: string) =>
				edit(() => {
					let text = $getRoot().getChildren().filter($isParagraphNode)[index]!.getLastChild();
					if (!$isTextNode(text)) throw new Error("expected text");
					text.setTextContent(`${text.getTextContent()} ${word}`);
				});
			try {
				expect((await type(0, "one")).ok).toBe(true);
				expect((await type(0, "two")).ok).toBe(true);
				// The first paragraph lets its link go; the second still holds the same one.
				expect(
					(await edit(() => {
						let first = $getRoot().getChildren()[0];
						if (!$isElementNode(first)) throw new Error("expected a paragraph");
						first.clear();
						first.append($createTextNode("First, without a link."));
					})).ok,
				).toBe(true);
				expect((await type(1, "three")).ok).toBe(true);
				expect(room.project(document)).toBe(
					"First, without a link.\n\nSecond [b](//evil.example/x) words. three\n",
				);
				// Once the last paragraph that held it lets it go, putting it back is checked again.
				expect(
					(await edit(() => {
						let second = $getRoot().getChildren()[1];
						if (!$isElementNode(second)) throw new Error("expected a paragraph");
						second.clear();
						second.append($createTextNode("Second, without a link."));
					})).ok,
				).toBe(true);
				let outcome = await edit(() => {
					let paragraph = $getRoot().getChildren()[0];
					if (!$isElementNode(paragraph)) throw new Error("expected a paragraph");
					paragraph.append($createLinkNode("//evil.example/x").append($createTextNode("back")));
				});
				expect(outcome).toEqual({ ok: false, issues: ["bad-link"] });
			} finally {
				client.doc.destroy();
				document.doc.destroy();
			}
		},
		20_000,
	);

	it("accepts typing below a damaged title the document already had", async () => {
		// Titles with a replacement character are refused when written, kept when already there.
		let { document, client, edit } = await editing("# Bad\uFFFDtitle\n\nWords here.\n");
		try {
			let outcome = await edit(() => {
				let text = $getRoot().getChildren().find($isParagraphNode)!.getFirstChild();
				if (!$isTextNode(text)) throw new Error("expected text");
				text.setTextContent(`${text.getTextContent()} more`);
			});
			expect(outcome.ok).toBe(true);
			expect(room.project(document)).toBe("# Bad\uFFFDtitle\n\nWords here. more\n");
		} finally {
			client.doc.destroy();
			document.doc.destroy();
		}
	}, 20_000);
});
