import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { registerList } from "@lexical/list";
import { $createHeadingNode, registerRichText } from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import { $getRoot, $nodesOfType, INDENT_CONTENT_COMMAND, UNDO_COMMAND } from "lexical";
import * as Y from "yjs";

import { exportPlan, ImageNode, importPlan, registerStateReading, registry } from "@chopin/dialect";

import { registerPlanHistory } from "./history";
import { $unformat } from "./widgets/block-keys";

import type { Provider } from "@lexical/yjs";
import type { LexicalEditor, TextNode } from "lexical";

const REGISTRY = registry();

const IMAGE = "![The cart](https://example.com/cart.png)";
const SIZED = '<Image src="https://example.com/cart.png" alt="The cart" width="320" />';

function saved(instance: LexicalEditor): string {
	return exportPlan(instance, { registry: REGISTRY });
}

function $text(text: string): TextNode {
	return $getRoot().getAllTextNodes().find(node => node.getTextContent() === text)!;
}

/**
 * Two browsers in one room, each reading what arrives as a browser and the server's room do. The
 * second loads the document, as the server's room does; the first receives it and draws none of
 * it, as a browser has not drawn a block far down the page.
 */
async function room(source: string) {
	let make = () =>
		createHeadlessEditor({
			nodes: REGISTRY.nodes,
			onError(err) {
				throw err;
			},
		});
	let one = make();
	let two = make();
	registerRichText(one);
	registerList(one);
	let docs = [new Y.Doc(), new Y.Doc()];
	let undo = { stop() {} };
	[one, two].forEach((instance, index) => {
		let shared = createYjsBinding({
			editor: instance,
			id: "plan",
			doc: docs[index]!,
			docMap: new Map([["plan", docs[index]!]]),
		});
		registerStateReading(instance);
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
		// The first undoes as a browser does, through Yjs.
		let history = instance === one
			? registerPlanHistory(instance, shared, { captureTimeout: 0 })
			: undefined;
		if (history) undo = { stop: () => history.manager.stopCapturing() };
		shared.root.getSharedType().observeDeep((events, transaction) => {
			if (transaction.origin === shared) return;
			syncYjsChangesToLexical(
				shared,
				PROVIDER,
				events,
				transaction.origin instanceof Y.UndoManager,
			);
			history?.react();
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
	return { one, two, undo };
}

/** What the first browser does reaches the second; both then save the same source. */
async function both(one: LexicalEditor, two: LexicalEditor, expected: string): Promise<void> {
	await settle();
	expect(saved(two)).toBe(expected);
	expect(saved(one)).toBe(expected);
}

describe("an image a browser has only partly read", () => {
	it("keeps its words and width when its line becomes a heading", async () => {
		let { one, two } = await room(`Look at ${SIZED} here.\n`);
		// Drawing an image reads its source and nothing else.
		one.getEditorState().read(() => $nodesOfType(ImageNode)[0]!.getSrc());
		one.update(() => {
			$setBlocksType(
				$text("Look at ").getParentOrThrow().selectStart(),
				() => $createHeadingNode("h2"),
			);
		}, { discrete: true });
		await both(one, two, `## Look at ${SIZED} here.\n`);
	});
});

describe("an image a browser has not read", () => {
	it("keeps its source when its line becomes a heading", async () => {
		let { one, two } = await room(`Look at ${IMAGE} here.\n`);
		one.update(() => {
			$setBlocksType(
				$text("Look at ").getParentOrThrow().selectStart(),
				() => $createHeadingNode("h2"),
			);
		}, { discrete: true });
		await both(one, two, `## Look at ${IMAGE} here.\n`);
	});

	it("keeps its source when its list item is indented", async () => {
		let { one, two } = await room(`- First.\n- Second ${IMAGE}\n`);
		one.update(() => $text("Second ").select(0, 0), { discrete: true });
		one.dispatchCommand(INDENT_CONTENT_COMMAND, undefined);
		await both(one, two, `- First.\n  - Second ${IMAGE}\n`);
	});

	it("keeps its source when a block brought back by undo becomes a heading", async () => {
		let { one, two, undo } = await room(`Intro.\n\nLook at ${IMAGE} here.\n`);
		one.update(() => $text("Look at ").getParentOrThrow().remove(), { discrete: true });
		await settle();
		undo.stop();
		one.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(two)).toBe(`Intro.\n\nLook at ${IMAGE} here.\n`);
		one.update(() => {
			$setBlocksType(
				$text("Look at ").getParentOrThrow().selectStart(),
				() => $createHeadingNode("h2"),
			);
		}, { discrete: true });
		await both(one, two, `Intro.\n\n## Look at ${IMAGE} here.\n`);
	});

	it("keeps its source when Backspace makes its heading text", async () => {
		let { one, two } = await room(`Intro.\n\n## Heading ${IMAGE}\n`);
		one.update(() => {
			$text("Heading ").select(0, 0);
			expect($unformat(one)).toBe(true);
		}, { discrete: true });
		await both(one, two, `Intro.\n\nHeading ${IMAGE}\n`);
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
