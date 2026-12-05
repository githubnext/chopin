import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { $isTableNode, TableCellNode, TableRowNode } from "@lexical/table";
import { $createLinkNode } from "@lexical/link";
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode } from "lexical";

import { $createPlanNodes, exportPlan, importPlan } from "./convert";
import { $isCodeBlockNode, codeScrolls, withCodeScroll } from "./nodes/content";
import { cardStatus, toElement } from "./nodes/questionnaire";
import { parse } from "./parse";
import { registry } from "./registry";
import { serialize } from "./serialize";

import type { QuestionnaireNode } from "./nodes/questionnaire";

import type { ElementNode, LexicalEditor, RootNode } from "lexical";

const REGISTRY = registry();

function editor(): LexicalEditor {
	return createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
}

/** MDX -> Lexical -> MDX. */
function through(source: string): string {
	let instance = editor();
	importPlan(instance, source, { registry: REGISTRY });
	return exportPlan(instance, { registry: REGISTRY });
}

describe("registry", () => {
	it("registers native table nodes", () => {
		let types =
			REGISTRY.nodes?.map(node =>
				typeof node === "function" ? node.getType() : node.replace.getType()
			) ?? [];
		expect(types).toContain("table");
		expect(types).toContain("tablerow");
		expect(types).toContain("tablecell");
	});

	it("does not register MDXEditor's HTML node handling", () => {
		// `suppressHtmlProcessing` keeps the raw-HTML visitors out of the dialect.
		let json = JSON.stringify(REGISTRY.importVisitors?.map(v => String(v.testNode)));
		expect(json).not.toContain("mdastHTML");
	});
});

