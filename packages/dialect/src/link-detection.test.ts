import { expect, it } from "bun:test";
import * as MDXEditor from "@mdxeditor/editor";
import { disableAutoLink$ } from "@mdxeditor/editor";
import { Realm } from "@mdxeditor/gurx";
import { createHeadlessEditor } from "@lexical/headless";
import {
	$createAutoLinkNode,
	$createLinkNode,
	$isAutoLinkNode,
	registerAutoLink,
} from "@lexical/link";
import {
	$createLineBreakNode,
	$createNodeSelection,
	$createParagraphNode,
	$createRangeSelection,
	$createTextNode,
	$getRoot,
	$getSelection,
	$isNodeSelection,
	$isRangeSelection,
	$setSelection,
} from "lexical";

import { address, registerLinkDetection } from "./link-detection";
import { plugins, registry } from "./registry";

import type { AutoLinkNode } from "@lexical/link";
import type { ElementNode, RangeSelection, TextNode } from "lexical";

/**
 * MDXEditor's expressions (`plugins/link/AutoLinkPlugin.js`), which `address` replaces: what they
 * find is what an address is.
 */
const MDXEDITOR_WEB =
	/((https?:\/\/(www\.)?)|(www\.))[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/;
const MDXEDITOR_EMAIL =
	/(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))/;

/**
 * The address MDXEditor's expressions find first by where it is anchored: a web address at its
 * start, an email address at its "@".
 */
function expected(text: string) {
	let web = MDXEDITOR_WEB.exec(text);
	let email = MDXEDITOR_EMAIL.exec(text);
	let webAt = web ? web.index : Infinity;
	let emailAt = email ? email.index + email[1]!.length : Infinity;
	if (web && webAt < emailAt) return { index: web.index, length: web[0].length };
	return email && { index: email.index, length: email[0].length };
}

function found(match: { index: number; length: number } | null) {
	return match && { index: match.index, length: match.length };
}

/** A pseudo-random generator, seeded, so a failure names the text it failed on every run. */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

it("finds the address MDXEditor's expressions find first, in any text without quotes", () => {
	let next = random(1);
	let pieces = [
		"a",
		"b",
		"Z",
		"1",
		"0",
		"-",
		".",
		".",
		"@",
		"@",
		" ",
		",",
		"[",
		"]",
		"(",
		":",
		"/",
		"\n",
		"_",
		"é",
		"www.",
		"http://",
		"https://",
		"cd",
	];
	for (let i = 0; i < 50_000; i++) {
		let text = "";
		let length = Math.floor(next() * 24);
		for (let j = 0; j < length; j++) text += pieces[Math.floor(next() * pieces.length)];
		expect({ text, found: found(address(text)) }).toEqual({ text, found: expected(text) });
	}
	for (
		let text of [
			"write to ana.b@example.com today",
			"a..b@example.com",
			".a@example.com",
			"a.@example.com",
			"x@[10.0.0.1]",
			"x@[10.200.30.4]",
			"x@[10.200.30.40]",
			'"q a@d.ef"xy.zz',
			'"a"b"@c.de',
			'"a\nb"@c.de',
			'"a"@',
			"@example.com",
			"a@example",
			"a@b@example.com",
			"one@a.b, two@c.de",
			"see https://example.com/a?b=c.",
			"or www.example.com",
			"zz.www.abc@x.de",
			"https://x.com/?to=a@b.cd",
		]
	) {
		expect({ text, found: found(address(text)) }).toEqual({ text, found: expected(text) });
	}
});

it("finds the address MDXEditor's expression finds, in any text with two quotes", () => {
	let next = random(3);
	let pieces = ["a", "b", "1", "-", ".", "@", " ", ",", "\n", "cd"];
	for (let i = 0; i < 50_000; i++) {
		let letters: string[] = [];
		for (let length = Math.floor(next() * 20); length > 0; length--) {
			letters.push(pieces[Math.floor(next() * pieces.length)]!);
		}
		for (let quote = 0; quote < 2; quote++) {
			letters.splice(Math.floor(next() * (letters.length + 1)), 0, '"');
		}
		let text = letters.join("");
		expect({ text, found: found(address(text)) }).toEqual({ text, found: expected(text) });
	}
});

