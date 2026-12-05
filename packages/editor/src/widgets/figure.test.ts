import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import { $createHeadingNode } from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$getSelection,
	$isRangeSelection,
	$isTextNode,
	$nodesOfType,
	DELETE_CHARACTER_COMMAND,
	UNDO_COMMAND,
} from "lexical";
import * as Y from "yjs";

import {
	$isCodeBlockNode,
	$isFigureCaptionNode,
	$isFigureNode,
	exportPlan,
	FigureCaptionNode,
	FigureNode,
	ImageNode,
	importPlan,
	registry,
} from "@chopin/dialect";

import { registerPlanHistory } from "../history";
import { $addCaption, $captionable, $removeCaption, registerFigures } from "./figure";

import type { Binding, Provider } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";

const REGISTRY = registry();

const IMAGE = "![The cart](https://example.com/cart.png)\n";
const FIGURE = "<Figure>\n  ![The cart](https://example.com/cart.png)\n\n"
	+ "  <Caption>The cart keeps one line per product.</Caption>\n</Figure>\n";

function editor(source: string): LexicalEditor {
	let instance = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	registerFigures(instance);
	importPlan(instance, source, { registry: REGISTRY });
	return instance;
}

function saved(instance: LexicalEditor): string {
	return exportPlan(instance, { registry: REGISTRY });
}

function change(instance: LexicalEditor, update: () => void): void {
	instance.update(update, { discrete: true });
}

function $figure(): FigureNode {
	return $nodesOfType(FigureNode)[0]!;
}

function $caption(): FigureCaptionNode {
	return $nodesOfType(FigureCaptionNode)[0]!;
}

function shape(instance: LexicalEditor): string[] {
	return instance.getEditorState().read(() =>
		$getRoot().getChildren().map(node =>
			$isFigureNode(node)
				? `figure(${node.getChildren().map(child => child.getType()).join(", ")})`
				: node.getType()
		)
	);
}

/** Two browsers in one room: what one does reaches the other, as it reaches the server's mirror. */
function room(source: string) {
	let one = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	registerFigures(one);
	let two = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	let docs = [new Y.Doc(), new Y.Doc()];
	let bindings = [one, two].map((instance, index) => {
		let binding = createYjsBinding({
			editor: instance,
			id: "plan",
			doc: docs[index]!,
			docMap: new Map([["plan", docs[index]!]]),
		});
		instance.registerUpdateListener(
			({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) =>
				syncLexicalUpdateToYjs(
					binding,
					PROVIDER,
					prevEditorState,
					editorState,
					dirtyElements,
					dirtyLeaves,
					normalizedNodes,
					tags,
				),
		);
		binding.root.getSharedType().observeDeep((events, transaction) => {
			if (transaction.origin !== binding) {
				syncYjsChangesToLexical(binding, PROVIDER, events, false);
			}
		});
		return binding;
	});
	// The second loads the document, as the server's room does, and the first opens it from there.
	importPlan(two, source, { registry: REGISTRY });
	let relay = (from: number, to: number) =>
		docs[from]!.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin !== "relay") Y.applyUpdate(docs[to]!, update, "relay");
		});
	Y.applyUpdate(docs[0]!, Y.encodeStateAsUpdate(docs[1]!), "relay");
	relay(0, 1);
	relay(1, 0);
	void bindings;
	return { one, two };
}

describe("a caption added in one browser", () => {
	it("reaches the others with its image and its fence whole", async () => {
		let { one, two } = room(`${IMAGE}
\`\`\`mermaid\ngraph LR\n\`\`\`\n`);
		await settle();
		change(one, () => {
			for (let block of $getRoot().getChildren()) {
				$addCaption(block)?.append($createTextNode("Said."));
			}
		});
		await settle();
		let expected =
			"<Figure>\n  ![The cart](https://example.com/cart.png)\n\n  <Caption>Said.</Caption>\n"
			+ "</Figure>\n\n<Figure>\n  ```mermaid\n  graph LR\n  ```\n\n  <Caption>Said.</Caption>\n</Figure>\n";
		expect(saved(one)).toBe(expected);
		expect(saved(two)).toBe(expected);

		change(one, () => {
			for (let figure of $nodesOfType(FigureNode)) $removeCaption(figure);
		});
		await settle();
		expect(saved(two)).toBe(`${IMAGE}\n\`\`\`mermaid\ngraph LR\n\`\`\`\n`);
	});

	it("keeps an image whole for the others when its figure is put back in shape", async () => {
		let { one, two } = room(FIGURE);
		await settle();
		change(one, () => $nodesOfType(FigureCaptionNode)[0]!.remove());
		await settle();
		expect(saved(two)).toBe(IMAGE);
		expect(saved(one)).toBe(IMAGE);
	});
});

