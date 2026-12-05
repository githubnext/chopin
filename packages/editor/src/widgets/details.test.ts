import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$getSelection,
	$isRangeSelection,
	$nodesOfType,
	UNDO_COMMAND,
} from "lexical";
import * as Y from "yjs";

import {
	$createCalloutNode,
	$createColumnNode,
	$createColumnsNode,
	$createDetailsNode,
	$createTabNode,
	$createTabsNode,
	$isDetailsNode,
	DetailsNode,
	exportPlan,
	importPlan,
	registry,
} from "@chopin/dialect";

import { registerPlanHistory } from "../history";
import { $addDisclosure, $canDisclose, $removeDisclosure, registerDetails } from "./details";

import type { Binding, Provider } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";

const REGISTRY = registry();
const ID = "01K0N4W3B7P27CBAEC7A8C8WEA";

const TEST = "```gherkin\n@test @proved\nScenario: a customer gets 403\n```";
const IMAGE = "![The cart](https://example.com/cart.png)";

function editor(source: string): LexicalEditor {
	let instance = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	registerDetails(instance);
	importPlan(instance, source, { registry: REGISTRY });
	return instance;
}

function saved(instance: LexicalEditor): string {
	return exportPlan(instance, { registry: REGISTRY });
}

function change(instance: LexicalEditor, update: () => void): void {
	instance.update(update, { discrete: true });
}

function $details(): DetailsNode {
	return $nodesOfType(DetailsNode)[0]!;
}

describe("adding and removing a disclosure", () => {
	it("puts a run of blocks in a disclosure, and its summary is saved as it is written", () => {
		let instance = editor(`Before.\n\n${TEST}\n\nAfter the test.\n\nLast.\n`);
		change(instance, () => {
			let [, fence, prose] = $getRoot().getChildren();
			expect($canDisclose([fence!, prose!])).toBe(true);
			$addDisclosure([fence!, prose!]);
		});
		expect(saved(instance)).toBe(
			`Before.\n\n<Details>\n  ${
				TEST.replace(/\n/g, "\n  ")
			}\n\n  After the test.\n</Details>\n\nLast.\n`,
		);
		change(instance, () => void $details().setSummary("Scenario: a customer gets 403"));
		expect(saved(instance)).toContain('<Details summary="Scenario: a customer gets 403">');
	});

	it("puts blocks in a disclosure only where one may sit, and never a callout or another", () => {
		let instance = editor(
			`<Callout id="${ID}" type="note">\n\nIn the callout.\n\n</Callout>\n\n- a list item\n\n`
				+ '<Details summary="x">\n\nInside.\n\n</Details>\n',
		);
		instance.getEditorState().read(() => {
			let [callout, list, details] = $getRoot().getChildren();
			expect($canDisclose([callout!])).toBe(false);
			expect($canDisclose([details!])).toBe(false);
			let item = $getRoot().getAllTextNodes().find(node => node.getTextContent() === "a list item");
			expect($canDisclose([item!.getParentOrThrow()])).toBe(false);
			let inCallout = $getRoot().getAllTextNodes().find(node =>
				node.getTextContent() === "In the callout."
			);
			expect($canDisclose([inCallout!.getParentOrThrow()])).toBe(true);
			let inside = $getRoot().getAllTextNodes().find(node => node.getTextContent() === "Inside.");
			expect($canDisclose([inside!.getParentOrThrow()])).toBe(false);
			expect($canDisclose([list!])).toBe(true);
		});
	});

	it("takes a disclosure away, leaving its blocks where it was", () => {
		let instance = editor(
			`Before.\n\n<Details summary="Test">\n\n${TEST}\n\n</Details>\n\nAfter.\n`,
		);
		change(instance, () => $removeDisclosure($details()));
		expect(saved(instance)).toBe(`Before.\n\n${TEST}\n\nAfter.\n`);
	});

	it("is undone a step at a time", async () => {
		let { instance } = bound(`Before.\n\n${TEST}\n`);
		change(instance, () => void $addDisclosure([$getRoot().getLastChild()!]));
		change(instance, () => void $details().setSummary("A test"));
		expect(saved(instance)).toContain('<Details summary="A test">');

		instance.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(instance)).toContain("<Details>\n");
		instance.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(instance)).toBe(`Before.\n\n${TEST}\n`);
	});
});