it("links an address in quotes from its first quote, one that holds an @ too, and each on its own", () => {
	expect(address('mail "ana b"@example.com now')).toEqual({
		index: 5,
		length: 19,
		text: '"ana b"@example.com',
		url: 'mailto:"ana b"@example.com',
	});
	expect(address('"ana@example.org"@mail.example')?.url).toBe(
		'mailto:"ana@example.org"@mail.example',
	);
	// MDXEditor's expression took both, and the words between, as one address.
	expect(found(address('"a"@x.com or "b"@y.com'))).toEqual({ index: 0, length: 9 });
	// The address's own "@" ends a local part in quotes of at most 64 letters.
	let inside = `"a@b.cd${"_".repeat(58)}"@e.fg`;
	expect(found(address(inside))).toEqual({ index: 0, length: inside.length });
	let past = `"a@b.cd${"_".repeat(59)}"@e.fg`;
	expect(found(address(past))).toEqual({ index: 1, length: 6 });
});

it("turns MDXEditor's own detection off, for its own", () => {
	let realm = new Realm();
	for (let plugin of plugins()) plugin.init?.(realm);
	expect(realm.getValue(disableAutoLink$)).toBe(true);
	// What the root editor subscribes to once built: MDXEditor exports it untyped.
	let { rootEditorSubscriptions$ } = MDXEditor as unknown as {
		rootEditorSubscriptions$: Parameters<typeof realm.getValue>[0];
	};
	expect(realm.getValue(rootEditorSubscriptions$)).toContain(registerLinkDetection);
});

it("links nothing once it is stopped", () => {
	let stopped = editor(created => {
		registerLinkDetection(created)();
		return () => {};
	});
	// Another editor reads its text first, as two editors on one page take turns.
	let other = editor();
	let write = (target: ReturnType<typeof editor>) =>
		target.update(() => {
			$getRoot().append($createParagraphNode().append($createTextNode("mail a@b.cd now")));
		}, { discrete: true });
	write(other);
	write(stopped);
	let linked = (target: ReturnType<typeof editor>) =>
		target.getEditorState().read(() =>
			$getRoot().getAllTextNodes().some(node => $isAutoLinkNode(node.getParent()))
		);
	expect([linked(other), linked(stopped)]).toEqual([true, false]);
	expect(stopped.getEditorState().read(() => $getRoot().getTextContent())).toBe("mail a@b.cd now");
});

it("links nothing at once in a paragraph of more than 512 nodes", () => {
	let linking = editor();
	linking.update(() => {
		let paragraph = $createParagraphNode();
		$getRoot().append(paragraph);
		for (let i = 0; i < 520; i++) append(paragraph, [["z ", i % 2 ? "bold" : "italic"]]);
		paragraph.append($createLineBreakNode());
		append(paragraph, [["a@b.cd x@y.zz", ""]]);
	}, { discrete: true });
	expect(
		linking.getEditorState().read(() =>
			$getRoot().getAllTextNodes().some(node => $isAutoLinkNode(node.getParent()))
		),
	).toBe(false);
});

it("gives a web address without its scheme one", () => {
	expect(address("or www.example.com")?.url).toBe("https://www.example.com");
	expect(address("see https://example.com/a?b=c.")?.url).toBe("https://example.com/a?b=c.");
	expect(address("example.com")).toBeNull();
});

/** A headless editor with link detection as the plan editor has it, or as Lexical's alone. */
function editor(detection = registerLinkDetection) {
	let created = createHeadlessEditor({
		nodes: registry().nodes,
		onError(error) {
			throw error;
		},
	});
	detection(created);
	return created;
}

/** Lexical's detection alone, with `address`: links one address at a time. */
function lexicalAlone(created: ReturnType<typeof createHeadlessEditor>) {
	return registerAutoLink(created, { matchers: [address], changeHandlers: [], excludeParents: [] });
}

/** A piece of text: its format, the link it is in, its style, and whether it is directionless. */
type Span = [
	text: string,
	format: "" | "bold" | "italic",
	link?: string,
	style?: string,
	directionless?: boolean,
];

