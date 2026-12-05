import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import {
	$createLineBreakNode,
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$isElementNode,
	$isParagraphNode,
	$nodesOfType,
} from "lexical";

import { exportPlan, importPlan } from "../convert";
import { CAPTION, FIGURE } from "../figure";
import { parse } from "../parse";
import { registry } from "../registry";
import { serialize } from "../serialize";
import { validate } from "../validate";
import { $createCodeBlockNode, $isCodeBlockNode, $isImageNode, ImageNode } from "./content";
import {
	$createFigureCaptionNode,
	$isFigureCaptionNode,
	$isFigureNode,
	FigureCaptionNode,
	FigureNode,
} from "./figure";
import { SAVED_BEFORE_CAPTIONS } from "./figure.test-fixtures";

import type { LexicalEditor, LexicalNode } from "lexical";
import type { Nodes, Parent, Root, RootContent } from "mdast";

const REGISTRY = registry();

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

/** Every caption is the last paragraph of exactly one figure, which shows exactly one thing. */
function captionsBound(root: Root): boolean {
	let bound = true;
	let visit = (node: Nodes, parent: Nodes | undefined, grandparent: Nodes | undefined) => {
		if (node.type === "mdxJsxTextElement" && node.name === CAPTION) {
			let figure = grandparent;
			let kids = figure && "children" in figure
				? (figure.children as Nodes[]).filter(child =>
					child.type !== "text" || child.value.trim() !== ""
				)
				: [];
			bound &&= figure?.type === "mdxJsxFlowElement" && figure.name === FIGURE
				&& parent?.type === "paragraph" && parent.children.length === 1
				&& kids.length === 2 && kids[1] === parent;
		}
		for (let child of "children" in node ? node.children as Nodes[] : []) {
			visit(child, node, parent);
		}
	};
	visit(root, undefined, undefined);
	return bound;
}