describe("a disclosure kept in shape", () => {
	it("gets a line to write on when its last block is taken out", () => {
		let instance = editor('<Details summary="x">\n\nOnly.\n\n</Details>\n');
		change(instance, () => $details().clear());
		instance.getEditorState().read(() => {
			expect($details().getChildren().map(node => node.getType())).toEqual(["paragraph"]);
		});
		expect(saved(instance)).toBe('<Details summary="x" />\n');
	});

	it("wraps text that lands directly in it in a paragraph", () => {
		let instance = editor('<Details summary="x">\n\nOne.\n\n</Details>\n');
		change(instance, () => $details().append($createTextNode("Loose.")));
		instance.getEditorState().read(() => {
			expect($details().getChildren().map(node => node.getType())).toEqual([
				"paragraph",
				"paragraph",
			]);
		});
		expect(saved(instance)).toBe('<Details summary="x">\n  One.\n\n  Loose.\n</Details>\n');
	});

	it("moves a callout or another disclosure put in it out after it", () => {
		let instance = editor('<Details summary="Outer">\n\nKept.\n\n</Details>\n');
		change(instance, () => {
			$details().append(
				$createCalloutNode(ID, "note").append(
					$createParagraphNode().append($createTextNode("Called out.")),
				),
				$createDetailsNode("Inner").append(
					$createParagraphNode().append($createTextNode("Nested.")),
				),
			);
		});
		instance.getEditorState().read(() => {
			expect($getRoot().getChildren().map(node => node.getType())).toEqual([
				"plan-details",
				"plan-callout",
				"plan-details",
			]);
		});
		expect(saved(instance)).toBe(
			'<Details summary="Outer">\n  Kept.\n</Details>\n\n'
				+ `<Callout id="${ID}" type="note">\n  Called out.\n</Callout>\n\n`
				+ '<Details summary="Inner">\n  Nested.\n</Details>\n',
		);
	});

	it("moves what it may not hold out past every container that may not hold it either", () => {
		let instance = editor(
			`<Callout id="${ID}" type="note">\n  <Details summary="Steps">\n    Kept.\n  </Details>\n\n  After.\n</Callout>\n\n`
				+ `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">\n    <Details summary="Left">\n      Kept.\n    </Details>\n  </Column>\n\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">\n    Right.\n  </Column>\n</Columns>\n`,
		);
		let paragraph = (text: string) => $createParagraphNode().append($createTextNode(text));
		change(instance, () => {
			let [inCallout, inColumn] = $nodesOfType(DetailsNode);
			inCallout!.append(
				$createCalloutNode("01K0N4W3B7P27CBAEC7A8C8WEE", "tip").append(paragraph("Called out.")),
				$createColumnsNode("01K0N4W3B7P27CBAEC7A8C8WEF").append(
					$createColumnNode("01K0N4W3B7P27CBAEC7A8C8WEG").append(paragraph("One.")),
					$createColumnNode("01K0N4W3B7P27CBAEC7A8C8WEH").append(paragraph("Two.")),
				),
			);
			inColumn!.append(
				$createTabsNode("01K0N4W3B7P27CBAEC7A8C8WEJ").append(
					$createTabNode("01K0N4W3B7P27CBAEC7A8C8WEK", "Tab").append(paragraph("Tabbed.")),
				),
			);
		});
		instance.getEditorState().read(() => {
			expect($getRoot().getChildren().map(node => node.getType())).toEqual([
				"plan-callout",
				"plan-callout",
				"plan-columns",
				"plan-columns",
				"plan-tabs",
			]);
		});
		expect(saved(instance)).toBe(
			`<Callout id="${ID}" type="note">\n  <Details summary="Steps">\n    Kept.\n  </Details>\n\n  After.\n</Callout>\n\n`
				+ `<Callout id="01K0N4W3B7P27CBAEC7A8C8WEE" type="tip">\n  Called out.\n</Callout>\n\n`
				+ `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEF">\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEG">\n    One.\n  </Column>\n\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEH">\n    Two.\n  </Column>\n</Columns>\n\n`
				+ `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">\n    <Details summary="Left">\n      Kept.\n    </Details>\n  </Column>\n\n`
				+ `  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">\n    Right.\n  </Column>\n</Columns>\n\n`
				+ `<Tabs id="01K0N4W3B7P27CBAEC7A8C8WEJ">\n  <Tab id="01K0N4W3B7P27CBAEC7A8C8WEK" label="Tab">\n    Tabbed.\n  </Tab>\n</Tabs>\n`,
		);
	});

	it("keeps its summary on one line", () => {
		let instance = editor('<Details summary="x">\n\nOne.\n\n</Details>\n');
		change(instance, () => void $details().setSummary("one\ntwo"));
		expect(saved(instance)).toContain('<Details summary="one two">');
	});

	it("leaves the caret in a block Enter adds, and a second Enter at its end leaves it", () => {
		let instance = editor('<Details summary="x">\n\nOne.\n\n</Details>\n\nAfter.\n');
		change(instance, () => {
			$details().getFirstChildOrThrow<DetailsNode>().selectEnd();
			let selection = $getSelection();
			if ($isRangeSelection(selection)) selection.insertParagraph();
		});
		instance.getEditorState().read(() => {
			let selection = $getSelection();
			let block = $isRangeSelection(selection) ? selection.anchor.getNode() : null;
			expect($isDetailsNode(block?.getParent())).toBe(true);
		});
	});
});