describe("adding and removing a caption", () => {
	it("puts an image in a figure with the caret in its caption, saved once it says something", () => {
		let instance = editor(IMAGE);
		change(instance, () => {
			expect($captionable($getRoot().getFirstChild())).toBe(true);
			$addCaption($getRoot().getFirstChild()!);
		});
		expect(shape(instance)).toEqual(["figure(paragraph, plan-figure-caption)"]);
		// Nothing written yet: the document still holds just the image.
		expect(saved(instance)).toBe(IMAGE);

		change(instance, () => {
			let selection = $getSelection();
			expect($isRangeSelection(selection) && $isFigureCaptionNode(selection.anchor.getNode()))
				.toBe(true);
			if ($isRangeSelection(selection)) {
				selection.insertText("The cart keeps one line per product.");
			}
		});
		expect(saved(instance)).toBe(FIGURE);
	});

	it("captions a diagram fence", () => {
		let instance = editor("```mermaid\ngraph LR\n  A --> B\n```\n");
		change(instance, () => {
			$addCaption($getRoot().getFirstChild()!)?.append($createTextNode("A to B."));
		});
		expect(saved(instance)).toBe(
			"<Figure>\n  ```mermaid\n  graph LR\n    A --> B\n  ```\n\n  <Caption>A to B.</Caption>\n</Figure>\n",
		);
	});

	it("offers a caption only to an image alone in its paragraph or a fence, where a figure may sit", () => {
		let instance = editor(
			"Text and ![inline](https://example.com/a.png).\n\n- item\n\n```ts\nlet x = 1;\n```\n",
		);
		instance.getEditorState().read(() => {
			let [prose, list, fence] = $getRoot().getChildren();
			expect($captionable(prose)).toBe(false);
			expect($captionable(list)).toBe(false);
			expect($captionable(fence)).toBe(true);
		});
	});

	it("removes the caption and leaves the image where the figure was", () => {
		let instance = editor(`Before.\n\n${FIGURE}\nAfter.\n`);
		change(instance, () => $removeCaption($figure()));
		expect(saved(instance)).toBe(`Before.\n\n${IMAGE}\nAfter.\n`);
		expect(shape(instance)).toEqual(["paragraph", "paragraph", "paragraph"]);
	});

	it("is undone a step at a time", async () => {
		let { instance, history } = bound(IMAGE);
		change(instance, () => void $addCaption($getRoot().getFirstChild()!));
		history.stop();
		change(instance, () => $caption().append($createTextNode("Captioned.")));
		expect(saved(instance)).toContain("<Caption>Captioned.</Caption>");

		instance.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(saved(instance)).toBe(IMAGE);
		expect(shape(instance)).toEqual(["figure(paragraph, plan-figure-caption)"]);

		instance.dispatchCommand(UNDO_COMMAND, undefined);
		await settle();
		expect(shape(instance)).toEqual(["paragraph"]);
		expect(saved(instance)).toBe(IMAGE);
	});
});