describe("a figure's source", () => {
	it("is stored indented inside its figure, as agents write it with blank lines", () => {
		let written = "<Figure>\n\n![The cart](https://example.com/cart.png)\n\n"
			+ "<Caption>The cart keeps one line per product.</Caption>\n\n</Figure>\n";
		let stored = "<Figure>\n  ![The cart](https://example.com/cart.png)\n\n"
			+ "  <Caption>The cart keeps one line per product.</Caption>\n</Figure>\n";

		expect(codes(written)).toEqual([]);
		expect(through(written)).toBe(stored);
		expect(through(stored)).toBe(stored);
		expect(serialize(parse(stored))).toBe(stored);
	});

	it("captions a diagram fence, keeping its source and info string", () => {
		let written = "<Figure>\n\n```mermaid wrap\ngraph LR\n  A --> B\n```\n\n"
			+ "<Caption>A request goes from A to B.</Caption>\n\n</Figure>\n";
		let stored = "<Figure>\n  ```mermaid wrap\n  graph LR\n    A --> B\n  ```\n\n"
			+ "  <Caption>A request goes from A to B.</Caption>\n</Figure>\n";

		expect(through(written)).toBe(stored);
		let fence = parse(stored).children[0] as Parent;
		expect(fence.children[0]).toMatchObject({
			type: "code",
			lang: "mermaid",
			meta: "wrap",
			value: "graph LR\n  A --> B",
		});
	});

	it("captions a sized image and keeps its width", () => {
		let stored = '<Figure>\n  <Image src="https://example.com/a.png" alt="A" width="320" />\n\n'
			+ "  <Caption>Sized.</Caption>\n</Figure>\n";
		expect(through(stored)).toBe(stored);
	});

	it("keeps a caption's code, emphasis, links, underline and math", () => {
		let stored = "<Figure>\n  ![a](https://example.com/a.png)\n\n"
			+ "  <Caption>`PromotionsHost::run` sends _only_ the **named** SQL to "
			+ "[SQLite](https://sqlite.org), <Underline>once</Underline>, in $O(1)$ \\< 2 steps.</Caption>\n"
			+ "</Figure>\n";
		expect(codes(stored)).toEqual([]);
		expect(through(stored)).toBe(stored);
		let caption = ((parse(stored).children[0] as Parent).children[1] as Parent).children[0];
		expect(shape(caption as Nodes)).toEqual({
			type: "mdxJsxTextElement",
			name: "Caption",
			attributes: [],
			children: [
				{ type: "inlineCode", value: "PromotionsHost::run" },
				{ type: "text", value: " sends " },
				{ type: "emphasis", children: [{ type: "text", value: "only" }] },
				{ type: "text", value: " the " },
				{ type: "strong", children: [{ type: "text", value: "named" }] },
				{ type: "text", value: " SQL to " },
				{
					type: "link",
					url: "https://sqlite.org",
					children: [{ type: "text", value: "SQLite" }],
				},
				{ type: "text", value: ", " },
				{
					type: "mdxJsxTextElement",
					name: "Underline",
					attributes: [],
					children: [{ type: "text", value: "once" }],
				},
				{ type: "text", value: ", in " },
				{ type: "inlineMath", value: "O(1)" },
				{ type: "text", value: " < 2 steps." },
			],
		});
	});

	it("may sit in a callout, a column or a tab", () => {
		let figure = (indent: string) =>
			`${indent}<Figure>\n${indent}  ![a](https://example.com/a.png)\n\n`
			+ `${indent}  <Caption>Inside.</Caption>\n${indent}</Figure>\n`;
		let callout = `<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note">\n${
			figure("  ")
		}</Callout>\n`;
		let columns = `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
			+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">\n${figure("    ")}  </Column>\n\n`
			+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">\n    Text.\n  </Column>\n</Columns>\n`;
		let tabs = `<Tabs id="01K0N4W3B7P27CBAEC7A8C8WEE">\n`
			+ `  <Tab id="01K0N4W3B7P27CBAEC7A8C8WEF" label="One">\n${figure("    ")}  </Tab>\n</Tabs>\n`;

		for (let stored of [callout, columns, tabs]) {
			expect(codes(stored)).toEqual([]);
			expect(through(stored)).toBe(stored);
		}
	});

	it("is one figure node holding the image paragraph or fence, then the caption", () => {
		let instance = editor();
		importPlan(
			instance,
			"<Figure>\n\n![a](https://example.com/a.png)\n\n<Caption>One `x`.</Caption>\n\n</Figure>\n\n"
				+ "<Figure>\n\n```seecode\n{}\n```\n\n<Caption>Two.</Caption>\n\n</Figure>\n",
			{ registry: REGISTRY },
		);
		instance.getEditorState().read(() => {
			let [first, second] = $getRoot().getChildren();
			expect($isFigureNode(first) && $isFigureNode(second)).toBe(true);
			if (!$isFigureNode(first) || !$isFigureNode(second)) return;
			let [paragraph, caption] = first.getChildren();
			expect($isParagraphNode(paragraph) && $isImageNode(paragraph.getFirstChild())).toBe(true);
			expect($isFigureCaptionNode(caption)).toBe(true);
			expect(caption?.getTextContent()).toBe("One x.");
			expect($isCodeBlockNode(second.getFirstChild())).toBe(true);
			expect(second.getChildren().map(node => node.getType())).toEqual([
				"plan-code",
				"plan-figure-caption",
			]);
		});
	});
});

