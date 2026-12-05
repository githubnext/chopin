import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$isElementNode,
	$nodesOfType,
} from "lexical";

import { exportPlan, importPlan } from "../convert";
import { parse } from "../parse";
import { registry } from "../registry";
import { serialize } from "../serialize";
import { validate } from "../validate";
import { $createColumnNode, $createColumnsNode } from "./columns";
import { $createCalloutNode, $createTabNode, $createTabsNode } from "./containers";
import { $createDetailsNode, $isDetailsNode, DetailsNode } from "./details";
import { SAVED_BEFORE_CAPTIONS } from "./figure.test-fixtures";

import type { LexicalEditor } from "lexical";
import type { Nodes, Root, RootContent } from "mdast";

const REGISTRY = registry();
const ID = "01K0N4W3B7P27CBAEC7A8C8WEA";

function editor(): LexicalEditor {
	return createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
}

function through(source: string): string {
	let instance = editor();
	importPlan(instance, source, { registry: REGISTRY });
	return exportPlan(instance, { registry: REGISTRY });
}

function codes(source: string): string[] {
	let result = validate(parse(source));
	return result.ok ? [] : result.issues.map(issue => issue.code);
}

/** What a tree says, without where its nodes were or how the parser annotated them. */
function shape(node: Nodes): unknown {
	let kept: Record<string, unknown> = { type: node.type };
	for (let key of ["value", "url", "alt", "lang", "name", "depth", "ordered"] as const) {
		let value = (node as unknown as Record<string, unknown>)[key];
		if (value !== undefined && value !== null) kept[key] = value;
	}
	if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
		kept.attributes = node.attributes.map(attribute =>
			attribute.type === "mdxJsxAttribute" ? [attribute.name, attribute.value] : attribute.type
		);
	}
	if ("children" in node) {
		let merged: Nodes[] = [];
		for (let child of node.children as Nodes[]) {
			let previous = merged.at(-1);
			if (previous?.type === "text" && child.type === "text") {
				merged[merged.length - 1] = { ...previous, value: previous.value + child.value };
			} else merged.push(child);
		}
		kept.children = merged.map(shape);
	}
	return kept;
}

const GHERKIN = "```gherkin\n@test @proved @spot_customer_list_gets_403\n"
	+ "Scenario: a customer calling the list handler gets 403 and no statement runs\n"
	+ "  Given a customer\n  When they list promotions\n  Then they get 403\n```";

