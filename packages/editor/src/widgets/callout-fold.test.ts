import { describe, expect, it, test } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import { $nodesOfType, UNDO_COMMAND } from "lexical";
import * as Y from "yjs";

import {
	CalloutNode,
	exportPlan,
	importPlan,
	registerStateReading,
	registry,
} from "@chopin/dialect";

import { registerPlanHistory } from "../history";
import { $foldToTitle, $unfold, foldOf } from "./callout-fold";

import type { Provider } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";

test("a callout folds only when it has more blocks than it keeps visible", () => {
	expect(foldOf({ fold: null, blocks: 4, opened: false })).toBe("none");
	expect(foldOf({ fold: 1, blocks: 1, opened: false })).toBe("none");
	expect(foldOf({ fold: 1, blocks: 3, opened: false })).toBe("folded");
	expect(foldOf({ fold: 2, blocks: 3, opened: true })).toBe("open");
});

test("a caret in a hidden block opens the fold, one in a leading block does not", () => {
	expect(foldOf({ fold: 1, blocks: 3, opened: false, caret: 0 })).toBe("folded");
	expect(foldOf({ fold: 1, blocks: 3, opened: false, caret: 2 })).toBe("open");
});

test("a callout folded to its title hides every block, however few, until opened or entered", () => {
	expect(foldOf({ fold: 0, blocks: 1, opened: false })).toBe("folded");
	expect(foldOf({ fold: 0, blocks: 3, opened: false })).toBe("folded");
	expect(foldOf({ fold: 0, blocks: 3, opened: true })).toBe("open");
	expect(foldOf({ fold: 0, blocks: 3, opened: false, caret: 0 })).toBe("open");
});

describe("folding a callout to its title, and unfolding it", () => {
	const CARD =
		`<Callout id="${ID}" type="note" title="Invariant: only an admin can list promotions">\n`
		+ `  <Details summary="Scenario: a customer gets 403">\n    \`\`\`gherkin\n    Scenario: a customer gets 403\n    \`\`\`\n  </Details>\n\n`
		+ `  <Figure>\n    ![The model](https://example.com/model.png)\n\n    <Caption>The model.</Caption>\n  </Figure>\n`
		+ `</Callout>\n`;
	const FOLDED = CARD.replace('promotions">', 'promotions" fold="0">');

	it("reaches another browser, and the server, both ways", async () => {
		let { one, two } = await room(CARD);
		change(one, () => $foldToTitle($callout()));
		await settle();
		expect(saved(two)).toBe(FOLDED);
		expect(saved(one)).toBe(FOLDED);
		change(one, () => $unfold($callout()));
		await settle();
		expect(saved(two)).toBe(CARD);
		expect(saved(one)).toBe(CARD);
	});

	it("folds one that keeps a block in view to its title, and is undone a step at a time", async () => {
		let { one, two, undo } = await room(CARD.replace('promotions">', 'promotions" fold="1">'));
		change(one, () => $foldToTitle($callout()));
		await settle();
		undo.stop();
		change(one, () => $unfold($callout()));
		await settle();
		expect(saved(two)).toBe(CARD);
		one.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(two)).toBe(FOLDED);
		one.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(two)).toBe(CARD.replace('promotions">', 'promotions" fold="1">'));
	});
});

const ID = "01K0N4W3B7P27CBAEC7A8C8WEA";
const REGISTRY = registry();

function saved(instance: LexicalEditor): string {
	return exportPlan(instance, { registry: REGISTRY });
}

function change(instance: LexicalEditor, update: () => void): void {
	instance.update(update, { discrete: true });
}

function $callout(): CalloutNode {
	return $nodesOfType(CalloutNode)[0]!;
}

/** Two browsers in one room; the second loads the document, as the server's room does. */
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