describe("a figure the dialect refuses", () => {
	const IMAGE = "![a](https://example.com/a.png)";
	const CASES: [string, string, string[]][] = [
		["no caption", `<Figure>\n\n${IMAGE}\n\n</Figure>\n`, ["missing-caption"]],
		["a caption with no figure", "<Caption>Loose.</Caption>\n", ["bad-parent"]],
		[
			"a caption on the image's line",
			`<Figure>\n${IMAGE}\n<Caption>x</Caption>\n</Figure>\n`,
			["caption-not-alone"],
		],
		[
			"a caption written as a block",
			`<Figure>\n\n${IMAGE}\n\n<Caption>\nx\n</Caption>\n\n</Figure>\n`,
			["caption-not-alone"],
		],
		[
			"an empty caption",
			`<Figure>\n\n${IMAGE}\n\n<Caption> </Caption>\n\n</Figure>\n`,
			["empty-caption"],
		],
		[
			"a caption before the figure",
			`<Figure>\n\n<Caption>x</Caption>\n\n${IMAGE}\n\n</Figure>\n`,
			["caption-not-alone"],
		],
		[
			"two captions",
			`<Figure>\n\n${IMAGE}\n\n<Caption>x</Caption>\n\n<Caption>y</Caption>\n\n</Figure>\n`,
			["caption-not-alone"],
		],
		[
			"prose for a figure",
			"<Figure>\n\nText.\n\n<Caption>x</Caption>\n\n</Figure>\n",
			["bad-figure-content"],
		],
		[
			"an image beside text",
			`<Figure>\n\n${IMAGE} and text\n\n<Caption>x</Caption>\n\n</Figure>\n`,
			["bad-figure-content"],
		],
		[
			"two images",
			`<Figure>\n\n${IMAGE}\n\n${IMAGE}\n\n<Caption>x</Caption>\n\n</Figure>\n`,
			["extra-figure-content"],
		],
		["nothing to caption", "<Figure>\n\n<Caption>x</Caption>\n\n</Figure>\n", ["missing-figure"]],
		[
			"a figure in a figure",
			`<Figure>\n\n<Figure>\n\n${IMAGE}\n\n<Caption>x</Caption>\n\n</Figure>\n\n`
			+ "<Caption>y</Caption>\n\n</Figure>\n",
			["bad-figure-content", "bad-nesting", "bad-figure-placement"],
		],
		[
			"a figure in a list",
			`- item\n\n  <Figure>\n\n  ${IMAGE}\n\n  <Caption>x</Caption>\n\n  </Figure>\n`,
			["bad-figure-placement"],
		],
		[
			"a figure in a quote",
			`> <Figure>\n>\n> ${IMAGE}\n>\n> <Caption>x</Caption>\n>\n> </Figure>\n`,
			["bad-figure-placement"],
		],
		[
			"an id",
			`<Figure id="01K0N4W3B7P27CBAEC7A8C8WEA">\n\n${IMAGE}\n\n<Caption>x</Caption>\n\n</Figure>\n`,
			["unknown-attribute"],
		],
		[
			"a caption attribute",
			`<Figure>\n\n${IMAGE}\n\n<Caption text="x">x</Caption>\n\n</Figure>\n`,
			["unknown-attribute"],
		],
		[
			"a caption past its limit",
			`<Figure>\n\n${IMAGE}\n\n<Caption>${"x".repeat(1_001)}</Caption>\n\n</Figure>\n`,
			["caption-too-long"],
		],
	];

	for (let [name, source, expected] of CASES) {
		it(`refuses ${name}`, () => {
			expect(codes(source).toSorted()).toEqual(expected.toSorted());
		});
	}

	it("says what to write, in words about figures", () => {
		let result = validate(parse(`<Figure>\n${IMAGE}\n<Caption>x</Caption>\n</Figure>\n`));
		expect(result.ok ? [] : result.issues.map(issue => issue.message)).toEqual([
			"Write `<Caption>…</Caption>` on its own line, after a blank line, as the last paragraph of its `Figure`",
		]);
	});
});

