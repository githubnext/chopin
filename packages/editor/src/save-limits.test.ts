/**
 * What the editor takes in while saving is paused, and how large one paste or drop may be.
 *
 * Real Lexical, its rich-text paste and its Yjs binding, as the plan editor runs them: what is
 * measured is the update a paste commits. Lexical's paste reads the browser's event classes, which
 * Bun lacks; each is stood in for while these run. HTML pastes need a DOM, which isn't here.
 */

import { afterAll, beforeAll, expect, it, jest } from "bun:test";
import * as Y from "yjs";
import { limits, registry } from "@chopin/dialect";

import { PlanProvider } from "./provider";
import { registerSaveLimits } from "./save-limits";

import type { Provider } from "@lexical/yjs";
import type { LexicalEditor } from "lexical";
import type { Transport } from "./transport";

const REGISTRY = registry();
const EVENTS = ["DragEvent", "ClipboardEvent", "KeyboardEvent", "InputEvent"] as const;
let stood: string[] = [];

let lexical: typeof import("lexical");
let headless: typeof import("@lexical/headless");
let richText: typeof import("@lexical/rich-text");
let yjs: typeof import("@lexical/yjs");

beforeAll(async () => {
	for (let name of EVENTS) {
		if (name in globalThis) continue;
		Object.assign(globalThis, { [name]: class {} });
		stood.push(name);
	}
	lexical = await import("lexical");
	headless = await import("@lexical/headless");
	richText = await import("@lexical/rich-text");
	yjs = await import("@lexical/yjs");
});

afterAll(() => {
	for (let name of stood) delete (globalThis as Record<string, unknown>)[name];
	jest.useRealTimers();
});

/** Awareness is never read here. */
const AWARENESS = {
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

/** An editor bound to a shared document, with a paragraph selected and the updates it commits. */
function room() {
	let editor = headless.createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(error) {
			throw error;
		},
	});
	let doc = new Y.Doc();
	let binding = yjs.createYjsBinding({ editor, id: "plan", doc, docMap: new Map([["plan", doc]]) });
	editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) => {
			yjs.syncLexicalUpdateToYjs(
				binding,
				AWARENESS,
				prevEditorState,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			);
		},
	);
	richText.registerRichText(editor);
	editor.update(() => {
		let paragraph = lexical.$createParagraphNode().append(lexical.$createTextNode("kept"));
		lexical.$getRoot().append(paragraph);
		paragraph.selectEnd();
	}, { discrete: true });
	let updates: number[] = [];
	doc.on("update", (update: Uint8Array) => updates.push(update.byteLength));
	return { editor, updates };
}

function text(editor: LexicalEditor): string {
	return editor.getEditorState().read(() => lexical.$getRoot().getTextContent());
}

/**
 * A paste or drop of `forms`, as the browser hands it over, that says whether it was cancelled: by
 * the limits, or by Lexical's own paste, which takes it in its place.
 */
function transfer(forms: Record<string, string>) {
	let data = { getData: (type: string) => forms[type] ?? "", types: Object.keys(forms) };
	let event = {
		cancelled: false,
		clipboardData: data,
		dataTransfer: data,
		preventDefault() {
			event.cancelled = true;
		},
	};
	return event;
}

/** Paste `forms` into `editor` as the browser does, returning the event. */
function paste(editor: LexicalEditor, forms: Record<string, string>) {
	let event = transfer(forms);
	editor.update(() => void editor.dispatchCommand(lexical.PASTE_COMMAND, event as never), {
		discrete: true,
	});
	return event;
}

/** Lexical's own clipboard form of `count` paragraphs of one letter each. */
function paragraphs(editor: LexicalEditor, count: number): string {
	let node = (type: string, rest: object) => ({ type, version: 1, ...rest });
	let paragraph = node("paragraph", {
		children: [node("text", { text: "a", detail: 0, format: 0, mode: "normal", style: "" })],
		direction: null,
		format: "",
		indent: 0,
		textFormat: 0,
		textStyle: "",
	});
	return JSON.stringify({
		namespace: editor._config.namespace,
		nodes: Array(count).fill(paragraph),
	});
}

async function limited(editor: LexicalEditor) {
	let provider = new PlanProvider({ wire: wire(), doc: new Y.Doc() });
	await provider.connect();
	let refused = { count: 0 };
	registerSaveLimits(editor, provider, () => refused.count++);
	return { provider, refused };
}

