import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { fromMarkdown } from "mdast-util-from-markdown";

import { messageGfmExtensions } from "./gfm";
import { MessageMarkdownText } from "./markdown";
import { NO_HTML } from "./no-html";
import { splittable, StreamedBlocks } from "./streamed-blocks";

/**
 * Ids React makes up (`useId`) depend on where an element sits among React's own components, which
 * the parts add to; nothing else does.
 */
let ids = (html: string) => html.replace(/_R_[0-9A-Za-z]*_/g, "_R_");

/** A message as Chat draws it with one parse of its whole text, as it always did. */
function whole(source: string, streaming = true): string {
	return ids(renderToStaticMarkup(createElement(MessageMarkdownText, { source, streaming })));
}

/** The same message as it streams, or after it streamed: the parts cut before, and the rest. */
function streamed(source: string, blocks: StreamedBlocks, streaming = true): string {
	return ids(renderToStaticMarkup(
		createElement(MessageMarkdownText, { source, streamed: blocks, streaming }),
	));
}

function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

type Random = () => number;

let pick = <T,>(next: Random, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

let INLINE = [
	"plain words",
	"**bold**",
	"*em*",
	"_em_",
	"***both***",
	"**unclosed",
	"`code`",
	"``a ` b``",
	"[a link](https://example.com/a)",
	"[not a link]",
	"<https://example.com/auto>",
	"https://example.com/bare",
	"www.example.com",
	"~~gone~~",
	"~one~",
	"<b>bold?</b>",
	"Option<u64>",
	"<!-- note -->",
	"&amp; &copy;",
	"\\*escaped\\*",
	"@ana",
	"\u{1F389}",
	"a | b",
	"x_y_z",
	"1. not a list",
	"#hash",
];

function inline(next: Random): string {
	let words = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(next, INLINE));
	return words.join(" ");
}

function block(next: Random): string {
	let lines = (count: number, prefix = "") =>
		Array.from({ length: count }, () => prefix + inline(next)).join("\n");
	switch (Math.floor(next() * 16)) {
		case 0:
		case 1:
			return lines(1 + Math.floor(next() * 3));
		case 2:
			return `${"#".repeat(1 + Math.floor(next() * 6))} ${inline(next)}`;
		case 3:
			return `${inline(next)}\n${pick(next, ["===", "---", "-", "= ="])}`;
		case 4: {
			let marker = pick(next, ["-", "*", "+"]);
			let loose = next() < 0.3;
			return Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
				let item = `${marker} ${pick(next, ["", "[ ] ", "[x] "])}${inline(next)}`;
				if (next() < 0.3) item += `\n  ${pick(next, ["- ", "1. ", "", "> "])}${inline(next)}`;
				if (next() < 0.2) item += `\n\n  ${inline(next)}`;
				return item;
			}).join(loose ? "\n\n" : "\n");
		}
		case 5: {
			let start = pick(next, [1, 1, 2, 7]);
			let delimiter = pick(next, [".", ")"]);
			let items = Array.from(
				{ length: 1 + Math.floor(next() * 3) },
				(_, index) => `${start + index}${delimiter} ${inline(next)}`,
			);
			return (next() < 0.3 ? `${inline(next)}:\n` : "") + items.join("\n");
		}
		case 6:
		case 7: {
			let fence = pick(next, ["```", "~~~", "````"]);
			let body = Array.from(
				{ length: Math.floor(next() * 4) },
				() =>
					pick(next, [
						"let a = 1;",
						"",
						"  # not a heading",
						"| a | b |",
						"```",
						"- x",
						"\tindented",
					]),
			).join("\n");
			let indent = pick(next, ["", "", " ", "- "]);
			return `${indent}${fence}${pick(next, ["", "ts", "rust", " js extra"])}\n${body}\n${
				next() < 0.85 ? fence : ""
			}`;
		}
		case 8:
			return lines(1 + Math.floor(next() * 3), pick(next, ["    ", "\t"]));
		case 9:
			return `> ${inline(next)}\n${pick(next, ["> ", "", "> > ", "> - "])}${inline(next)}`;
		case 10:
		case 11: {
			let pipes = next() < 0.7;
			let row = (cells: string[]) => pipes ? `| ${cells.join(" | ")} |` : cells.join(" | ");
			let columns = 1 + Math.floor(next() * 3);
			let cells = () => Array.from({ length: columns }, () => pick(next, INLINE.slice(0, 12)));
			let rows = [
				row(cells()),
				row(Array.from({ length: columns }, () => pick(next, ["---", ":--", "--:", ":-:", "-"]))),
				...Array.from({ length: Math.floor(next() * 3) }, () => row(cells())),
			];
			return rows.join("\n");
		}
		case 12:
			return pick(next, ["---", "***", "___", "- - -", "* * *"]);
		case 13:
			return pick(next, [
				"<div>\ninside *div*\n</div>",
				"<section>\n<p>more</p>\n\nhidden\n</section>",
				"<script>\nlet x = 1;\n\nlet y = 2;\n</script>",
				"<!--\ncomment\n\nstill\n-->",
				"<u64>",
			]);
		case 14:
			return pick(next, [" ", "\t", "  \t ", "\\", "  "]);
		default:
			return `${inline(next)}  \n${inline(next)}\\\n${inline(next)}`;
	}
}