/** `spans` as nodes in `paragraph`, those of one link together in it. */
function append(paragraph: ElementNode, spans: Span[]): TextNode[] {
	let link: AutoLinkNode | undefined;
	return spans.map(([text, format, url, style, directionless]) => {
		let node = $createTextNode(text);
		if (format) node.toggleFormat(format);
		if (style) node.setStyle(style);
		if (directionless) node.toggleDirectionless();
		if (url && link?.getURL() !== url) paragraph.append(link = $createAutoLinkNode(url));
		(url ? link! : paragraph).append(node);
		return node;
	});
}

/**
 * What an editor shows once `spans` are written as one paragraph with the caret at `caret` (a span
 * and an offset in it): each text node, linked or bold or italic, and where the caret is.
 */
function shown(spans: Span[], caret: [number, number], detection = registerLinkDetection) {
	let linking = editor(detection);
	linking.update(() => {
		let paragraph = $createParagraphNode();
		$getRoot().append(paragraph);
		let nodes = append(paragraph, spans);
		nodes[caret[0]]!.select(caret[1], caret[1]);
	}, { discrete: true });
	return linking.getEditorState().read(() => {
		let texts = $getRoot().getAllTextNodes();
		let nodes = texts.map(node => {
			let parent = node.getParent();
			let format = (node.hasFormat("bold") ? "*" : node.hasFormat("italic") ? "_" : "")
				+ (node.getStyle() ? `{${node.getStyle()}}` : "") + (node.isDirectionless() ? "~" : "");
			return $isAutoLinkNode(parent)
				? `[${node.getTextContent()}${format}](${parent.getURL()})`
				: `${node.getTextContent()}${format}`;
		});
		let selection = $getSelection();
		let point = $isRangeSelection(selection) ? selection.anchor : undefined;
		let at = point
			&& (point.type === "text"
				? `text ${texts.findIndex(node => node.getKey() === point.key)}:${point.offset}`
				: `element ${point.getNode().getType()}:${point.offset}`);
		return { nodes: nodes.join("|"), caret: at };
	});
}

it("links what Lexical's detection alone links, in the nodes it makes, with the caret where it puts it", () => {
	let next = random(2);
	let pieces = [
		"a@b.cd",
		"www.e.fg",
		"x",
		" ",
		", ",
		".",
		";",
		"@",
		'"q@r.st"@u.vw',
		"https://h.ij/k",
		"\n",
		"-",
	];
	// Addresses in quotes across a space, begun in the node before, or ended in the node after.
	// Text after a link, with a separator between them or not.
	for (
		let spans of [
			[["a@b.cd", "", "mailto:a@b.cd"], ["x@y.zz now", ""]],
			[["a@b.cd", "", "mailto:a@b.cd"], [" x@y.zz now", ""]],
		] satisfies Span[][]
	) {
		expect({ spans, shown: shown(spans, [1, 1]) }).toEqual({
			spans,
			shown: shown(spans, [1, 1], lexicalAlone),
		});
	}
	let quoted: Span[][] = [
		[['mail "a', ""], [' b@c.de x"@q.rs now and e@f.gh then', "bold"]],
		[['"q a@b.cd z', ""], ['w"@x.yz now', "bold"]],
	];
	for (let spans of quoted) {
		expect({ spans, shown: shown(spans, [0, 1]) }).toEqual({
			spans,
			shown: shown(spans, [0, 1], lexicalAlone),
		});
	}
	let formats = ["", "", "bold", "italic"] as const;
	for (let i = 0; i < 3_000; i++) {
		let spans: Span[] = [];
		for (let count = 1 + Math.floor(next() * 4); spans.length < count;) {
			let text = "";
			for (let length = 1 + Math.floor(next() * 8); length > 0; length--) {
				text += pieces[Math.floor(next() * pieces.length)];
			}
			let style = next() < 0.2 ? "color: red" : undefined;
			spans.push([
				text,
				formats[Math.floor(next() * formats.length)]!,
				undefined,
				style,
				next() < 0.1,
			]);
		}
		let at = Math.floor(next() * spans.length);
		let caret: [number, number] = [at, Math.floor(next() * (spans[at]![0].length + 1))];
		expect({ spans, caret, shown: shown(spans, caret) }).toEqual({
			spans,
			caret,
			shown: shown(spans, caret, lexicalAlone),
		});
	}
});