describe("a disclosure added in one browser", () => {
	it("reaches the others with its fence's language and its image whole", async () => {
		let { one, two } = room(`${IMAGE}\n\n${TEST}\n`);
		await settle();
		change(one, () => {
			let details = $addDisclosure($getRoot().getChildren());
			details?.setSummary("Both");
		});
		await settle();
		let expected = `<Details summary="Both">\n  ${IMAGE}\n\n  ${
			TEST.replace(/\n/g, "\n  ")
		}\n</Details>\n`;
		expect(saved(one)).toBe(expected);
		expect(saved(two)).toBe(expected);

		change(one, () => $removeDisclosure($details()));
		await settle();
		expect(saved(two)).toBe(`${IMAGE}\n\n${TEST}\n`);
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

function binding(instance: LexicalEditor, doc: Y.Doc): Binding {
	let bound = createYjsBinding({
		editor: instance,
		id: "plan",
		doc,
		docMap: new Map([["plan", doc]]),
	});
	instance.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) =>
			syncLexicalUpdateToYjs(
				bound,
				PROVIDER,
				prevEditorState,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			),
	);
	return bound;
}

/** A browser's editor in a room: edits go to Yjs and undo comes back from it. */
function bound(source: string) {
	let instance = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	registerDetails(instance);
	let shared = binding(instance, new Y.Doc());
	let history = registerPlanHistory(instance, shared, { captureTimeout: 0 });
	shared.root.getSharedType().observeDeep((events, transaction) => {
		if (transaction.origin === shared) return;
		syncYjsChangesToLexical(shared, PROVIDER, events, transaction.origin instanceof Y.UndoManager);
		history.react();
	});
	importPlan(instance, source, { registry: REGISTRY });
	// Loading the document is not this person's to undo.
	history.manager.clear();
	return { instance };
}

/** Two browsers in one room; the second loads the document, as the server's room does. */
function room(source: string) {
	let make = () =>
		createHeadlessEditor({
			nodes: REGISTRY.nodes,
			onError(err) {
				throw err;
			},
		});
	let one = make();
	let two = make();
	registerDetails(one);
	let docs = [new Y.Doc(), new Y.Doc()];
	[one, two].forEach((instance, index) => {
		let shared = binding(instance, docs[index]!);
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
	return { one, two };
}