/** Blocks that read differently next to others: empty items, open fences, indents, tabs, tables. */
let EDGES = [
	"    code",
	"\tcode",
	"    a\n    b",
	"7) x",
	"2. x",
	"1. x",
	"1) x",
	"- x",
	"* x",
	"+ x",
	"-",
	"- [ ] t",
	"# h",
	"#",
	"#x",
	"## h ##",
	"x\n===",
	"x\n---",
	"===",
	"---",
	"--",
	"***",
	"| a | b |\n| - | - |",
	"| a |\n| - |\n| 1 |",
	"a | b\n- | -",
	"> q",
	">",
	"> - x",
	"> ```",
	"```",
	"```js\nlet a\n```",
	"~~~\nx",
	"<div>",
	"<div>\nx\n</div>",
	"<!--",
	"<!-- c -->",
	"-->",
	"<pre>\nx",
	"- ```\n  code",
	"- ```",
	"1. ```js\n   a",
	"> ```\n> a",
	"- a\n\n      code",
	"-\n  a",
	"x",
	"  x",
	"   x",
	"     x",
	"x  \ny",
	"x\\\ny",
	"- a\n\n  b",
	"1. a\n\n   b",
	"- a\n  - b",
	"* * *",
	"_ _ _",
	"~~s~~",
	"[x](y)",
	"a]b",
	"x\r\ny",
];

/** A reply made of blocks, with one or more line endings, or none, between them. */
function reply(next: Random, blocks: number): string {
	let text = "";
	for (let index = 0; index < blocks; index++) {
		if (index) text += pick(next, ["\n", "\n\n", "\n\n", "\n\n\n", "\r\n\r\n", "\n \n"]);
		text += block(next);
	}
	return text;
}

/** Characters Markdown reads as syntax, in no order at all. */
function noise(next: Random, length: number): string {
	let alphabet = [..."#-*_`~|>[](). :1\\<a b\n\n\n\t=+x!"];
	return Array.from({ length }, () => pick(next, alphabet)).join("");
}

/** Every prefix a stream gives, cut into tokens of 1 to `longest` characters. */
function prefixes(next: Random, text: string, longest: number): string[] {
	let out: string[] = [];
	for (let at = 0; at < text.length;) {
		at = Math.min(text.length, at + 1 + Math.floor(next() * longest));
		out.push(text.slice(0, at));
	}
	return out;
}

/** Streams `text` and checks every prefix draws as one parse of it would. */
function check(text: string, next: Random, longest: number) {
	let blocks = new StreamedBlocks();
	let settled: string[] = [];
	for (let prefix of prefixes(next, text, longest)) {
		let html = streamed(prefix, blocks);
		expect(html, JSON.stringify(prefix)).toBe(whole(prefix));
		// The parts join to the text Chat parses, and a part once cut stays as it was cut.
		let source = prefix.trim();
		if (!splittable(source)) continue;
		let parts = blocks.parts(source);
		expect(parts.join("")).toBe(source);
		expect(parts.slice(0, settled.length)).toEqual(settled);
		settled = parts.slice(0, -1);
	}
}