/** The links an editor holding `line` as one paragraph makes, and how long it took, in milliseconds. */
function detect(line: string | Span[]): { links: string[]; ms: number } {
	let linking = editor();
	let spans: Span[] = typeof line === "string" ? [[line, ""]] : line;
	let start = performance.now();
	linking.update(() => {
		let paragraph = $createParagraphNode();
		$getRoot().append(paragraph);
		// With the caret in it, as where a person pastes or types.
		append(paragraph, spans).at(-1)!.select();
	}, { discrete: true });
	let ms = performance.now() - start;
	let links = linking.getEditorState().read(() =>
		$getRoot().getAllTextNodes().map(node => node.getParent()).filter($isAutoLinkNode).map(link =>
			link.getURL()
		)
	);
	return { links, ms };
}

it("links an address in quotes that holds an @, and one before a web address", () => {
	expect(detect('mail "ana@example.org"@mail.example now').links).toEqual([
		'mailto:"ana@example.org"@mail.example',
	]);
	expect(detect("mail ana@example.com or see www.example.com").links).toEqual([
		"mailto:ana@example.com",
		"https://www.example.com",
	]);
});

/** Ten times the letters in ten times as long, within what timing varies by, where time that grows with the square of the letters takes a hundred times as long. */
function linear(short: number, long: number): boolean {
	return long < 30 * Math.max(short, 5) && long < 10_000;
}

it("links every address in a paragraph of a hundred", () => {
	expect(detect("a@b.cd www.e.fg ".repeat(50)).links).toHaveLength(100);
});

it(
	"reads a line in time in proportion to its length, linking its first few hundred addresses",
	() => {
		// Each shape as a paragraph of `length` letters, and whether it holds addresses to link: a few
		// hundred, as many in a line ten times as long, or the number given.
		let shapes: Record<string, [(length: number) => Span[], number | "few hundred" | "some"]> = {
			"one long word": [length => [["x".repeat(length), ""]], 0],
			"email addresses": [length => [["a@b.cd ".repeat(length / 10), ""]], "few hundred"],
			"web addresses": [length => [["www.a.bc ".repeat(length / 10), ""]], "few hundred"],
			"both": [length => [["a@b.cd www.e.fg ".repeat(length / 20), ""]], "few hundred"],
			"addresses in quotes": [
				length => [['"a@b.cd"@e.fg '.repeat(length / 20), ""]],
				"few hundred",
			],
			"dotted words": [length => [["ab.".repeat(length / 4), ""]], 0],
			"at signs": [length => [["a@".repeat(length / 2), ""]], 0],
			"a domain with no name": [length => [[`a@${"b1.".repeat(length / 4)}`, ""]], 0],
			"quotes": [length => [['"a"@'.repeat(length / 4), ""]], 0],
			"a web address with no ending": [length => [["www.a".repeat(length / 5), ""]], 1],
			"a scheme and a long word": [length => [[`https://${"x".repeat(length)}`, ""]], 0],
			// Read again from each node in Lexical's detection.
			"formatting with no space": [
				length => Array.from({ length: length / 2 }, (_, i) => ["ab", i % 2 ? "bold" : "italic"]),
				0,
			],
			// A link of more formatting than a paragraph links in: Lexical's detection reads it whole
			// again for each of its nodes.
			// Links of more formatting than a paragraph links in, one after another.
			"links of many formatted pieces": [
				length =>
					Array.from(
						{ length: length / 2 },
						(_, i) =>
							[
								"ab",
								i % 2 ? "bold" : "italic",
								`https://e.fg/${Math.floor(i / 130)}`,
							] satisfies Span,
					),
				0,
			],
			"a link of many formatted pieces": [
				length =>
					Array.from(
						{ length: length / 2 },
						(_, i) => ["ab", i % 2 ? "bold" : "italic", "https://example.com"] satisfies Span,
					),
				0,
			],
			// Quotes beside every space and text after them: no space there is one no address crosses.
			"quotes beside every space, then more text": [
				length => [['" '.repeat(length / 2), ""], ["end", "bold"]],
				0,
			],
			// Addresses in quotes beside each space and text after them: only Lexical's detection links
			// them, and it would link every one in one reading, each costing as many steps as the nodes
			// before it.
			"addresses in quotes, then more text": [
				length => [[' "a@b.cd"@e.fg'.repeat(length / 20), ""], [" end", "bold"]],
				"some",
			],
			// More nodes than a paragraph links addresses in.
			"addresses across formatting": [
				length =>
					Array.from(
						{ length: length / 10 },
						() => [["a", "bold"], ["@b.cd ", ""]] satisfies Span[],
					)
						.flat(),
				0,
			],
		};
		for (let [shape, [make, links]] of Object.entries(shapes)) {
			let short = detect(make(100_000));
			let long = detect(make(1_000_000));
			expect({ shape, linear: linear(short.ms, long.ms) }).toEqual({ shape, linear: true });
			if (links === "few hundred" || links === "some") {
				let [least, most] = links === "some" ? [10, 200] : [200, 400];
				expect({
					shape,
					links: long.links.length,
					within: short.links.length >= least && short.links.length < most,
				}).toEqual({ shape, links: short.links.length, within: true });
			} else {
				expect({ shape, links: [short.links.length, long.links.length] }).toEqual({
					shape,
					links: [links, links],
				});
			}
		}
	},
	300_000,
);

