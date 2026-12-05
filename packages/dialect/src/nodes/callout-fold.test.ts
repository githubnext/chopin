import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$getState,
	$nodesOfType,
	$setState,
} from "lexical";

import { exportPlan, importPlan } from "../convert";
import { parse } from "../parse";
import { registry } from "../registry";
import { serialize } from "../serialize";
import { validate } from "../validate";
import { calloutFoldState } from "./callout-fold";
import { $createDetailsNode } from "./details";
import { CalloutNode } from "./containers";
import { SAVED_BEFORE_CAPTIONS } from "./figure.test-fixtures";

import type { LexicalEditor } from "lexical";
import type { Root, RootContent } from "mdast";

const REGISTRY = registry();
const ID = "01K0N4W3B7P27CBAEC7A8C8WEA";

function editor(source: string): LexicalEditor {
	let instance = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	importPlan(instance, source, { registry: REGISTRY });
	return instance;
}

function through(source: string): string {
	return exportPlan(editor(source), { registry: REGISTRY });
}

function messages(source: string): string[] {
	let result = validate(parse(source));
	return result.ok ? [] : result.issues.map(issue => issue.message);
}

/** An invariant as a plan writes it: its statement the title, its specification and model inside. */
const CARD =
	`<Callout id="${ID}" type="note" title="Invariant: only an admin can list promotions" fold="0">
  <Details summary="Scenario: a customer calling the list handler gets 403 and no statement runs">
    \`\`\`gherkin
    @test @proved @spot_customer_list_gets_403
    Scenario: a customer calling the list handler gets 403 and no statement runs
      Given a customer
    \`\`\`
  </Details>

  <Figure>
    ![The model](https://example.com/model.png)

    <Caption>The model's states and the steps between them.</Caption>
  </Figure>
</Callout>
`;

