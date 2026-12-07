import { expect, it } from "bun:test";
import { disableAutoLink$ } from "@mdxeditor/editor";
import { Realm } from "@mdxeditor/gurx";
import { createHeadlessEditor } from "@lexical/headless";
import { $createAutoLinkNode, $isAutoLinkNode, registerAutoLink } from "@lexical/link";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$getSelection,
	$isRangeSelection,
} from "lexical";

import { address, registerLinkDetection } from "./link-detection";

import type { AutoLinkNode } from "@lexical/link";
import { plugins, registry } from "./registry";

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

type Span = [text: string, format: "" | "bold" | "italic", link?: string];

/**
 * What an editor shows once `spans` are written as one paragraph with the caret at `caret` (a span
 * and an offset in it): each text node, linked or bold or italic, and where the caret is.
 */
function shown(spans: Span[], caret: [number, number], detection = registerLinkDetection) {
	let linking = editor(detection);
	linking.update(() => {
		let nodes = spans.map(([text, format]) => {
			let node = $createTextNode(text);
			return format ? node.toggleFormat(format) : node;
		});
		$getRoot().append($createParagraphNode().append(...nodes));
		nodes[caret[0]]!.select(caret[1], caret[1]);
	}, { discrete: true });
	return linking.getEditorState().read(() => {
		let texts = $getRoot().getAllTextNodes();
		let nodes = texts.map(node => {
			let parent = node.getParent();
			let format = node.hasFormat("bold") ? "*" : node.hasFormat("italic") ? "_" : "";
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
			spans.push([text, formats[Math.floor(next() * formats.length)]!]);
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
		let link: AutoLinkNode | undefined;
		for (let [text, format, url] of spans) {
			let node = $createTextNode(text);
			if (format) node.toggleFormat(format);
			if (url && link?.getURL() !== url) paragraph.append(link = $createAutoLinkNode(url));
			(url ? link! : paragraph).append(node);
		}
		$getRoot().append(paragraph);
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