describe("a disclosure's source", () => {
	it("is stored indented, as agents write it with blank lines, inside a callout", () => {
		let written =
			`<Callout id="${ID}" type="note" title="Invariant: a customer gets 403" fold="1">\n\n`
			+ '<Details summary="Scenario: a customer calling the list handler gets 403 and no statement runs">\n\n'
			+ `${GHERKIN}\n\n</Details>\n\n</Callout>\n`;
		let stored =
			`<Callout id="${ID}" type="note" title="Invariant: a customer gets 403" fold="1">\n`
			+ '  <Details summary="Scenario: a customer calling the list handler gets 403 and no statement runs">\n'
			+ GHERKIN.split("\n").map(line => `    ${line}`.trimEnd()).join("\n").replace(
				/^ {4}(?=\S)/gm,
				"    ",
			)
			+ "\n  </Details>\n</Callout>\n";

		expect(codes(written)).toEqual([]);
		expect(through(written)).toBe(stored);
		expect(through(stored)).toBe(stored);
		expect(serialize(parse(stored))).toBe(stored);
	});

	it("keeps a summary's quotes, braces, angle brackets, backslashes and backticks as text", () => {
		let summary = `He said "x" & {y} <z> \\ \`code\` 'q'`;
		let tree: Root = {
			type: "root",
			children: [{
				type: "mdxJsxFlowElement",
				name: "Details",
				attributes: [{ type: "mdxJsxAttribute", name: "summary", value: summary }],
				children: [{ type: "paragraph", children: [{ type: "text", value: "Body." }] }],
			} as RootContent],
		};
		let stored = serialize(tree);
		expect(codes(stored)).toEqual([]);
		expect(shape(parse(stored))).toEqual(shape(tree));
		expect(through(stored)).toBe(stored);
	});

	it("holds what a callout holds: a figure, a list, a table, a fence and a heading", () => {
		let stored = '<Details summary="Everything">\n'
			+ "  #### A heading\n\n"
			+ "  <Figure>\n    ![a](https://example.com/a.png)\n\n    <Caption>Cap.</Caption>\n  </Figure>\n\n"
			+ "  - a list\n\n"
			+ "  | a | b |\n  | - | - |\n  | 1 | 2 |\n\n"
			+ "  ```ts\n  let x = 1;\n  ```\n"
			+ "</Details>\n";
		expect(codes(stored)).toEqual([]);
		expect(through(stored)).toBe(stored);
	});

	it("may have no summary, and may be empty", () => {
		for (
			let stored of ["<Details>\n  No summary.\n</Details>\n", '<Details summary="Empty" />\n']
		) {
			expect(codes(stored)).toEqual([]);
			expect(through(stored)).toBe(stored);
		}
	});

	it("may sit in a callout, a column or a tab", () => {
		let details = (indent: string) =>
			`${indent}<Details summary="Inside">\n${indent}  Body.\n${indent}</Details>\n`;
		for (
			let stored of [
				`<Callout id="${ID}" type="note">\n${details("  ")}</Callout>\n`,
				`<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">\n${details("    ")}  </Column>\n\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">\n    Text.\n  </Column>\n</Columns>\n`,
				`<Tabs id="01K0N4W3B7P27CBAEC7A8C8WEE">\n`
				+ `  <Tab id="01K0N4W3B7P27CBAEC7A8C8WEF" label="One">\n${
					details("    ")
				}  </Tab>\n</Tabs>\n`,
			]
		) {
			expect(codes(stored)).toEqual([]);
			expect(through(stored)).toBe(stored);
		}
	});

	it("is one disclosure node holding its blocks, with its summary in node state", () => {
		let instance = editor();
		importPlan(instance, '<Details summary="Open me">\n\nOne.\n\nTwo.\n\n</Details>\n', {
			registry: REGISTRY,
		});
		instance.getEditorState().read(() => {
			let details = $getRoot().getFirstChild();
			expect($isDetailsNode(details)).toBe(true);
			if (!$isDetailsNode(details)) return;
			expect(details.getSummary()).toBe("Open me");
			expect(details.getChildren().map(node => node.getType())).toEqual(["paragraph", "paragraph"]);
			expect(details.exportJSON()).toMatchObject({ planSummary: "Open me" });
		});
	});
});

describe("a disclosure the dialect refuses", () => {
	const CASES: [string, string, string[]][] = [
		[
			"one inside another",
			'<Details summary="a">\n\n<Details summary="b">\n\nx\n\n</Details>\n\n</Details>\n',
			["bad-details-placement", "bad-nesting"],
		],
		["one in a list", '- item\n\n  <Details summary="a">\n\n  x\n\n  </Details>\n', [
			"bad-details-placement",
		]],
		["one in a quote", '> <Details summary="a">\n>\n> x\n>\n> </Details>\n', [
			"bad-details-placement",
		]],
		[
			"a callout in one",
			`<Details summary="a">\n\n<Callout id="${ID}" type="note">\n\nx\n\n</Callout>\n\n</Details>\n`,
			["bad-nesting"],
		],
		[
			"a summary past its limit",
			`<Details summary="${"x".repeat(201)}">\n\nx\n\n</Details>\n`,
			["attribute-too-long"],
		],
		["a summary of two lines", '<Details summary="one\ntwo">\n\nx\n\n</Details>\n', [
			"details-summary-lines",
		]],
		["an empty summary", '<Details summary="">\n\nx\n\n</Details>\n', ["empty-attribute"]],
		["an open attribute", '<Details summary="a" open="true">\n\nx\n\n</Details>\n', [
			"unknown-attribute",
		]],
		["an id", `<Details id="${ID}" summary="a">\n\nx\n\n</Details>\n`, ["unknown-attribute"]],
		[
			"one in a figure",
			'<Figure>\n\n<Details summary="a">\n\nx\n\n</Details>\n\n<Caption>c</Caption>\n\n</Figure>\n',
			["bad-details-placement", "bad-figure-content", "bad-nesting"],
		],
	];

	for (let [name, source, expected] of CASES) {
		it(`refuses ${name}`, () => {
			expect(codes(source).toSorted()).toEqual(expected.toSorted());
		});
	}

	it("takes a summary of exactly 200 characters, and says plainly what is wrong with more", () => {
		expect(codes(`<Details summary="${"x".repeat(200)}">\n\nx\n\n</Details>\n`)).toEqual([]);
		let refused = validate(parse(`<Details summary="${"x".repeat(201)}">\n\nx\n\n</Details>\n`));
		expect(refused.ok ? [] : refused.issues.map(issue => issue.message)).toEqual([
			"`Details.summary` exceeds 200 characters",
		]);
	});
});

