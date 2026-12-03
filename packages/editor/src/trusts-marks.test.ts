import { expect, test } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, RootNode } from "lexical";

import { $createCodeBlockNode, registry } from "@chopin/dialect";

import { trustsMarks } from "./trusts-marks";

import type { UpdateListenerPayload } from "lexical";

function editor() {
	let created = createHeadlessEditor({
		nodes: registry().nodes,
		onError: error => {
			throw error;
		},
	});
	let answers: boolean[] = [];
	created.registerUpdateListener((update: UpdateListenerPayload) => {
		answers.push(trustsMarks(update));
	});
	created.update(() => {
		$getRoot().append(
			$createParagraphNode().append($createTextNode("Before.")),
			$createCodeBlockNode("ts", "const a = 1;"),
		);
	}, { discrete: true });
	return { answers, editor: created };
}

test("an ordinary update's marks cover every node it changed", () => {
	let { answers, editor: created } = editor();
	created.update(() => {
		let code = $getRoot().getLastChild();
		if (!$isElementNode(code)) throw new Error("Expected the code block.");
		code.getFirstChildOrThrow().remove();
		code.append($createTextNode("const b = 2;"));
	}, { discrete: true });
	created.update(() => {
		$getRoot().getFirstChildOrThrow().remove();
	}, { discrete: true });
	expect(answers).toEqual([true, true, true]);
});

test("an earlier state set back whole, as a history would, does not", () => {
	let { answers, editor: created } = editor();
	let earlier = created.getEditorState();
	created.update(() => {
		let code = $getRoot().getLastChild();
		if (!$isElementNode(code)) throw new Error("Expected the code block.");
		code.getFirstChildOrThrow().remove();
		code.append($createTextNode("let c = 3;"));
	}, { discrete: true });
	created.setEditorState(earlier);
	expect(answers).toEqual([true, true, false]);
	expect(created.getEditorState().read(() => $getRoot().getTextContent())).toContain(
		"const a = 1;",
	);
});

test("the same state committed again against an empty one, with nothing marked, does not", () => {
	let { editor: created } = editor();
	let commits: UpdateListenerPayload[] = [];
	created.registerUpdateListener(update => {
		commits.push(update);
	});
	created.update(() => {
		$getRoot().append($createParagraphNode().append($createTextNode("After.")));
	}, { discrete: true });
	let [ordinary] = commits;
	expect(trustsMarks(ordinary!)).toBe(true);
	// As `setRootElement` commits: the pending state again, against an empty one, with no marks.
	let empty = createHeadlessEditor({ nodes: registry().nodes }).getEditorState();
	expect(trustsMarks({
		dirtyElements: new Map(),
		dirtyLeaves: new Set(),
		editorState: ordinary!.editorState,
		prevEditorState: empty,
	})).toBe(false);
	expect(trustsMarks(ordinary!)).toBe(true);
});

test("a state set back whole, whose removed blocks nothing marked, does not", () => {
	let created = createHeadlessEditor({
		nodes: registry().nodes,
		onError: error => {
			throw error;
		},
	});
	// As a transform that rewrites the first block does (the document title's), once.
	let rewrite = false;
	created.registerNodeTransform(RootNode, root => {
		if (!rewrite) return;
		rewrite = false;
		root.getFirstChild()?.getWritable();
	});
	created.update(() => {
		$getRoot().append($createParagraphNode().append($createTextNode("Title")));
	}, { discrete: true });
	let earlier = created.getEditorState();
	created.update(() => {
		$getRoot().append($createCodeBlockNode("ts", "const removed = 1;"));
	}, { discrete: true });
	let answers: boolean[] = [];
	created.registerUpdateListener(update => {
		answers.push(trustsMarks(update));
	});
	rewrite = true;
	created.setEditorState(earlier);
	expect(rewrite).toBe(false);
	expect(created.getEditorState().read(() => $getRoot().getTextContent())).not.toContain("removed");
	expect(answers).toEqual([false]);
});