describe("a callout folded to its title", () => {
	it('is written fold="0" and saved byte for byte, with a disclosure and a figure in it', () => {
		expect(validate(parse(CARD))).toEqual({ ok: true });
		expect(through(CARD)).toBe(CARD);
		expect(serialize(parse(CARD))).toBe(CARD);
	});

	it("keeps 0 in node state, apart from a callout that never folds", () => {
		let folded = editor(CARD);
		folded.getEditorState().read(() => {
			expect($getState($nodesOfType(CalloutNode)[0]!, calloutFoldState)).toBe(0);
		});
		let plain = editor(`<Callout id="${ID}" type="note">\n  Text.\n</Callout>\n`);
		plain.getEditorState().read(() => {
			expect($getState($nodesOfType(CalloutNode)[0]!, calloutFoldState)).toBeNull();
		});
	});

	it("loads and saves documents written before it unchanged", () => {
		for (let saved of SAVED_BEFORE_CAPTIONS) expect(through(saved)).toBe(saved);
		let one =
			`<Callout id="${ID}" type="tip" title="Result" fold="1">\n  Lead.\n\n  - detail\n</Callout>\n`;
		expect(through(one)).toBe(one);
	});

	it("is refused past 3 or below 0, or as anything but a whole number, saying what fold takes", () => {
		for (let fold of ["-1", "4", "all", "01", "1.5", "", " 0"]) {
			expect(messages(CARD.replace('fold="0"', `fold="${fold}"`)), fold).toEqual([
				"`Callout.fold` must be an integer from 0 to 3",
			]);
		}
	});

	it("is set to each of 0 to 3 and removed in node state, and saved and loaded as it is set", () => {
		let instance = editor(`<Callout id="${ID}" type="note" title="T">\n  Text.\n</Callout>\n`);
		let set = (fold: number | null) => {
			instance.update(() => {
				$setState($nodesOfType(CalloutNode)[0]!, calloutFoldState, fold);
			}, { discrete: true });
			return exportPlan(instance, { registry: REGISTRY });
		};
		for (let fold of [0, 1, 2, 3]) {
			let saved =
				`<Callout id="${ID}" type="note" title="T" fold="${fold}">\n  Text.\n</Callout>\n`;
			expect(set(fold)).toBe(saved);
			expect(through(saved)).toBe(saved);
		}
		expect(set(null)).toBe(`<Callout id="${ID}" type="note" title="T">\n  Text.\n</Callout>\n`);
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

function words(r: Random): string {
	return Array.from({ length: 1 + r.int(4) }, () => r.pick(["cart", "p1", "admin", "list", "ok"]))
		.join(" ");
}

function text(r: Random): RootContent {
	return { type: "paragraph", children: [{ type: "text", value: words(r) }] };
}

function flow(name: string, attributes: [string, string][], children: RootContent[]): RootContent {
	return {
		type: "mdxJsxFlowElement",
		name,
		attributes: attributes.map(([key, value]) => ({ type: "mdxJsxAttribute", name: key, value })),
		children,
	} as RootContent;
}

/** What a card holds: prose, a fence, a disclosure, a figure. */
function block(r: Random): RootContent {
	let kind = r.int(4);
	if (kind === 0) {
		return { type: "code", lang: "gherkin", meta: null, value: `Scenario: ${words(r)}` };
	}
	if (kind === 1) {
		return flow("Details", [["summary", words(r)]], [{
			type: "code",
			lang: "rust",
			meta: null,
			value: `fn ${words(r).replace(/ /g, "_")}() {}`,
		}]);
	}
	if (kind === 2) {
		return flow("Figure", [], [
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
		]);
	}
	return text(r);
}

let ids = 0;
function id(): string {
	ids++;
	return "01K0N4W3B7P27CBAEC7A8C8W" + String(ids).padStart(2, "0");
}

const FOLDS = [undefined, "0", "1", "2", "3"] as const;

function document(seed: number): Root {
	ids = 0;
	let r = random(seed);
	let children: RootContent[] = [];
	for (let index = 0; index < 1 + r.int(4); index++) {
		let fold = r.pick(FOLDS);
		let attributes: [string, string][] = [["id", id()], ["type", r.pick(["note", "tip"])]];
		if (r.next() < 0.8) attributes.push(["title", `Invariant: ${words(r)}`]);
		if (fold !== undefined) attributes.push(["fold", fold]);
		children.push(
			flow("Callout", attributes, Array.from({ length: 1 + r.int(4) }, () => block(r))),
		);
		if (r.next() < 0.5) children.push(text(r));
	}
	return { type: "root", children };
}

describe("callouts folded every way, over generated documents", () => {
	it("store what was written and save byte for byte the same through the editor", () => {
		for (let seed = 1; seed <= 250; seed++) {
			let stored = serialize(document(seed));
			expect(validate(parse(stored)), `seed ${seed}\n${stored}`).toEqual({ ok: true });
			expect(through(stored), `seed ${seed}`).toBe(stored);
		}
	});

	it("still export valid source after edits to their fold and blocks, and load back the same", () => {
		let edits: ((callout: CalloutNode, r: Random) => void)[] = [
			(callout, r) => void $setState(callout, calloutFoldState, r.pick([null, 0, 1, 2, 3])),
			callout => void callout.clear(),
			(callout, r) => callout.append($createParagraphNode().append($createTextNode(words(r)))),
			(callout, r) =>
				callout.append(
					$createDetailsNode(words(r)).append(
						$createParagraphNode().append($createTextNode(words(r))),
					),
				),
			callout => callout.getFirstChild()?.remove(),
		];
		for (let seed = 1; seed <= 150; seed++) {
			let r = random(seed * 7919);
			let instance = editor(serialize(document(seed)));
			for (let step = 0; step < 3; step++) {
				let edit = r.int(edits.length);
				instance.update(() => {
					let callouts = $nodesOfType(CalloutNode).filter(node => node.isAttached());
					if (callouts.length > 0) edits[edit]!(r.pick(callouts), r);
				}, { discrete: true });
				let context = `seed ${seed}, step ${step}, edit ${edit}`;
				let out = "";
				expect(() => {
					out = exportPlan(instance, { registry: REGISTRY });
				}, context).not.toThrow();
				let texts = instance.getEditorState().read(() =>
					$getRoot().getAllTextNodes().map(node => node.getTextContent().trim()).filter(Boolean)
				);
				for (let line of texts) expect(out, `${context}\n${out}`).toContain(line);
				expect(through(out), `${context}\n${out}`).toBe(out);
			}
		}
	});
});