/** A node of a paragraph: text, perhaps in a link detected, a line break, or text in a link written. */
type Piece = Span | "line break" | { written: string; text: string };

/**
 * The links in a paragraph of `pieces` after 140 nodes of other text, or before them if `first`,
 * more than Lexical's detection links in, so only what is linked at once is; after `then`, if given.
 */
function linkedAtOnce(
	pieces: Piece[],
	first = false,
	then?: (last: TextNode) => void,
): string[] {
	let linking = editor();
	linking.update(() => {
		let paragraph = $createParagraphNode();
		$getRoot().append(paragraph);
		let fill = () => {
			for (let i = 0; i < 140; i++) append(paragraph, [["z ", i % 2 ? "bold" : "italic"]]);
			paragraph.append($createLineBreakNode());
		};
		if (!first) fill();
		for (let piece of pieces) {
			if (piece === "line break") paragraph.append($createLineBreakNode());
			else if ("written" in piece) {
				paragraph.append($createLinkNode(piece.written).append($createTextNode(piece.text)));
			} else append(paragraph, [piece]);
		}
		if (first) {
			paragraph.append($createLineBreakNode());
			fill();
		}
	}, { discrete: true });
	// Then, in an edit of its own, a change to the last text written.
	if (then) {
		linking.update(() => {
			let texts = $getRoot().getAllTextNodes();
			then(texts.at(-1)!);
		}, { discrete: true });
	}
	return linking.getEditorState().read(() =>
		$getRoot().getAllTextNodes().map(node => node.getParent()).filter($isAutoLinkNode).map(link =>
			link.getURL().slice("mailto:".length)
		)
	);
}

it("links at once the addresses in a text node no text follows, by Lexical's rules at its ends", () => {
	let addresses: Span = ["a@b.cd x@y.zz e@f.gh", ""];
	// First in the paragraph, or after a line break, a space, or a link that ends in one.
	expect(linkedAtOnce([addresses, "line break"], true)).toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([addresses])).toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([["z ", "bold"], addresses])).toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([["q@r.st ", "", "mailto:q@r.st "], addresses]))
		.toEqual(["q@r.st", "a@b.cd", "x@y.zz", "e@f.gh"]);
	// After a letter, an address there is not linked. Before more text, which Lexical's detection
	// reads on into, none is linked at once.
	expect(linkedAtOnce([["z", "bold"], addresses])).toEqual(["x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([addresses, [" more", "bold"]])).toEqual([]);
	// Before a line break, a link, or nothing, it is.
	expect(linkedAtOnce([addresses, "line break"])).toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([addresses, [" q@r.st", "", "mailto:q@r.st"]]))
		.toEqual(["a@b.cd", "x@y.zz", "e@f.gh", "q@r.st"]);
	// Beside a link someone wrote, by the letter next to it inside.
	expect(linkedAtOnce([{ written: "https://h.ij", text: "see " }, addresses]))
		.toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([{ written: "https://h.ij", text: "see" }, addresses])).toEqual([
		"x@y.zz",
		"e@f.gh",
	]);
	expect(linkedAtOnce([addresses, { written: "https://h.ij", text: " more" }]))
		.toEqual(["a@b.cd", "x@y.zz", "e@f.gh"]);
	expect(linkedAtOnce([addresses, { written: "https://h.ij", text: "more" }])).toEqual([
		"a@b.cd",
		"x@y.zz",
	]);
	// Typed right after a detected link, Lexical's detection decides whether the text belongs to it.
	expect(
		linkedAtOnce(
			[["q@r.st", "", "mailto:q@r.st"], [" ", ""]],
			false,
			typed => typed.setTextContent("x a@b.cd"),
		),
	)
		.toEqual(["q@r.st"]);
});