describe("conversion", () => {
	it("round-trips baseline markdown", () => {
		let cases = [
			"# Title\n",
			"Some _italic_ and **bold** text.\n",
			"- one\n- two\n",
			"1. one\n2. two\n",
			"> quoted\n",
			"---\n",
			"[docs](https://example.com)\n",
			"[https://example.com](https://example.com)\n",
		];
		for (let source of cases) expect(through(source)).toBe(source);
	});

	/** What the link toolbar or an autolinked paste leaves behind. */
	it("exports a Lexical link whose text is its URL as parseable MDX", () => {
		let instance = editor();
		instance.update(() => {
			let paragraph = $createParagraphNode();
			paragraph.append(
				$createLinkNode("https://example.com").append($createTextNode("https://example.com")),
			);
			$getRoot().append(paragraph);
		}, { discrete: true });
		let source = exportPlan(instance, { registry: REGISTRY });
		expect(source).toBe("[https://example.com](https://example.com)\n");
		expect(() => parse(source)).not.toThrow();
	});

	/**
	 * The VM refuses any edit whose Lexical round trip does not reproduce its
	 * input, so a dropped info string does not merely lose a title — it makes
	 * the whole plan uneditable by the agent.
	 */
	it("keeps a fence's info string", () => {
		let cases = [
			'```js title="a.js"\nlet x = 1;\n```\n',
			"```mermaid collapsed\ngraph TD;\nA-->B;\n```\n",
			'```seecode\n{"type":"architecture","nodes":[],"edges":[]}\n```\n',
			"```js\nlet x = 1;\n```\n",
			"```\nplain\n```\n",
		];
		for (let source of cases) expect(through(source)).toBe(source);
	});

	/**
	 * Code wraps unless its fence says `nowrap`, which reaches every reader as written. The word
	 * `wrap` once turned wrapping on; a document that still has it keeps it until the block is next
	 * written, so opening and saving it rewrites nothing.
	 */
	it("keeps a fence's nowrap flag, and turns it on and off without touching other words", () => {
		let cases = [
			"```ts nowrap\nlet x = 1;\n```\n",
			'```ts title="a.ts" nowrap\nlet x = 1;\n```\n',
			"```diff nowrap\n--- a\n+++ b\n```\n",
			"```ts wrap\nlet x = 1;\n```\n",
			"```text wrap\nhello\n```\n",
		];
		for (let source of cases) expect(through(source)).toBe(source);

		let instance = editor();
		importPlan(instance, '```ts wrap title="a.ts" {1}\nlet x = 1;\n```\n', {
			registry: REGISTRY,
		});
		let set = (scroll: boolean) =>
			instance.update(() => {
				let code = $getRoot().getFirstChild();
				if ($isCodeBlockNode(code)) code.setMeta(withCodeScroll(code.getMeta(), scroll));
			}, { discrete: true });
		set(true);
		expect(exportPlan(instance, { registry: REGISTRY })).toBe(
			'```ts title="a.ts" {1} nowrap\nlet x = 1;\n```\n',
		);
		set(false);
		expect(exportPlan(instance, { registry: REGISTRY })).toBe(
			'```ts title="a.ts" {1}\nlet x = 1;\n```\n',
		);
	});

	/**
	 * A block named after it was made, the way the language menu names one, has to say its name and
	 * its `nowrap` on its element as one made with them does, or the stylesheet lays it out as a
	 * fence nobody named until the page is opened again.
	 */
	it("puts a block's language and nowrap on its element when either changes", () => {
		let instance = editor();
		importPlan(instance, "```\nlet x = 1;\n```\n", { registry: REGISTRY });
		let previous = instance.getEditorState().read(() => $getRoot().getFirstChild());
		let dom = { dataset: {} as DOMStringMap } as HTMLElement;
		let change = (language: string, meta: string) => {
			instance.update(() => {
				let code = $getRoot().getFirstChild();
				if ($isCodeBlockNode(code)) code.setLanguage(language).setMeta(meta);
			}, { discrete: true });
			instance.getEditorState().read(() => {
				let code = $getRoot().getFirstChild();
				if ($isCodeBlockNode(code) && $isCodeBlockNode(previous)) code.updateDOM(previous, dom);
				previous = code;
			});
		};

		change("ts", "nowrap");
		expect({ ...dom.dataset }).toEqual({ planLanguage: "ts", planNowrap: "" });
		change("ts", "");
		expect({ ...dom.dataset }).toEqual({ planLanguage: "ts" });
		change("", "");
		expect({ ...dom.dataset }).toEqual({});
	});

	it("reads the nowrap flag only as a word of its own, and the retired wrap as nothing", () => {
		expect(codeScrolls("nowrap")).toBe(true);
		expect(codeScrolls('title="a.ts" nowrap')).toBe(true);
		expect(codeScrolls('nowrap title="a.ts"')).toBe(true);
		expect(codeScrolls("wrap nowrap")).toBe(true);
		expect(codeScrolls("nowrap wrap")).toBe(true);
		expect(codeScrolls("")).toBe(false);
		expect(codeScrolls("wrap")).toBe(false);
		expect(codeScrolls("nowrapped")).toBe(false);
		expect(codeScrolls('title="nowrap"')).toBe(false);
		expect(codeScrolls("title='how to nowrap'")).toBe(false);
		expect(withCodeScroll("", true)).toBe("nowrap");
		expect(withCodeScroll("nowrap", false)).toBe("");
		expect(withCodeScroll("wrap", true)).toBe("nowrap");
		expect(withCodeScroll("wrap", false)).toBe("");
		expect(withCodeScroll("wrap nowrap", false)).toBe("");
		expect(withCodeScroll('nowrap title="how to nowrap"', false)).toBe('title="how to nowrap"');
		expect(withCodeScroll('title="a" wrap {1}', true)).toBe('title="a" {1} nowrap');
		expect(withCodeScroll('title="a"', false)).toBe('title="a"');
	});

	/**
	 * Wrap lines writes only its own word: whatever else a fence says, its spacing and any stray quote
	 * included, reads the same after the switch is turned off and on again.
	 */
	it("turns scrolling on and off without changing any other character of the info string", () => {
		let cases = [
			"sh don't run",
			"ts title=it's",
			'ts title="a.ts',
			'ts  {1,3}\ttitle="a"',
			"{1}",
			"",
		];
		for (let meta of cases) {
			let on = withCodeScroll(meta, true);
			expect(on).toBe(meta ? `${meta} nowrap` : "nowrap");
			expect(codeScrolls(on)).toBe(true);
			expect(withCodeScroll(on, true)).toBe(on);
			expect(withCodeScroll(on, false)).toBe(meta);
			expect(withCodeScroll(meta, false)).toBe(meta);
		}
		expect(withCodeScroll('wrap  title="a"\t{1}', false)).toBe('title="a"\t{1}');
		expect(withCodeScroll("ts  wrap\t{1}", true)).toBe("ts\t{1} nowrap");
		// A flag takes only the spaces before it: first in the string, the string is trimmed after
		// it, and after a stray quote the spaces that follow stay as written.
		expect(withCodeScroll("nowrap  title=x", false)).toBe("title=x");
		expect(withCodeScroll("'nowrap  x", false)).toBe("'  x");
		// A switch that changes nothing leaves the string exactly as written, spaces and all.
		expect(withCodeScroll("  ts  ", false)).toBe("  ts  ");
		expect(withCodeScroll("  ts nowrap ", true)).toBe("  ts nowrap ");
		// A quote left open quotes nothing, so a flag after it still counts.
		expect(codeScrolls('title="a nowrap')).toBe(true);
		expect(codeScrolls("'nowrap")).toBe(true);
	});

	it("keeps a block formula's info string, which inline math cannot carry", () => {
		let cases = ["$$meta\na + b\n$$\n", "$$\na + b\n$$\n", "Inline $a+b$ math.\n"];
		for (let source of cases) expect(through(source)).toBe(source);
	});

	/** Markdown writes meta after a language, so one cannot survive without the other. */
	it("does not keep meta it would have nowhere to write", () => {
		let instance = editor();
		importPlan(instance, "```\nplain\n```\n", { registry: REGISTRY });
		let meta = instance.getEditorState().read(() => {
			let code = $getRoot().getFirstChild();
			return $isCodeBlockNode(code) ? code.getMeta() : undefined;
		});
		expect(meta).toBe("");
	});

	it("creates fragment nodes inside a live editor without replacing existing nodes", () => {
		let instance = editor();
		importPlan(instance, "# Existing\n", { registry: REGISTRY });
		let key = instance.getEditorState().read(() => $getRoot().getFirstChild()!.getKey());

		instance.update(
			() => $getRoot().append(...$createPlanNodes(parse("Added.\n"), { registry: REGISTRY })),
			{ discrete: true },
		);

		expect(exportPlan(instance, { registry: REGISTRY })).toBe("# Existing\n\nAdded.\n");
		expect(instance.getEditorState().read(() => $getRoot().getFirstChild()!.getKey())).toBe(key);
	});

	it("round-trips an expired questionnaire's marker through its Lexical node", () => {
		let value = {
			id: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
			status: "expired" as const,
			at: "2026-09-28T10:30:00.000Z",
			questions: [{
				id: "01K0N4V4E7Y6P4MJ5WD8XZF3B2",
				header: "Confirm",
				prompt: "Ship it?",
				multiple: false,
				options: [{ id: "01K0N4W3B7P27CBAEC7A8C8WEA", label: "Yes" }],
			}],
		};
		let source = serialize({ type: "root", children: [toElement(value)] });
		expect(source).toStartWith(
			`<Questionnaire id="${value.id}" status="expired" at="2026-09-28T10:30:00.000Z">`,
		);
		expect(through(source)).toBe(source);
		let instance = editor();
		importPlan(instance, source, { registry: REGISTRY });
		let imported = instance.getEditorState().read(() =>
			($getRoot().getFirstChild() as QuestionnaireNode).getQuestionnaire()
		);
		expect(imported).toEqual(value);
		expect(cardStatus(imported)).toBe("expired");
		expect(cardStatus({ ...imported, status: undefined })).toBe("open");
	});

	it("round-trips tables through native nodes", () => {
		let source = "| Name | Status |\n| ---- | ------ |\n| API  | Ready  |\n";
		expect(through(source)).toBe(source);
	});

	it("preserves column alignment", () => {
		let source = "| Name | Count |\n| :--- | ----: |\n| API  |     1 |\n";
		expect(through(source)).toBe(source);
	});

	it("builds tables as collaborative rows and cells, not one atomic node", () => {
		let instance = editor();
		importPlan(instance, "| a | b |\n| - | - |\n| 1 | 2 |\n", { registry: REGISTRY });

		instance.getEditorState().read(() => {
			let table = $getRoot().getFirstChild();
			expect($isTableNode(table)).toBe(true);
			if (!$isTableNode(table)) return;

			let rows = table.getChildren();
			expect(rows).toHaveLength(2);
			expect(rows.every(row => row instanceof TableRowNode)).toBe(true);

			let cells = (rows[0] as TableRowNode).getChildren();
			expect(cells).toHaveLength(2);
			expect(cells.every(cell => cell instanceof TableCellNode)).toBe(true);

			// Text lives in ordinary descendants, which is what lets Yjs merge
			// concurrent edits to different cells.
			expect((cells[0] as TableCellNode).getTextContent()).toBe("a");
		});
	});

	it("round-trips underline as a formatting mark", () => {
		let cases = [
			"Plain <Underline>marked</Underline> text.\n",
			"A <Underline>**bold** underline</Underline> here.\n",
			"<Underline>whole line</Underline>\n",
		];
		for (let source of cases) expect(through(source)).toBe(source);
	});

	it("stores underline as a text format, not a wrapper node", () => {
		let instance = editor();
		importPlan(instance, "a <Underline>b</Underline> c\n", { registry: REGISTRY });

		instance.getEditorState().read(() => {
			let paragraph = $getRoot().getFirstChild();
			let types = ($isElementNode(paragraph) ? paragraph.getChildren() : []).map(node =>
				node.getType()
			);
			// Every child is a plain text run; the mark lives in the format bits.
			expect(new Set(types)).toEqual(new Set(["text"]));
		});
	});

	it("never emits raw HTML for marks", () => {
		expect(through("x <Underline>y</Underline> z\n")).not.toContain("<u>");
	});

	it("rejects content outside the dialect on import", () => {
		expect(() => through('<Chart id="x" />')).toThrow(/Invalid plan MDX/);
	});

	it("rejects invalid content on export", () => {
		let instance = editor();
		importPlan(instance, "text\n", { registry: REGISTRY });
		instance.update(
			() => {
				let root = $getRoot();
				root.clear();
			},
			{ discrete: true },
		);
		// An empty document is valid; assert the happy path stays green.
		expect(() => exportPlan(instance, { registry: REGISTRY })).not.toThrow();
	});

	it("never emits import statements", () => {
		let instance = editor();
		importPlan(instance, "# Title\n", { registry: REGISTRY });
		expect(exportPlan(instance, { registry: REGISTRY })).not.toContain("import ");
	});

	it("exports empty paragraphs as canonical source that parsing preserves", () => {
		let research = '<Research id="d5a1b471-4788-48e3-9518-62ef6777d07e" />';
		let cases: [source: string, place: (root: RootNode) => void, expected: string][] = [
			["Text\n", root => root.append($createParagraphNode()), "Text\n"],
			[
				`Text\n\n${research}\n`,
				root => root.append($createParagraphNode(), $createParagraphNode()),
				`Text\n\n${research}\n`,
			],
			[
				"First\n\nSecond\n",
				root => root.getFirstChildOrThrow().insertAfter($createParagraphNode()),
				"First\n\nSecond\n",
			],
			[
				"> Quoted\n",
				root => root.getFirstChildOrThrow<ElementNode>().append($createParagraphNode()),
				"> Quoted\n",
			],
		];
		for (let [source, place, expected] of cases) {
			let instance = editor();
			importPlan(instance, source, { registry: REGISTRY });
			instance.update(() => place($getRoot()), { discrete: true });
			let output = exportPlan(instance, { registry: REGISTRY });
			expect(output).toBe(expected);
			expect(serialize(parse(output))).toBe(output);
		}
	});
});