describe("a figure kept in shape", () => {
	it("moves text typed beside its image out after the figure", () => {
		let instance = editor(FIGURE);
		change(instance, () => {
			$figure().getFirstChildOrThrow<FigureNode>().append($createTextNode("typed"));
		});
		expect(saved(instance)).toBe(`${FIGURE}\ntyped\n`);
	});

	it("moves a block put inside it out after it, keeping the caption last", () => {
		let instance = editor(FIGURE);
		change(instance, () => {
			$figure().getFirstChild()!.insertAfter(
				$createParagraphNode().append($createTextNode("A new line.")),
			);
		});
		expect(shape(instance)).toEqual(["figure(paragraph, plan-figure-caption)", "paragraph"]);
		expect(saved(instance)).toBe(`${FIGURE}\nA new line.\n`);
	});

	it("becomes a paragraph of its caption when its image is deleted", () => {
		let instance = editor(FIGURE);
		change(instance, () => $nodesOfType(ImageNode)[0]!.remove());
		expect(saved(instance)).toBe("The cart keeps one line per product.\n");
		expect(shape(instance)).toEqual(["paragraph", "paragraph"]);
	});

	it("becomes its blocks when its caption is turned into a heading", () => {
		let instance = editor(FIGURE);
		change(instance, () => {
			$caption().select(0, 0);
			$setBlocksType($getSelection()!, () => $createHeadingNode("h2"));
		});
		expect(saved(instance)).toBe(`${IMAGE}\n## The cart keeps one line per product.\n`);
	});

	it("turns a caption moved out of its figure into a paragraph", () => {
		let instance = editor(`${FIGURE}\nAfter.\n`);
		change(instance, () => {
			let caption = $caption();
			$getRoot().getLastChild()!.insertAfter(caption);
		});
		expect(saved(instance)).toBe(`${IMAGE}\nAfter.\n\nThe cart keeps one line per product.\n`);
	});

	it("keeps a fence that changes language", () => {
		let instance = editor(
			"<Figure>\n  ```mermaid\n  graph LR\n  ```\n\n  <Caption>x</Caption>\n</Figure>\n",
		);
		change(instance, () => {
			let fence = $figure().getFirstChild();
			if ($isCodeBlockNode(fence)) fence.setLanguage("ts");
		});
		expect(saved(instance)).toBe(
			"<Figure>\n  ```ts\n  graph LR\n  ```\n\n  <Caption>x</Caption>\n</Figure>\n",
		);
	});
});

describe("the keys at a caption's edges", () => {
	it("Backspace at the start of an empty caption removes it", () => {
		let instance = editor(IMAGE);
		change(instance, () => void $addCaption($getRoot().getFirstChild()!));
		change(instance, () => {
			expect(instance.dispatchCommand(DELETE_CHARACTER_COMMAND, true)).toBe(true);
		});
		expect(shape(instance)).toEqual(["paragraph"]);
		expect(saved(instance)).toBe(IMAGE);
	});

	it("Backspace at the start of a written caption leaves the figure whole", () => {
		let instance = editor(FIGURE);
		change(instance, () => $caption().selectStart());
		change(instance, () => {
			expect(instance.dispatchCommand(DELETE_CHARACTER_COMMAND, true)).toBe(true);
		});
		expect(saved(instance)).toBe(FIGURE);
	});

	it("Delete after the image does not pull the caption into its paragraph", () => {
		let instance = editor(FIGURE);
		change(instance, () => $figure().getFirstChildOrThrow<FigureNode>().selectEnd());
		change(instance, () => {
			expect(instance.dispatchCommand(DELETE_CHARACTER_COMMAND, false)).toBe(true);
		});
		expect(saved(instance)).toBe(FIGURE);
	});

	it("Enter in a caption starts a paragraph after the figure, taking what follows the caret", () => {
		let instance = editor(FIGURE);
		change(instance, () => {
			let text = $caption().getFirstDescendant();
			if ($isTextNode(text)) text.select(9, 9);
			let selection = $getSelection();
			if ($isRangeSelection(selection)) selection.insertParagraph();
		});
		expect(saved(instance)).toBe(
			"<Figure>\n  ![The cart](https://example.com/cart.png)\n\n  <Caption>The cart </Caption>\n</Figure>\n\n"
				+ "keeps one line per product.\n",
		);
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

/** A browser's editor in a room: edits go to Yjs and undo comes back from it. */
function bound(source: string) {
	let instance = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	registerFigures(instance);
	let doc = new Y.Doc();
	let binding: Binding = createYjsBinding({
		editor: instance,
		id: "plan",
		doc,
		docMap: new Map([["plan", doc]]),
	});
	instance.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) =>
			syncLexicalUpdateToYjs(
				binding,
				PROVIDER,
				prevEditorState,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			),
	);
	let plan = registerPlanHistory(instance, binding, { captureTimeout: 0 });
	binding.root.getSharedType().observeDeep((events, transaction) => {
		if (transaction.origin === binding) return;
		syncYjsChangesToLexical(binding, PROVIDER, events, transaction.origin instanceof Y.UndoManager);
		plan.react();
	});
	importPlan(instance, source, { registry: REGISTRY });
	// Loading the document is not this person's to undo.
	plan.manager.clear();
	return {
		instance,
		history: {
			/** Ends the step being recorded, as a pause in typing does. */
			stop: () => plan.manager.stopCapturing(),
		},
	};
}
