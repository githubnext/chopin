import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import { $getRoot, $nodesOfType } from "lexical";
import * as Y from "yjs";

import {
	$createImageNode,
	CalloutNode,
	ColumnsNode,
	DetailsNode,
	exportPlan,
	FigureNode,
	importPlan,
	registry,
} from "@chopin/dialect";

import { $dropBlocks } from "./block-handle";
import { $moveBlock } from "./block-keys";
import { $moveBlocks } from "./block-selection";
import { registerCalloutNormalization } from "./callout-shape";
import { $unwrapColumns } from "./columns";
import { registerDetails } from "./details";

import type { Provider } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";

const REGISTRY = registry();

const FENCE = "```gherkin\n@test @proved\nScenario: a customer gets 403\n```";
const IMAGE = "![The cart](https://example.com/cart.png)";

function indent(text: string, by: string): string {
	return text.replace(/^(?=.)/gm, by);
}

const DISCLOSURE = `<Details summary="Steps &#38; checks">\n${
	indent(`${FENCE}\n\n${IMAGE}`, "  ")
}\n</Details>`;
const FIGURE =
	`<Figure>\n  ${IMAGE}\n\n  <Caption>The cart keeps one line per product.</Caption>\n</Figure>`;
const FOLDED = `<Callout id="01K0N4W3B7P27CBAEC7A8C8WED" type="tip" title="Folded" fold="1">\n`
	+ `  Hidden.\n</Callout>`;

function saved(instance: LexicalEditor): string {
	return exportPlan(instance, { registry: REGISTRY });
}

function change(instance: LexicalEditor, update: () => void): void {
	instance.update(update, { discrete: true });
}

/**
 * Two browsers in one room. The second loads the document, as the server's room does; the first
 * receives it and reads none of it, as a browser has not read what it has not drawn: a tab not
 * shown, a closed disclosure, a block far down the page.
 */
async function room(source: string, register?: (one: LexicalEditor) => void) {
	let make = () =>
		createHeadlessEditor({
			nodes: REGISTRY.nodes,
			onError(err) {
				throw err;
			},
		});
	let one = make();
	let two = make();
	register?.(one);
	let docs = [new Y.Doc(), new Y.Doc()];
	[one, two].forEach((instance, index) => {
		let shared = createYjsBinding({
			editor: instance,
			id: "plan",
			doc: docs[index]!,
			docMap: new Map([["plan", docs[index]!]]),
		});
		instance.registerUpdateListener(
			({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) =>
				syncLexicalUpdateToYjs(
					shared,
					PROVIDER,
					prevEditorState,
					editorState,
					dirtyElements,
					dirtyLeaves,
					normalizedNodes,
					tags,
				),
		);
		shared.root.getSharedType().observeDeep((events, transaction) => {
			if (transaction.origin !== shared) syncYjsChangesToLexical(shared, PROVIDER, events, false);
		});
	});
	importPlan(two, source, { registry: REGISTRY });
	let relay = (from: number, to: number) =>
		docs[from]!.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin !== "relay") Y.applyUpdate(docs[to]!, update, "relay");
		});
	Y.applyUpdate(docs[0]!, Y.encodeStateAsUpdate(docs[1]!), "relay");
	relay(0, 1);
	relay(1, 0);
	await settle();
	return { one, two };
}

/** What the first browser does reaches the second; both then save the same source. */
async function moved(source: string, move: () => void, expected: string): Promise<void> {
	let { one, two } = await room(source);
	change(one, move);
	await settle();
	expect(saved(two)).toBe(expected);
	expect(saved(one)).toBe(expected);
}