describe("StreamedBlocks", () => {
	test("a streamed reply draws, at every prefix, what one parse of that prefix draws", () => {
		for (let seed = 1; seed <= 24; seed++) {
			let next = random(seed);
			check(reply(next, 8 + Math.floor(next() * 10)), next, 12);
		}
	}, 120_000);

	test("each place where a block alone reads otherwise than in the whole text is never cut", () => {
		let traps = [
			// Indented code is still being read when the next block starts: `7)` is text after it.
			"    code\n\n7) x\n8) y\n\nmore",
			"    code\n7) x\n\nmore",
			// A quote that breaks into a paragraph holds `1)` as text, not an empty list item.
			"para\n> 1)\n> b\n\nmore",
			// A table is text again once the row under it is not a row of dashes.
			"one\n\nhead | x\n-:|1 *\n\nmore",
			// An item's open fence reads blank lines to the end of the text, not those before a block.
			"- ```rust\n\n\r\n\r\n```\n- x\n\nmore",
			// `#` alone is a heading; `#x` goes on with the paragraph above it.
			"para\n#\n#x\n\nmore",
			// A tab after an empty item's marker, and indented code after it, read together.
			"*\t\n\n\t\t]\\[b *\t(`\n\t\t\n)>*\n\nmore",
			// An empty last item reads the indented lines after it as the list does: two code blocks.
			"-\n\n    a\n    b\n\ntail",
			"-\r\r    a\n    b\r\n\r\n#x\n\nmore",
			"2. x\n\n-\n\n    code\n\t\n* * *\n\nmore",
			// Indented code after a paragraph's hard break, and `7)` after it.
			"x  \ny\r\n\r\n    code\r\r7) x\n\nmore",
			// `2` after a list and a blank line is text, and `2.` goes on with the list.
			"1. a\n\n2. b\n\nmore",
			// Ordered items that a space-only line keeps in one list.
			"- x\r\n\r\n1. x\n \n1. x\n\nmore",
		];
		for (let text of traps) {
			for (let step = 1; step <= 3; step++) {
				let blocks = new StreamedBlocks();
				for (let end = step; end < text.length + step; end += step) {
					let prefix = text.slice(0, end);
					expect(streamed(prefix, blocks), JSON.stringify(prefix)).toBe(whole(prefix));
				}
			}
		}
	});

	test(
		"so do two to four of Markdown's edge cases in a row, streamed a few characters at a time",
		() => {
			let separators = ["\n\n", "\n\n", "\n \n", "\n\t\n", "\n\n\n", "\r\n\r\n", "\r\r", "\n"];
			for (let seed = 1; seed <= 400; seed++) {
				let next = random(seed);
				let count = 2 + Math.floor(next() * 3);
				let text = Array.from({ length: count }, () => pick(next, EDGES)).join(
					pick(next, separators),
				);
				if (next() < 0.5) text += `${pick(next, separators)}tail words here`;
				check(text, next, 3);
			}
		},
		120_000,
	);

	test("so does a stream of Markdown's syntax characters in no order", () => {
		for (let seed = 1; seed <= 120; seed++) {
			let next = random(seed);
			check(noise(next, 120), next, 4);
		}
	}, 120_000);

	test(
		"a long reply is cut as it streams, so each token parses only the block being written",
		() => {
			let section = [
				"**Step.** The cart invariant holds for *every* quantity, see [the bounds](https://example.com).",
				"- the item count stays under `MAX_ITEMS`\n- each quantity is positive",
				"```rust\nlet total = cart.items.iter().map(|item| item.quantity).sum();\n```",
				"| item | quantity |\n| --- | ---: |\n| apples | 3 |",
			].join("\n\n");
			let text = Array.from({ length: 80 }, () => section).join("\n\n");
			expect(text.length).toBeGreaterThan(20_000);
			// As Chat draws it: parts cut before are not parsed again, and the rest is.
			let blocks = new StreamedBlocks();
			let note = blocks.plugin();
			let gfm = messageGfmExtensions(text)!;
			let parsed = 0;
			let longest = 0;
			// Tokens of up to 24 characters, as a model streams them, keep this to about 1,700 parses.
			for (let prefix of prefixes(random(7), text, 24)) {
				let rest = blocks.parts(prefix).at(-1)!;
				let tree = fromMarkdown(rest, {
					extensions: [NO_HTML, ...gfm.extensions],
					mdastExtensions: gfm.mdastExtensions,
				});
				note(tree, { value: rest });
				parsed += rest.length;
				longest = Math.max(longest, rest.length);
			}
			let settled = blocks.parts(text);
			expect(settled.join("")).toBe(text);
			expect(settled.length).toBeGreaterThan(300);
			// The rest is at most the block being written and the one before it, so a token's parse
			// stays the same size however long the reply grows.
			expect(longest).toBeLessThan(300);
			expect(parsed / text.length).toBeLessThan(100);
			// Each parse is real work, and a busy test runner shares its processor with other files.
		},
		30_000,
	);

	test("a text asked for again gets its parts again, and one that does not go on starts again", () => {
		let blocks = new StreamedBlocks();
		let first = "One.\n\nTwo.\n\nThree";
		streamed(first, blocks);
		expect(blocks.parts(first)).toEqual([first]);
		// "Three" is on a line still being written, which could yet join "Two.": only "One." is final.
		let next = `${first} more`;
		expect(blocks.parts(next)).toEqual(["One.", "\n\nTwo.\n\nThree more"]);
		// A deferred render draws the text it drew before while the next one waits.
		expect(blocks.parts(first)).toEqual([first]);
		let replaced = "Uno.\n\nDos.";
		expect(streamed(replaced, blocks)).toBe(whole(replaced));
		expect(blocks.parts(replaced).join("")).toBe(replaced);
	});

	test("a text that does not go on from the last one is parsed whole", () => {
		let cases = [
			// Cut after the list; cut short where `2.` now goes on with it.
			["1. a\n\nb\n\nmore", "1. a\n\n2."],
			// The finished copy says something else after the part already cut.
			["Intro.\n\n# Head\n\nBody", "Intro.\n\n- item\n- two"],
			// Cut short inside the part being written.
			["One.\n\nTwo.\n\nThree and four", "One.\n\nTwo.\n\nThr"],
			// Cut short, or written on, right where a part was cut.
			["One.\n\nTwo.\nThree more", "One."],
			["One.\n\nTwo.\nThree more", "One. More words on the same paragraph."],
			["One.\n\nTwo\nThree more", "One.\n==="],
			["One.\n\nTwo\nThree more", "One.\n> 1)"],
			["- a\n\nTwo\nThree more", "- a\n- b"],
			["a | b\n\nTwo\nThree more", "a | b\n-- | --\n1 | 2"],
			["1. a\n\nTwo\nThree more", "1. a\n\n   continuation"],
		];
		for (let [first, then] of cases) {
			for (let streaming of [true, false]) {
				let blocks = new StreamedBlocks();
				for (let end = 1; end <= first!.length; end++) streamed(first!.slice(0, end), blocks);
				expect(streamed(then!, blocks, streaming), JSON.stringify(then)).toBe(
					whole(then!, streaming),
				);
			}
		}
	});

	test(
		"over random streams cut short, rewritten, finished and edited, every text draws as one parse of it",
		() => {
			for (let seed = 1; seed <= 60; seed++) {
				let next = random(seed);
				let target = reply(next, 6 + Math.floor(next() * 6));
				let blocks = new StreamedBlocks();
				let text = "";
				let streaming = true;
				for (let step = 0; step < 120; step++) {
					let roll = next();
					if (roll < 0.7 && text.length < target.length) {
						text = target.slice(0, text.length + 1 + Math.floor(next() * 8));
					} else if (roll < 0.8) {
						text = text.slice(0, Math.floor(next() * text.length));
					} else if (roll < 0.9 && text.length) {
						let at = Math.floor(next() * text.length);
						text = text.slice(0, at) + pick(next, ["x", "\n", "- ", "#", "2. ", "`"])
							+ text.slice(at + 1);
					} else {
						streaming = !streaming;
					}
					expect(streamed(text, blocks, streaming), JSON.stringify(text)).toBe(
						whole(text, streaming),
					);
				}
			}
		},
		120_000,
	);

	test("a definition or a picture that arrives after parts were cut draws the whole text as one", () => {
		let next = random(11);
		check(
			"Use [the bounds].\n\n- one\n- two\n\nMore.\n\n[the bounds]: https://example.com/b",
			next,
			3,
		);
		check(
			"First.\n\nSecond.\n\n![a](https://example.com/a.png)\n\n![b](https://example.com/b.png)",
			next,
			3,
		);
	});

	test("a definition or a picture anywhere draws the whole text as one", () => {
		expect(splittable("[a]\n\n[a]: https://example.com")).toBe(false);
		expect(splittable("one\n\n![a](https://example.com/a.png)")).toBe(false);
		expect(splittable("one\n\ntwo")).toBe(true);
	});
});
