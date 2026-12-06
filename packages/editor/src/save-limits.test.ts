import { afterEach, expect, it, jest } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	DROP_COMMAND,
	PASTE_COMMAND,
} from "lexical";
import * as Y from "yjs";
import { limits } from "@chopin/dialect";

import { PlanProvider } from "./provider";
import { registerSaveLimits } from "./save-limits";

import type { LexicalEditor } from "lexical";
import type { Transport } from "./transport";

afterEach(() => {
	jest.useRealTimers();
});

function editor() {
	let editor = createHeadlessEditor({
		onError(error) {
			throw error;
		},
	});
	editor.update(() => $getRoot().append($createParagraphNode().append($createTextNode("kept"))), {
		discrete: true,
	});
	return editor;
}

function text(editor: LexicalEditor): string {
	return editor.getEditorState().read(() => $getRoot().getTextContent());
}

/** A connection that opens the document and never acknowledges an update. */
function wire(): Transport {
	return {
		on: () => () => {},
		send: () => {},
		ask: <T>() =>
			Promise.resolve({
				kind: "plan:open",
				ts: 0,
				epoch: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
				seq: 1,
				update: btoa(String.fromCharCode(...Y.encodeStateAsUpdate(new Y.Doc()))),
				revision: 1,
				anchors: [],
				threads: [],
				prose: [],
				limits: { source: 1_000_000, update: 1_000_000, depth: 20 },
			} as T),
	};
}

/** A paste or drop of `text`, as the browser hands it over, that says whether it was cancelled. */
function transfer(text: string) {
	let event = {
		cancelled: false,
		clipboardData: {
			getData: (type: string) => type === "text/plain" ? text : "",
			types: ["text/plain"],
		},
		dataTransfer: {
			getData: (type: string) => type === "text/plain" ? text : "",
			types: ["text/plain"],
		},
		preventDefault() {
			event.cancelled = true;
		},
	};
	return event;
}

it("refuses a paste or drop too large to be saved, before it reaches the document", async () => {
	let doc = new Y.Doc();
	let provider = new PlanProvider({ wire: wire(), doc });
	await provider.connect();
	let target = editor();
	let refused = 0;
	registerSaveLimits(target, provider, () => refused++);

	let large = transfer("x".repeat(limits.MAX_UPDATE_BYTES + 1));
	expect(target.dispatchCommand(PASTE_COMMAND, large as never)).toBe(true);
	let dropped = transfer("x".repeat(limits.MAX_UPDATE_BYTES + 1));
	expect(target.dispatchCommand(DROP_COMMAND, dropped as never)).toBe(true);

	expect(large.cancelled).toBe(true);
	expect(dropped.cancelled).toBe(true);
	expect(refused).toBe(2);
	expect(text(target)).toBe("kept");
	provider.disconnect();
});

it("leaves a paste one edit can save to the editor's own paste", async () => {
	let doc = new Y.Doc();
	let provider = new PlanProvider({ wire: wire(), doc });
	await provider.connect();
	let target = editor();
	let refused = 0;
	registerSaveLimits(target, provider, () => refused++);

	let small = transfer("x".repeat(limits.MAX_UPDATE_BYTES));
	expect(target.dispatchCommand(PASTE_COMMAND, small as never)).toBe(false);

	expect(small.cancelled).toBe(false);
	expect(refused).toBe(0);
	provider.disconnect();
});

it(
	"locks the document the moment saving pauses, and refuses a paste meanwhile without a second notice",
	async () => {
		jest.useFakeTimers();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: wire(), doc });
		await provider.connect();
		let target = editor();
		let refused = 0;
		registerSaveLimits(target, provider, () => refused++);
		expect(target.isEditable()).toBe(true);

		// 4 MiB pasted and deleted again, 16 times, none of it acknowledged: past 64 MiB with the last.
		let typed = doc.getText("typed");
		for (let i = 0; i < 16; i++) {
			typed.insert(0, String.fromCharCode(97 + i).repeat(4 * 1024 * 1024));
			typed.delete(0, typed.length);
			jest.advanceTimersByTime(20);
		}

		expect(provider.paused).toBe(true);
		expect(target.isEditable()).toBe(false);
		let small = transfer("y");
		expect(target.dispatchCommand(PASTE_COMMAND, small as never)).toBe(true);
		expect(small.cancelled).toBe(true);
		expect(refused).toBe(0);
		expect(text(target)).toBe("kept");
		provider.disconnect();
	},
	60_000,
);