describe("a block a browser drags before reading it", () => {
	it("keeps a disclosure's summary, its fence's language and its image, out of a callout", async () => {
		await moved(
			`<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Inside">\n`
				+ `${indent(DISCLOSURE, "  ")}\n</Callout>\n\nAfter.\n`,
			() => {
				let details = $nodesOfType(DetailsNode)[0]!;
				$dropBlocks([details], $getRoot().getLastChild()!, "after");
			},
			`<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Inside" />\n\n`
				+ `After.\n\n${DISCLOSURE}\n`,
		);
	});

	it("keeps a figure's image and caption, out of a tab", async () => {
		await moved(
			`<Tabs id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
				+ `  <Tab id="01K0N4W3B7P27CBAEC7A8C8WEC" label="One">\n${
					indent(FIGURE, "    ")
				}\n  </Tab>\n`
				+ `</Tabs>\n\nAfter.\n`,
			() => {
				let figure = $nodesOfType(FigureNode)[0]!;
				$dropBlocks([figure], $getRoot().getLastChild()!, "after");
			},
			`<Tabs id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
				+ `  <Tab id="01K0N4W3B7P27CBAEC7A8C8WEC" label="One" />\n</Tabs>\n\n`
				+ `After.\n\n${FIGURE}\n`,
		);
	});

	it("keeps a fence's language, out of a disclosure", async () => {
		await moved(
			`${DISCLOSURE}\n\nAfter.\n`,
			() => {
				let fence = $nodesOfType(DetailsNode)[0]!.getFirstChild()!;
				$dropBlocks([fence], $getRoot().getLastChild()!, "after");
			},
			`<Details summary="Steps &#38; checks">\n  ${IMAGE}\n</Details>\n\nAfter.\n\n${FENCE}\n`,
		);
	});

	it("keeps a callout's fold", async () => {
		await moved(
			`Before.\n\n${FOLDED}\n`,
			() => {
				let callout = $nodesOfType(CalloutNode)[0]!;
				$dropBlocks([callout], $getRoot().getFirstChild()!, "before");
			},
			`${FOLDED}\n\nBefore.\n`,
		);
	});
});

describe("a block a browser moves by key before reading it", () => {
	it("keeps everything in a disclosure moved up past a block", async () => {
		await moved(
			`Before.\n\n${DISCLOSURE}\n`,
			() => {
				expect($moveBlock($nodesOfType(DetailsNode)[0]!, "up")).toBe(true);
			},
			`${DISCLOSURE}\n\nBefore.\n`,
		);
	});

	it("keeps everything in the blocks a run passes", async () => {
		await moved(
			`${FIGURE}\n\n${FOLDED}\n\nAfter.\n`,
			() => {
				let after = $getRoot().getLastChild()!;
				expect($moveBlocks([after], "up")).toBe(true);
				expect($moveBlocks([after], "up")).toBe(true);
			},
			`After.\n\n${FIGURE}\n\n${FOLDED}\n`,
		);
	});
});

describe("columns taken apart by a browser before reading them", () => {
	it("leave their blocks whole", async () => {
		await moved(
			`<Columns id="01K0N4W3B7P27CBAEC7A8C8WEE">\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEF">\n${indent(DISCLOSURE, "    ")}\n  </Column>\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEG">\n${indent(FIGURE, "    ")}\n  </Column>\n`
				+ `</Columns>\n`,
			() => $unwrapColumns($nodesOfType(ColumnsNode)[0]!),
			`${DISCLOSURE}\n\n${FIGURE}\n`,
		);
	});
});

describe("a block a browser puts back in shape before reading it", () => {
	it("keeps an image's source when a callout holding it straight is repaired", async () => {
		let { one, two } = await room(
			`<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Inside">\n  Text.\n</Callout>\n`,
			registerCalloutNormalization,
		);
		change(two, () => {
			$nodesOfType(CalloutNode)[0]!.append(
				$createImageNode("https://example.com/cart.png", "The cart"),
			);
		});
		await settle();
		let expected = `<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Inside">\n`
			+ `  Text.\n\n  ${IMAGE}\n</Callout>\n`;
		expect(saved(two)).toBe(expected);
		expect(saved(one)).toBe(expected);
	});

	it("keeps an image's source when a disclosure holding it straight is put in shape", async () => {
		let { one, two } = await room(
			`<Details summary="Steps">\n  Text.\n</Details>\n`,
			registerDetails,
		);
		change(two, () => {
			$nodesOfType(DetailsNode)[0]!.append(
				$createImageNode("https://example.com/cart.png", "The cart"),
			);
		});
		await settle();
		change(one, () => $nodesOfType(DetailsNode)[0]!.setSummary("Renamed"));
		await settle();
		let expected = `<Details summary="Renamed">\n  Text.\n\n  ${IMAGE}\n</Details>\n`;
		expect(saved(two)).toBe(expected);
		expect(saved(one)).toBe(expected);
	});
});

const PROVIDER = {
	awareness: {
		getLocalState: () => null,
		getStates: () => new Map(),
		off() {},
		on() {},
		setLocalState() {},
		setLocalStateField() {},
	},
	connect() {},
	disconnect() {},
	off() {},
	on() {},
} as unknown as Provider;

function settle(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}