describe("documents saved before captions", () => {
	it("load and save unchanged, with no figure in them", () => {
		for (let saved of SAVED_BEFORE_CAPTIONS) {
			expect(validate(parse(saved))).toEqual({ ok: true });
			let instance = editor();
			importPlan(instance, saved, { registry: REGISTRY });
			expect(exportPlan(instance, { registry: REGISTRY })).toBe(saved);
			instance.getEditorState().read(() => {
				expect($nodesOfType(FigureNode)).toEqual([]);
				expect($nodesOfType(FigureCaptionNode)).toEqual([]);
			});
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

const WORDS = [
	"cart",
	"p1",
	"204",
	"admin",
	"<",
	">",
	"{x}",
	"a*b",
	"_c_",
	"[d]",
	"e`f",
	"&amp;",
	"|",
	"#",
	"\\",
	"→",
	"ünïcode",
	"SQL;",
	"-",
	"1.",
];

function words(r: Random, count = 1 + r.int(4)): string {
	return Array.from({ length: count }, () => r.pick(WORDS)).join(" ");
}

function plainWords(r: Random): string {
	return Array.from({ length: 1 + r.int(3) }, () => r.pick(["cart", "p1", "admin", "list"])).join(
		" ",
	);
}

function captionContent(r: Random): RootContent[] {
	let pieces: RootContent[] = [];
	let count = 1 + r.int(4);
	for (let index = 0; index < count; index++) {
		if (index > 0) pieces.push({ type: "text", value: " " });
		let kind = r.int(8);
		if (kind === 0) pieces.push({ type: "inlineCode", value: plainWords(r) });
		else if (kind === 1) {
			pieces.push({ type: "emphasis", children: [{ type: "text", value: plainWords(r) }] });
		} else if (kind === 2) {
			pieces.push({ type: "strong", children: [{ type: "text", value: plainWords(r) }] });
		} else if (kind === 3) {
			pieces.push({
				type: "link",
				url: "https://example.com/" + r.int(100),
				children: [{ type: "text", value: plainWords(r) }],
			});
		} else if (kind === 4) {
			pieces.push({
				type: "mdxJsxTextElement",
				name: "Underline",
				attributes: [],
				children: [{ type: "text", value: plainWords(r) }],
			} as RootContent);
		} else pieces.push({ type: "text", value: words(r) });
	}
	return pieces;
}

function figureBody(r: Random): RootContent {
	let kind = r.int(6);
	if (kind === 0) {
		return {
			type: "paragraph",
			children: [{
				type: "image",
				url: `https://example.com/${r.int(1000)}.png`,
				alt: plainWords(r),
			}],
		};
	}
	if (kind === 1) {
		return {
			type: "mdxJsxFlowElement",
			name: "Image",
			attributes: [
				{ type: "mdxJsxAttribute", name: "src", value: `https://example.com/${r.int(1000)}.png` },
				{ type: "mdxJsxAttribute", name: "alt", value: plainWords(r) },
				{ type: "mdxJsxAttribute", name: "width", value: String(1 + r.int(800)) },
			],
			children: [],
		} as RootContent;
	}
	let lang = r.pick(["mermaid", "seecode", "wireframe", "ts", "diff"]);
	let value = Array.from({ length: 1 + r.int(3) }, () => "  ".repeat(r.int(2)) + words(r)).join(
		"\n",
	);
	return { type: "code", lang, meta: r.next() < 0.2 ? "wrap" : null, value };
}

function figure(r: Random): RootContent {
	return {
		type: "mdxJsxFlowElement",
		name: FIGURE,
		attributes: [],
		children: [
			figureBody(r),
			{
				type: "paragraph",
				children: [{
					type: "mdxJsxTextElement",
					name: CAPTION,
					attributes: [],
					children: captionContent(r),
				} as RootContent as never],
			},
		],
	} as RootContent;
}

let ids = 0;
function id(): string {
	ids++;
	return "01K0N4W3B7P27CBAEC7A8C8W" + String(ids).padStart(2, "0").replace(/[ILOU]/g, "A");
}

function blocks(r: Random): RootContent[] {
	return Array.from({ length: 1 + r.int(3) }, () =>
		r.next() < 0.6
			? figure(r)
			: { type: "paragraph", children: [{ type: "text", value: plainWords(r) }] } as RootContent);
}

function container(r: Random, kids: RootContent[]): RootContent {
	let attribute = (name: string, value: string) => ({ type: "mdxJsxAttribute", name, value });
	let kind = r.int(4);
	if (kind === 0) {
		return {
			type: "mdxJsxFlowElement",
			name: "Callout",
			attributes: [attribute("id", id()), attribute("type", "note")],
			children: kids,
		} as RootContent;
	}
	if (kind === 1) {
		return {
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
		} as RootContent;
	}
	if (kind === 2) {
		return {
			type: "mdxJsxFlowElement",
			name: "Tabs",
			attributes: [attribute("id", id())],
			children: [{
				type: "mdxJsxFlowElement",
				name: "Tab",
				attributes: [attribute("id", id()), attribute("label", "One")],
				children: kids,
			}],
		} as RootContent;
	}
	return kids[0]!;
}

function document(seed: number): Root {
	ids = 0;
	let r = random(seed);
	let children: RootContent[] = [];
	for (let index = 0; index < 1 + r.int(3); index++) {
		let kids = blocks(r);
		let wrapped = container(r, kids);
		if (wrapped === kids[0]) children.push(...kids);
		else children.push(wrapped);
	}
	return { type: "root", children };
}

describe("figures, over generated documents", () => {
	it("store what was written, bind each caption to one figure, and save unchanged", () => {
		for (let seed = 1; seed <= 250; seed++) {
			let tree = document(seed);
			let stored = serialize(tree);
			let read = parse(stored);
			let context = `seed ${seed}:\n${stored}`;

			expect(validate(read), context).toEqual({ ok: true });
			expect(shape(read), context).toEqual(shape(tree));
			expect(captionsBound(read), context).toBe(true);
			expect(serialize(read), context).toBe(stored);
			expect(through(stored), context).toBe(stored);
		}
	});
});

/** Every bit of text and every image in the editor, which an export may not lose. */
function $held(): { texts: string[]; images: number } {
	return {
		texts: $getRoot().getAllTextNodes().map(node => node.getTextContent().trim()).filter(Boolean),
		images: $nodesOfType(ImageNode).length,
	};
}

function written(root: Root): { text: string; images: number } {
	let text: string[] = [];
	let images = 0;
	let visit = (node: Nodes) => {
		if (node.type === "image") images++;
		if (
			(node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement")
			&& node.name === "Image"
		) {
			images++;
		}
		if ("value" in node && typeof node.value === "string") text.push(node.value);
		for (let child of "children" in node ? node.children as Nodes[] : []) visit(child);
	};
	visit(root);
	return { text: text.join("\n"), images };
}

/** What a person or an agent can do to a figure in the editor, in one step. */
const EDITS: ((figure: FigureNode, r: Random) => void)[] = [
	(figure, r) => {
		let body = figure.getFirstChild();
		if ($isElementNode(body)) body.append($createTextNode(` typed ${r.int(100)}`));
	},
	figure => {
		for (let image of $nodesOfType(ImageNode)) if (figure.isParentOf(image)) image.remove();
	},
	figure => {
		for (let caption of figure.getChildren()) if ($isFigureCaptionNode(caption)) caption.clear();
	},
	figure => {
		let caption = figure.getChildren().find($isFigureCaptionNode);
		caption?.clear().append($createTextNode("   "), $createLineBreakNode());
	},
	(figure, r) => {
		let paragraph = $createParagraphNode().append($createTextNode(`inserted ${r.int(100)}`));
		figure.getFirstChild()?.insertAfter(paragraph);
	},
	(figure, r) => {
		figure.append($createParagraphNode().append($createTextNode(`after ${r.int(100)}`)));
	},
	figure => {
		figure.getChildren().find($isFigureCaptionNode)?.remove();
	},
	figure => {
		figure.getFirstChild()?.remove();
	},
	(figure, r) => {
		figure.append($createFigureCaptionNode().append($createTextNode(`second ${r.int(100)}`)));
	},
	(figure, r) => {
		let body = figure.getFirstChild();
		if ($isCodeBlockNode(body)) body.setLanguage(r.pick(["ts", "mermaid", ""]));
	},
	(figure, r) => {
		figure.getChildren().find($isFigureCaptionNode)?.append($createTextNode(` more ${r.int(9)}`));
	},
	(figure, r) => {
		figure.getFirstChild()?.replace($createCodeBlockNode("mermaid", `graph ${r.int(9)}`));
	},
	figure => {
		let caption = figure.getChildren().find($isFigureCaptionNode);
		let image = $nodesOfType(ImageNode).find(node => !figure.isParentOf(node));
		if (caption && image) caption.append(image);
	},
];

describe("a figure edited out of shape", () => {
	it("still exports as valid source, losing no text or image, and loads back the same", () => {
		for (let seed = 1; seed <= 150; seed++) {
			let r = random(seed * 7919);
			let instance = editor();
			importPlan(instance, serialize(document(seed)), { registry: REGISTRY });
			for (let step = 0; step < 4; step++) {
				let edit = r.int(EDITS.length);
				instance.update(() => {
					let figures = $nodesOfType(FigureNode).filter(node => node.isAttached());
					if (figures.length > 0) EDITS[edit]!(r.pick(figures), r);
				}, { discrete: true });

				let context = `seed ${seed}, step ${step}, edit ${edit}`;
				let out = "";
				expect(() => {
					out = exportPlan(instance, { registry: REGISTRY });
				}, context).not.toThrow();
				let held = instance.getEditorState().read($held);
				let saved = written(parse(out));
				expect(saved.images, `${context}\n${out}`).toBe(held.images);
				for (let text of held.texts) expect(saved.text, `${context}\n${out}`).toContain(text);
				expect(through(out), `${context}\n${out}`).toBe(out);
			}
		}
	});
});

function nodesOf(editorInstance: LexicalEditor): LexicalNode[] {
	return editorInstance.getEditorState().read(() => $getRoot().getChildren());
}

describe("an empty caption", () => {
	it("is no figure yet: only what it would caption is saved", () => {
		let instance = editor();
		importPlan(
			instance,
			"<Figure>\n\n![a](https://example.com/a.png)\n\n<Caption>x</Caption>\n\n</Figure>\n",
			{ registry: REGISTRY },
		);
		instance.update(() => {
			$nodesOfType(FigureCaptionNode)[0]!.clear();
		}, { discrete: true });
		expect(exportPlan(instance, { registry: REGISTRY })).toBe("![a](https://example.com/a.png)\n");
		expect(nodesOf(instance)).toHaveLength(1);
	});
});