it("makes each link of more pieces than a paragraph links in text, with the caret where it was", () => {
	/**
	 * Where the caret is after "x ", a link of 200 pieces, " y ", another of 150 and " z" are written
	 * with it put by `caret`.
	 */
	let unwrapped = (caret: (links: AutoLinkNode[], paragraph: ElementNode) => void) => {
		let linking = editor();
		linking.update(() => {
			let paragraph = $createParagraphNode();
			$getRoot().append(paragraph);
			let pieces = (count: number, url: string) =>
				Array.from(
					{ length: count },
					(_, i) => ["ab", i % 2 ? "bold" : "italic", url] satisfies Span,
				);
			append(paragraph, [
				["x ", ""],
				...pieces(200, "https://e.fg"),
				[" y ", ""],
				...pieces(150, "https://h.ij"),
				[" z", ""],
			]);
			caret(
				[paragraph.getChildAtIndex(1), paragraph.getChildAtIndex(3)] as AutoLinkNode[],
				paragraph,
			);
		}, { discrete: true });
		return linking.getEditorState().read(() => {
			let paragraph = $getRoot().getFirstChild() as ElementNode;
			let point = ($getSelection() as RangeSelection).anchor;
			let texts = $getRoot().getAllTextNodes();
			return {
				links: texts.filter(node => $isAutoLinkNode(node.getParent())).length,
				children: paragraph.getChildrenSize(),
				caret: point.type === "text"
					? `text ${texts.findIndex(node => node.getKey() === point.key)}:${point.offset}`
					: `${point.type} ${
						point.getNode() === paragraph ? "paragraph" : point.getNode().getType()
					}:${point.offset}`,
			};
		});
	};
	let at = (key: string, offset: number, type: "text" | "element") => {
		let selection = $createRangeSelection();
		selection.anchor.set(key, offset, type);
		selection.focus.set(key, offset, type);
		$setSelection(selection);
	};
	let unchanged = { links: 0, children: 353 };
	// In a piece of a link: the same piece. On a link: where it was in the paragraph. On the
	// paragraph: as far after the links' pieces as before the links.
	expect(unwrapped(links => at(links[1]!.getChildAtIndex(100)!.getKey(), 1, "text")))
		.toEqual({ ...unchanged, caret: "text 302:1" });
	expect(unwrapped(links => at(links[0]!.getKey(), 5, "element")))
		.toEqual({ ...unchanged, caret: "element paragraph:6" });
	expect(unwrapped(links => at(links[1]!.getKey(), 10, "element")))
		.toEqual({ ...unchanged, caret: "element paragraph:212" });
	expect(unwrapped((_, paragraph) => at(paragraph.getKey(), 2, "element")))
		.toEqual({ ...unchanged, caret: "element paragraph:201" });
	expect(unwrapped((_, paragraph) => at(paragraph.getKey(), 4, "element")))
		.toEqual({ ...unchanged, caret: "element paragraph:352" });
	// Right before the first link, the caret has no pieces before it.
	expect(unwrapped((_, paragraph) => at(paragraph.getKey(), 1, "element")))
		.toEqual({ ...unchanged, caret: "element paragraph:1" });
	// In another paragraph, it stays.
	let elsewhere = editor();
	elsewhere.update(() => {
		let other = $createParagraphNode().append(
			$createTextNode("a"),
			$createTextNode("b").toggleFormat("bold"),
		);
		let paragraph = $createParagraphNode();
		$getRoot().append(other, paragraph);
		append(
			paragraph,
			Array.from({ length: 130 }, (_, i) => ["ab", i % 2 ? "bold" : "italic", "https://e.fg"]),
		);
		at(other.getKey(), 1, "element");
	}, { discrete: true });
	expect(
		elsewhere.getEditorState().read(() => {
			let point = ($getSelection() as RangeSelection).anchor;
			return `${
				point.getNode() === $getRoot().getFirstChild() ? "other" : point.getNode().getType()
			}:${point.offset}`;
		}),
	).toBe("other:1");

	// A selection of nodes elsewhere stays.
	let linking = editor();
	linking.update(() => {
		let other = $createParagraphNode().append($createTextNode("Other."));
		let paragraph = $createParagraphNode();
		$getRoot().append(other, paragraph);
		append(
			paragraph,
			Array.from({ length: 130 }, (_, i) => ["ab", i % 2 ? "bold" : "italic", "https://e.fg"]),
		);
		let selection = $createNodeSelection();
		selection.add(other.getKey());
		$setSelection(selection);
	}, { discrete: true });
	expect(
		linking.getEditorState().read(() => {
			let selection = $getSelection();
			return {
				links: $getRoot().getAllTextNodes().filter(node =>
					$isAutoLinkNode(node.getParent())
				).length,
				selected: $isNodeSelection(selection)
					? selection.getNodes().map(node => node.getTextContent())
					: [],
			};
		}),
	).toEqual({ links: 0, selected: ["Other."] });

	/** A paragraph of a link of 130 pieces and one of 2, then `then`: the links, and what is selected. */
	let written = (then: (big: AutoLinkNode) => void) => {
		let writing = editor();
		writing.update(() => {
			let paragraph = $createParagraphNode();
			$getRoot().append(paragraph);
			append(paragraph, [
				...many("https://e.fg"),
				[" ", ""],
				["a@b", "bold", "mailto:a@b.cd"],
				[".cd", "", "mailto:a@b.cd"],
			]);
			then(paragraph.getFirstChild() as AutoLinkNode);
		}, { discrete: true });
		return writing.getEditorState().read(() => {
			let selection = $getSelection();
			return {
				links: linksIn(),
				selected: selection === null
					? "nothing"
					: $isNodeSelection(selection)
					? `nodes [${selection.getNodes().map(node => node.getType())}]`
					: "a range",
			};
		});
	};
	// Only the link of more pieces is made text: the other, made text, would not be linked again in
	// a paragraph of that many nodes. With nothing selected, nothing is.
	expect(written(() => $setSelection(null)))
		.toEqual({ links: ["mailto:a@b.cd ×2"], selected: "nothing" });
	// With the link selected as a node, the selection loses it, and Lexical drops a selection of no
	// nodes: one left holding the link gone would select nothing, yet text put in it would go nowhere.
	expect(written(big => {
		let selection = $createNodeSelection();
		selection.add(big.getKey());
		$setSelection(selection);
	})).toEqual({ links: ["mailto:a@b.cd ×2"], selected: "nothing" });
});