describe("documents saved before disclosures", () => {
	it("load and save unchanged, with no disclosure in them", () => {
		for (let saved of SAVED_BEFORE_CAPTIONS) {
			let instance = editor();
			importPlan(instance, saved, { registry: REGISTRY });
			expect(exportPlan(instance, { registry: REGISTRY })).toBe(saved);
			instance.getEditorState().read(() => expect($nodesOfType(DetailsNode)).toEqual([]));
		}
	});
});

/** A small seeded generator, so a failure names the document that caused it. */
function random(seed: number) {
	let state = seed >>> 0;
	let next = () => {
		state = (state + 0x6D2B79F5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	let int = (n: number) => Math.floor(next() * n);
	let pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
	return { int, pick, next };
}

type Random = ReturnType<typeof random>;

const SUMMARY_WORDS = [
	"Scenario:",
	"a",
	"customer",
	"gets",
	"403",
	'"quoted"',
	"it's",
	"&",
	"&amp;",
	"<tag>",
	"{x}",
	"\\",
	"`code`",
	"*b*",
	"_i_",
	"[l](u)",
	"→",
	"ünï",
	"|",
	"#",
];

function summary(r: Random): string {
	let words = Array.from({ length: 1 + r.int(12) }, () => r.pick(SUMMARY_WORDS));
	return words.join(" ").slice(0, 200);
}

function words(r: Random): string {
	return Array.from({ length: 1 + r.int(4) }, () => r.pick(["cart", "p1", "admin", "list", "ok"]))
		.join(" ");
}

function block(r: Random): RootContent {
	let kind = r.int(6);
	if (kind === 0) {
		return {
			type: "code",
			lang: r.pick(["gherkin", "rust", "mermaid"]),
			meta: null,
			value: `@test @proved\nScenario: ${words(r)}\n  Given ${words(r)}`,
		};
	}
	if (kind === 1) {
		return {
			type: "mdxJsxFlowElement",
			name: "Figure",
			attributes: [],
			children: [
				{
					type: "paragraph",
					children: [{ type: "image", url: "https://example.com/a.png", alt: words(r) }],
				},
				{
					type: "paragraph",
					children: [{
						type: "mdxJsxTextElement",
						name: "Caption",
						attributes: [],
						children: [{ type: "text", value: words(r) }],
					} as never],
				},
			],
		} as RootContent;
	}
	if (kind === 2) {
		return {
			type: "list",
			ordered: false,
			spread: false,
			children: [{
				type: "listItem",
				spread: false,
				children: [{ type: "paragraph", children: [{ type: "text", value: words(r) }] }],
			}],
		};
	}
	if (kind === 3) {
		return { type: "heading", depth: 4, children: [{ type: "text", value: words(r) }] };
	}
	return { type: "paragraph", children: [{ type: "text", value: words(r) }] };
}

/** Blocks in a row; two lists side by side are one list in the editor, so one becomes prose. */
function blocks(r: Random, make: () => RootContent): RootContent[] {
	let out: RootContent[] = [];
	for (let index = 0; index < 1 + r.int(3); index++) {
		let next = make();
		if (next.type === "list" && out.at(-1)?.type === "list") {
			next = { type: "paragraph", children: [{ type: "text", value: words(r) }] };
		}
		out.push(next);
	}
	return out;
}

function details(r: Random): RootContent {
	let text = summary(r);
	return {
		type: "mdxJsxFlowElement",
		name: "Details",
		attributes: r.next() < 0.1 ? [] : [{ type: "mdxJsxAttribute", name: "summary", value: text }],
		children: blocks(r, () => block(r)),
	} as RootContent;
}

let ids = 0;
function id(): string {
	ids++;
	return "01K0N4W3B7P27CBAEC7A8C8W" + String(ids).padStart(2, "0");
}

function host(r: Random, kids: RootContent[]): RootContent[] {
	let attribute = (name: string, value: string) => ({ type: "mdxJsxAttribute", name, value });
	let kind = r.int(4);
	if (kind === 0) {
		return [{
			type: "mdxJsxFlowElement",
			name: "Callout",
			attributes: [
				attribute("id", id()),
				attribute("type", "note"),
				attribute("title", words(r)),
				attribute("fold", "1"),
			],
			children: kids,
		} as RootContent];
	}
	if (kind === 1) {
		return [{
			type: "mdxJsxFlowElement",
			name: "Columns",
			attributes: [attribute("id", id())],
			children: [
				{
					type: "mdxJsxFlowElement",
					name: "Column",
					attributes: [attribute("id", id())],
					children: kids,
				},
				{
					type: "mdxJsxFlowElement",
					name: "Column",
					attributes: [attribute("id", id())],
					children: [{ type: "paragraph", children: [{ type: "text", value: "Other." }] }],
				},
			],
		} as RootContent];
	}
	if (kind === 2) {
		return [{
			type: "mdxJsxFlowElement",
			name: "Tabs",
			attributes: [attribute("id", id())],
			children: [{
				type: "mdxJsxFlowElement",
				name: "Tab",
				attributes: [attribute("id", id()), attribute("label", "One")],
				children: kids,
			}],
		} as RootContent];
	}
	return kids;
}

function document(seed: number): Root {
	ids = 0;
	let r = random(seed);
	let children: RootContent[] = [];
	for (let index = 0; index < 1 + r.int(3); index++) {
		let kids = blocks(r, () => r.next() < 0.7 ? details(r) : block(r));
		let placed = host(r, kids);
		if (placed[0]?.type === "list" && children.at(-1)?.type === "list") continue;
		children.push(...placed);
	}
	return { type: "root", children };
}

describe("disclosures, over generated documents", () => {
	it("store what was written and save byte for byte the same through the editor", () => {
		for (let seed = 1; seed <= 250; seed++) {
			let tree = document(seed);
			let stored = serialize(tree);
			let read = parse(stored);
			let context = `seed ${seed}:\n${stored}`;

			expect(validate(read), context).toEqual({ ok: true });
			expect(shape(read), context).toEqual(shape(tree));
			expect(serialize(read), context).toBe(stored);
			expect(through(stored), context).toBe(stored);
		}
	});
});

/** What a person or an agent can do to a disclosure in the editor, in one step. */
const EDITS: ((details: DetailsNode, r: Random) => void)[] = [
	(details, r) => void details.setSummary(`${summary(r)}\nwith a line break`),
	details => void details.setSummary("   "),
	details => void details.clear(),
	(details, r) => details.append($createTextNode(`inline ${r.int(9)}`)),
	(details, r) => {
		details.append(
			$createCalloutNode(id(), "note").append(
				$createParagraphNode().append($createTextNode(`called out ${r.int(9)}`)),
			),
		);
	},
	(details, r) => {
		details.append(
			$createColumnsNode(id()).append(
				$createColumnNode(id()).append(
					$createParagraphNode().append($createTextNode(`left ${r.int(9)}`)),
				),
				$createColumnNode(id()).append(
					$createParagraphNode().append($createTextNode(`right ${r.int(9)}`)),
				),
			),
		);
	},
	(details, r) => {
		details.append(
			$createTabsNode(id()).append(
				$createTabNode(id(), "Tab").append(
					$createParagraphNode().append($createTextNode(`tabbed ${r.int(9)}`)),
				),
			),
		);
	},
	(details, r) => {
		details.append(
			$createDetailsNode(`inner ${r.int(9)}`).append(
				$createParagraphNode().append($createTextNode(`nested ${r.int(9)}`)),
			),
		);
	},
	(details, r) =>
		details.append($createParagraphNode().append($createTextNode(`more ${r.int(9)}`))),
];

describe("a disclosure edited out of shape", () => {
	it("still exports as valid source, losing no text, and loads back the same", () => {
		for (let seed = 1; seed <= 150; seed++) {
			let r = random(seed * 7919);
			let instance = editor();
			importPlan(instance, serialize(document(seed)), { registry: REGISTRY });
			for (let step = 0; step < 3; step++) {
				let edit = r.int(EDITS.length);
				instance.update(() => {
					let all = $nodesOfType(DetailsNode).filter(node => node.isAttached());
					if (all.length > 0) EDITS[edit]!(r.pick(all), r);
				}, { discrete: true });

				let context = `seed ${seed}, step ${step}, edit ${edit}`;
				let out = "";
				expect(() => {
					out = exportPlan(instance, { registry: REGISTRY });
				}, context).not.toThrow();
				let texts = instance.getEditorState().read(() =>
					$getRoot().getAllTextNodes().map(node => node.getTextContent().trim()).filter(Boolean)
				);
				let written = JSON.stringify(parse(out));
				for (let text of texts) {
					expect(written, `${context}\n${out}`).toContain(JSON.stringify(text).slice(1, -1));
				}
				expect(through(out), `${context}\n${out}`).toBe(out);
			}
		}
	});

	it("writes a callout or a disclosure put inside one after it", () => {
		let instance = editor();
		importPlan(instance, '<Details summary="Outer">\n\nKept.\n\n</Details>\n', {
			registry: REGISTRY,
		});
		instance.update(() => {
			let outer = $getRoot().getFirstChild();
			if (!$isElementNode(outer)) return;
			outer.append(
				$createDetailsNode("Inner").append(
					$createParagraphNode().append($createTextNode("Nested.")),
				),
			);
		}, { discrete: true });
		expect(exportPlan(instance, { registry: REGISTRY })).toBe(
			'<Details summary="Outer">\n  Kept.\n</Details>\n\n<Details summary="Inner">\n  Nested.\n</Details>\n',
		);
	});

	it("writes what a disclosure in a callout may not hold after the callout, and columns at the top", () => {
		let instance = editor();
		importPlan(
			instance,
			`<Callout id="${ID}" type="note">\n  <Details summary="Steps">\n    Kept.\n  </Details>\n\n  After.\n</Callout>\n`,
			{ registry: REGISTRY },
		);
		instance.update(() => {
			$nodesOfType(DetailsNode)[0]!.append(
				$createCalloutNode("01K0N4W3B7P27CBAEC7A8C8WEB", "tip").append(
					$createParagraphNode().append($createTextNode("Called out.")),
				),
				$createColumnsNode("01K0N4W3B7P27CBAEC7A8C8WEC").append(
					$createColumnNode("01K0N4W3B7P27CBAEC7A8C8WED").append(
						$createParagraphNode().append($createTextNode("Left.")),
					),
					$createColumnNode("01K0N4W3B7P27CBAEC7A8C8WEE").append(
						$createParagraphNode().append($createTextNode("Right.")),
					),
				),
			);
		}, { discrete: true });
		expect(exportPlan(instance, { registry: REGISTRY })).toBe(
			`<Callout id="${ID}" type="note">\n  <Details summary="Steps">\n    Kept.\n  </Details>\n\n  After.\n</Callout>\n\n`
				+ `<Callout id="01K0N4W3B7P27CBAEC7A8C8WEB" type="tip">\n  Called out.\n</Callout>\n\n`
				+ `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEC">\n  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">\n    Left.\n  </Column>\n\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEE">\n    Right.\n  </Column>\n</Columns>\n`,
		);
	});
});