it("refuses a paste or drop whose update would be larger than the server takes, before it reaches the document", async () => {
	let { editor, updates } = room();
	let { provider, refused } = await limited(editor);

	let large = transfer({ "text/plain": "x".repeat(600 * 1024) });
	expect(editor.dispatchCommand(lexical.PASTE_COMMAND, large as never)).toBe(true);
	let dropped = transfer({ "text/plain": "x".repeat(600 * 1024) });
	expect(editor.dispatchCommand(lexical.DROP_COMMAND, dropped as never)).toBe(true);
	// A small plain form doesn't let a large rich one through: the editor takes the rich one first.
	let mixed = transfer({ "text/plain": "a", "text/html": `<p>${"x".repeat(600 * 1024)}</p>` });
	expect(editor.dispatchCommand(lexical.PASTE_COMMAND, mixed as never)).toBe(true);

	expect([large.cancelled, dropped.cancelled, mixed.cancelled]).toEqual([true, true, true]);
	expect(refused.count).toBe(3);
	expect(updates).toEqual([]);
	expect(text(editor)).toBe("kept");
	provider.disconnect();
});

it("refuses a paste of 2,000 short lines, whose update its blocks make larger than the server takes", async () => {
	let lines = Array(2_000).fill("a").join("\n");
	// Unchecked, the paste commits one update the server would refuse for good.
	let unchecked = room();
	paste(unchecked.editor, { "text/plain": lines });
	expect(Math.max(...unchecked.updates)).toBeGreaterThan(limits.MAX_UPDATE_BYTES);

	let { editor, updates } = room();
	let { provider, refused } = await limited(editor);
	paste(editor, { "text/plain": lines });
	expect(refused.count).toBe(1);
	expect(updates).toEqual([]);
	provider.disconnect();
});

it(
	"admits the largest paste of lines, and of Lexical's own paragraphs, whose update then fits what the server takes",
	async () => {
		let forms = {
			lines: (_: LexicalEditor, count: number) => ({
				"text/plain": Array(count).fill("a").join("\n"),
			}),
			paragraphs: (editor: LexicalEditor, count: number) => ({
				"application/x-lexical-editor": paragraphs(editor, count),
				"text/plain": Array(count).fill("a").join("\n"),
			}),
		};
		for (let [name, form] of Object.entries(forms)) {
			// The most the limit lets through, found by pasting.
			let low = 1;
			let high = 4_000;
			while (low < high) {
				let count = Math.ceil((low + high) / 2);
				let { editor } = room();
				let { provider, refused } = await limited(editor);
				paste(editor, form(editor, count));
				let admitted = refused.count === 0;
				provider.disconnect();
				if (admitted) low = count;
				else high = count - 1;
			}
			let { editor, updates } = room();
			let { provider, refused } = await limited(editor);
			paste(editor, form(editor, low));
			expect(refused.count).toBe(0);
			expect({ name, admitted: low > 500 }).toEqual({ name, admitted: true });
			expect(updates).toHaveLength(1);
			expect({ name, fits: updates[0]! <= limits.MAX_UPDATE_BYTES }).toEqual({ name, fits: true });
			provider.disconnect();
		}
	},
	120_000,
);

it(
	"locks the document the moment saving pauses, and refuses a paste meanwhile without a second notice",
	async () => {
		jest.useFakeTimers();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: wire(), doc });
		await provider.connect();
		let { editor, updates } = room();
		let refused = 0;
		registerSaveLimits(editor, provider, () => refused++);
		expect(editor.isEditable()).toBe(true);

		// 4 MiB pasted and deleted again, 16 times, none of it acknowledged: past 64 MiB with the last.
		let typed = doc.getText("typed");
		for (let i = 0; i < 16; i++) {
			typed.insert(0, String.fromCharCode(97 + i).repeat(4 * 1024 * 1024));
			typed.delete(0, typed.length);
			jest.advanceTimersByTime(20);
		}

		expect(provider.paused).toBe(true);
		expect(editor.isEditable()).toBe(false);
		expect(paste(editor, { "text/plain": "y" }).cancelled).toBe(true);
		expect(refused).toBe(0);
		expect(updates).toEqual([]);
		expect(text(editor)).toBe("kept");
		provider.disconnect();
	},
	60_000,
);