it("leaves a link of more pieces than a paragraph links in that another person's edit brought, until a piece of it changes", () => {
	let sharing = editor();
	// Lexical's collaboration writes another person's edit with no transforms, as it found it.
	sharing.update(() => {
		let paragraph = $createParagraphNode();
		$getRoot().append(paragraph);
		append(paragraph, [...many("https://e.fg"), [" ", ""], ["a@b.cd", "", "mailto:a@b.cd"]]);
	}, { discrete: true, skipTransforms: true });
	let edit = (change: (texts: TextNode[]) => void) => {
		sharing.update(() => change($getRoot().getAllTextNodes()), { discrete: true });
		return sharing.getEditorState().read(linksIn);
	};
	// A change to the link beside it leaves it.
	expect(edit(texts => texts.at(-1)!.setTextContent("a@b.cde")))
		.toEqual(["https://e.fg ×130", "mailto:a@b.cde ×1"]);
	// A change to one of its pieces, which Lexical's detection would read it whole again for, makes
	// it text.
	expect(edit(texts => texts[0]!.setTextContent("ba"))).toEqual(["mailto:a@b.cde ×1"]);
});

/** A link of 130 pieces to `url`, alternately italic and bold: more than a paragraph links in. */
function many(url: string): Span[] {
	return Array.from({ length: 130 }, (_, i) => ["ab", i % 2 ? "bold" : "italic", url]);
}

/** Each detected link in the editor, read in an update or a read: its address and how many pieces it holds. */
function linksIn(): string[] {
	let links = new Set(
		$getRoot().getAllTextNodes().map(node => node.getParent()).filter($isAutoLinkNode),
	);
	return [...links].map(link => `${link.getURL()} ×${link.getChildrenSize()}`);
}
