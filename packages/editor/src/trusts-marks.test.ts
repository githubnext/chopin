import { expect, test } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode } from "lexical";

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
