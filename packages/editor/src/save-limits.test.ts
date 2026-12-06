/**
 * How large one edit may be, and what the editor takes in while saving is paused.
 *
 * Real Lexical, its rich-text paste, the plan's Markdown paste and the Yjs binding, as the plan
 * editor runs them: what is measured is the update an edit commits. Lexical's paste reads the
 * browser's event classes, which Bun lacks; each is stood in for while these run. HTML pastes need a
 * DOM, which isn't here, but what is measured is the edit the editor makes, whichever form it took.
 */

import { afterAll, beforeAll, expect, it, jest } from "bun:test";
import * as Y from "yjs";
import { limits, registry } from "@chopin/dialect";

import { PlanProvider } from "./provider";
import { registerSaveLimits, registerSync } from "./save-limits";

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
let markdown: typeof import("./markdown-paste");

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
	markdown = await import("./markdown-paste");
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

/**
 * An editor bound to a shared document as the plan editor binds it, with a paragraph selected, the
 * updates the shared document gets, and how many edits were too large. `checked` is false for one
 * bound without the limit.
 */
function fresh(checked = true) {
	let editor = headless.createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(error) {
			throw error;
		},
	});
	let doc = new Y.Doc();
	let binding = yjs.createYjsBinding({ editor, id: "plan", doc, docMap: new Map([["plan", doc]]) });
	let refused = { count: 0 };
	if (checked) {
		registerSync(editor, binding, AWARENESS, () => refused.count++);
	} else {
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
	}
	// What others change in the shared document reaches the editor, as the plan editor binds it.
	binding.root.getSharedType().observeDeep((events, transaction) => {
		if (transaction.origin !== binding) {
			yjs.syncYjsChangesToLexical(binding, AWARENESS, events as never, false);
		}
	});
	richText.registerRichText(editor);
	markdown.registerMarkdownPaste(editor);
	editor.update(() => {
		let paragraph = lexical.$createParagraphNode().append(lexical.$createTextNode("kept"));
		lexical.$getRoot().append(paragraph);
		paragraph.selectEnd();
	}, { discrete: true });
	let updates: number[] = [];
	doc.on("update", (update: Uint8Array) => updates.push(update.byteLength));
	return { editor, doc, updates, refused };
}

const room = fresh;

/** Appends `n` as Yjs's V1 updates write a number, to build a deletion by hand. */
function varUint(out: number[], n: number): void {
	while (n > 0x7f) {
		out.push(0x80 | (n & 0x7f));
		n = Math.floor(n / 0x80);
	}
	out.push(n);
}

/**
 * Text pasted as one run, then every other letter of it deleted by someone else, a range each: what
 * is left is as many separate items as letters, as text typed a letter at a time in scattered places
 * is.
 */
async function fragmented(room: ReturnType<typeof fresh>, letters: number) {
	paste(room.editor, { "text/plain": "x".repeat(letters) });
	await Promise.resolve();
	let client = room.doc.clientID;
	let first = Y.decodeUpdate(Y.encodeStateAsUpdate(room.doc)).structs.find(
		struct => struct.id.client === client && struct.length >= letters,
	)!;
	let out: number[] = [0, 1];
	varUint(out, client);
	varUint(out, Math.floor(letters / 2));
	for (let i = 0; i + 1 < letters; i += 2) {
		varUint(out, first.id.clock + i);
		varUint(out, 1);
	}
	Y.applyUpdate(room.doc, Uint8Array.from(out), "someone else");
}

function text(editor: LexicalEditor): string {
	return editor.getEditorState().read(() => lexical.$getRoot().getTextContent());
}

/** Deletes everything in `editor`, in one edit. */
function clear(editor: LexicalEditor) {
	editor.update(() => {
		lexical.$getRoot().select(0, lexical.$getRoot().getChildrenSize());
		(lexical.$getSelection() as import("lexical").RangeSelection).removeText();
	}, { discrete: true });
}

/** Paste or drop `forms` into `editor` as the browser does. */
function paste(
	editor: LexicalEditor,
	forms: Record<string, string>,
	command = lexical.PASTE_COMMAND,
) {
	let data = { getData: (type: string) => forms[type] ?? "", types: Object.keys(forms), files: [] };
	let event = Object.assign(Object.create(ClipboardEvent.prototype), {
		clipboardData: data,
		dataTransfer: data,
		cancelled: false,
		preventDefault() {
			event.cancelled = true;
		},
	});
	editor.update(() => void editor.dispatchCommand(command as never, event as never), {
		discrete: true,
	});
	return event as { cancelled: boolean };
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

const FORMS = {
	"one long line": (_: LexicalEditor, count: number) => ({
		"text/plain": "x".repeat(count * 1024),
	}),
	lines: (_: LexicalEditor, count: number) => ({ "text/plain": Array(count).fill("a").join("\n") }),
	tabs: (_: LexicalEditor, count: number) => ({ "text/plain": Array(count).fill("a").join("\t") }),
	"dropped links": (_: LexicalEditor, count: number) => ({
		"text/uri-list": Array(count).fill("a").join("\n"),
	}),
	"Markdown lists": (_: LexicalEditor, count: number) => ({
		"text/plain": Array(count).fill("- **a** `b` [c](https://example.com) _d_").join("\n"),
	}),
	"Lexical's paragraphs": (editor: LexicalEditor, count: number) => ({
		"application/x-lexical-editor": paragraphs(editor, count),
		"text/plain": "a",
	}),
};

it(
	"undoes an edit whose update would be larger than the server takes, before the shared document has it",
	async () => {
		for (let [name, form] of Object.entries(FORMS)) {
			let count = name === "one long line" ? 600 : 4_000;
			// Bound without the limit, the edit commits one update the server would refuse for good.
			let unchecked = room(false);
			paste(unchecked.editor, form(unchecked.editor, count));
			expect({ name, over: Math.max(...unchecked.updates) > limits.MAX_UPDATE_BYTES }).toEqual({
				name,
				over: true,
			});

			let { editor, updates, refused } = room();
			paste(editor, form(editor, count));
			// The editor has gone back by the time the edit returns.
			expect({ name, refused: refused.count, updates }).toEqual({ name, refused: 1, updates: [] });
			expect(text(editor)).toBe("kept");
		}
	},
	120_000,
);

it(
	"shares the largest edit of each form it lets through, whose update fits what the server takes",
	() => {
		for (let [name, form] of Object.entries(FORMS)) {
			// The most the limit lets through, found by pasting.
			let low = 1;
			let high = name === "one long line" ? 600 : 4_000;
			while (low < high) {
				let count = Math.ceil((low + high) / 2);
				let { editor, refused } = room();
				paste(editor, form(editor, count));
				if (refused.count === 0) low = count;
				else high = count - 1;
			}
			let { editor, updates, refused } = room();
			paste(editor, form(editor, low));
			expect({ name, refused: refused.count, updates: updates.length }).toEqual({
				name,
				refused: 0,
				updates: 1,
			});
			expect({ name, fits: updates[0]! <= limits.MAX_UPDATE_BYTES }).toEqual({ name, fits: true });
			// Not refused far below the limit: what it lets through is most of what fits.
			expect({ name, most: updates[0]! > limits.MAX_UPDATE_BYTES / 3 }).toEqual({
				name,
				most: true,
			});
		}
	},
	120_000,
);

it("undoes an edit too large to share whichever way it is made, and shares typing in a long paragraph", () => {
	let { editor, updates, refused } = room();
	editor.update(() => {
		lexical.$getRoot().append(
			lexical.$createParagraphNode().append(lexical.$createTextNode("y".repeat(600 * 1024))),
		);
	}, { discrete: true });
	expect(refused.count).toBe(1);
	expect(updates).toEqual([]);

	paste(editor, { "text/plain": "z".repeat(300 * 1024) });
	expect(refused.count).toBe(1);
	expect(updates).toHaveLength(1);
	editor.update(() => lexical.$getSelection()?.insertText("!"), { discrete: true });
	expect(refused.count).toBe(1);
	expect(updates).toHaveLength(2);
	expect(updates[1]).toBeLessThan(100);
});

it("undoes a same-size rewrite of a long paragraph, which inserts all of it again", async () => {
	for (let checked of [false, true]) {
		let { editor, updates, refused } = room(checked);
		// A paragraph longer than one update takes, built from two pastes that each fit.
		paste(editor, { "text/plain": "y".repeat(300 * 1024) });
		paste(editor, { "text/plain": "y".repeat(300 * 1024) });
		expect(updates).toHaveLength(2);
		editor.update(() => {
			let text = lexical.$getRoot().getFirstChild<import("lexical").ElementNode>()!
				.getFirstChild()!;
			(text as import("lexical").TextNode).setTextContent("z".repeat(text.getTextContentSize()));
		}, { discrete: true });
		await Promise.resolve();
		if (checked) {
			expect(refused.count).toBe(1);
			expect(updates).toHaveLength(2);
		} else {
			expect(Math.max(...updates.slice(2))).toBeGreaterThan(limits.MAX_UPDATE_BYTES);
		}
	}
});

it("leaves the shared document as it was when it undoes an edit that replaced some of its text, and shares what follows", async () => {
	let { editor, doc, updates, refused } = room();
	// "kept" and a bold "next" beside it, shared.
	editor.update(() => {
		let bold = lexical.$createTextNode("next");
		bold.toggleFormat("bold");
		lexical.$getRoot().getFirstChild<import("lexical").ElementNode>()!.append(bold);
	}, { discrete: true });
	let shared = Y.encodeStateAsUpdate(doc);
	let sent = updates.length;

	// "kept" selected, and too much pasted over it.
	editor.update(() => {
		let kept = lexical.$getRoot().getFirstChild<import("lexical").ElementNode>()!.getFirstChild<
			import("lexical").TextNode
		>()!;
		kept.select(0, 4);
	}, { discrete: true });
	paste(editor, { "text/plain": "x".repeat(600 * 1024) });
	await Promise.resolve();
	expect(refused.count).toBe(1);
	expect(updates).toHaveLength(sent);
	expect(Y.encodeStateAsUpdate(doc)).toEqual(shared);
	expect(text(editor)).toBe("keptnext");

	// Typed straight after, in the same update as the undo or the next: shared from what the document has.
	editor.update(() => {
		lexical.$getRoot().selectEnd();
		lexical.$getSelection()!.insertText("!");
	}, { discrete: true });
	await Promise.resolve();
	expect(updates.length).toBeGreaterThan(sent);
	let other = new Y.Doc();
	Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
	let content = other.get("root", Y.XmlText).toString();
	expect(content).toContain("kept");
	expect(content).toContain("next");
	expect(content).toContain("!");
});

it("undoes a change of a node's properties too large to share", async () => {
	for (let checked of [false, true]) {
		let { editor, updates, refused } = room(checked);
		editor.update(() => {
			let kept = lexical.$getRoot().getFirstChild<import("lexical").ElementNode>()!
				.getFirstChild()!;
			(kept as import("lexical").TextNode).setStyle(`--note: "${"x".repeat(600 * 1024)}"`);
		}, { discrete: true });
		await Promise.resolve();
		if (checked) {
			expect(refused.count).toBe(1);
			expect(updates).toEqual([]);
		} else {
			expect(Math.max(...updates)).toBeGreaterThan(limits.MAX_UPDATE_BYTES);
		}
	}
});

it(
	"undoes a deletion whose record of ranges would be larger than the server takes, and shares one however large that isn't",
	async () => {
		for (let checked of [false, true]) {
			let scattered = room(checked);
			await fragmented(scattered, 300_000);
			let sent = scattered.updates.length;
			clear(scattered.editor);
			await Promise.resolve();
			if (checked) {
				expect(scattered.refused.count).toBe(1);
				expect(scattered.updates).toHaveLength(sent);
			} else {
				expect(Math.max(...scattered.updates.slice(sent))).toBeGreaterThan(limits.MAX_UPDATE_BYTES);
			}
		}

		// The same amount of text in one run is one range to delete.
		let whole = room();
		paste(whole.editor, { "text/plain": "x".repeat(300_000) });
		await Promise.resolve();
		let sent = whole.updates.length;
		clear(whole.editor);
		await Promise.resolve();
		expect(whole.refused.count).toBe(0);
		expect(whole.updates.length).toBeGreaterThan(sent);
		expect(whole.updates.slice(sent).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(1024);

		// 40,000 separate items: more than the server takes at 20 bytes each, but not as Yjs writes them.
		let fewer = room();
		await fragmented(fewer, 80_000);
		sent = fewer.updates.length;
		clear(fewer.editor);
		await Promise.resolve();
		expect(fewer.refused.count).toBe(0);
		expect(fewer.updates.length).toBeGreaterThan(sent);
		expect(text(fewer.editor)).toBe("");
	},
	60_000,
);

it(
	"undoes a deletion of separate items too many to share, whether it takes letters from a text node or the node itself",
	async () => {
		let ways = {
			letters(editor: LexicalEditor) {
				editor.update(() => {
					let node = lexical.$getRoot().getFirstDescendant<import("lexical").TextNode>()!;
					node.select(4, node.getTextContentSize());
					(lexical.$getSelection() as import("lexical").RangeSelection).removeText();
				}, { discrete: true });
			},
			// Beside a letter of its own format, which keeps the paragraph.
			node(editor: LexicalEditor) {
				editor.update(
					() => lexical.$getRoot().getFirstDescendant()!.remove(),
					{ discrete: true },
				);
			},
		};
		for (let [way, edit] of Object.entries(ways)) {
			for (let checked of [false, true]) {
				let scattered = room(checked);
				await fragmented(scattered, 300_000);
				scattered.editor.update(() => {
					lexical.$getRoot().getFirstChild<import("lexical").ElementNode>()!.append(
						lexical.$createTextNode("z").toggleFormat("bold"),
					);
				}, { discrete: true });
				let kept = text(scattered.editor);
				let sent = scattered.updates.length;
				edit(scattered.editor);
				await Promise.resolve();
				if (checked) {
					expect({ way, refused: scattered.refused.count }).toEqual({ way, refused: 1 });
					expect(text(scattered.editor)).toBe(kept);
				} else {
					expect({
						way,
						largest: Math.max(...scattered.updates.slice(sent)) > limits.MAX_UPDATE_BYTES,
					})
						.toEqual({ way, largest: true });
				}
			}
		}
	},
	120_000,
);

it(
	"shares a deletion that the edit records as few ranges, however many other ranges the document holds",
	async () => {
		// Beside a paragraph left as 150,000 separate items, one of 185,000 letters in one run, taken out.
		let beside = room();
		await fragmented(beside, 300_000);
		beside.editor.update(() => {
			lexical.$getRoot().append(
				lexical.$createParagraphNode().append(lexical.$createTextNode("y".repeat(185_000))),
			);
		}, { discrete: true });
		await Promise.resolve();
		let sent = beside.updates.length;
		beside.editor.update(() => lexical.$getRoot().getLastChild()!.remove(), { discrete: true });
		await Promise.resolve();
		expect(beside.refused.count).toBe(0);
		expect(beside.updates.slice(sent).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(1024);

		// The same run, after those items in the same text, deleted from it.
		let after = room();
		await fragmented(after, 300_000);
		let start = 4 + 150_000;
		after.editor.update(() => {
			lexical.$getRoot().getFirstDescendant<import("lexical").TextNode>()!.select(start, start);
		}, { discrete: true });
		paste(after.editor, { "text/plain": "y".repeat(185_000) });
		await Promise.resolve();
		expect(text(after.editor)).toHaveLength(start + 185_000);
		sent = after.updates.length;
		after.editor.update(() => {
			lexical.$getRoot().getFirstDescendant<import("lexical").TextNode>()!.select(
				start,
				start + 185_000,
			);
			(lexical.$getSelection() as import("lexical").RangeSelection).removeText();
		}, { discrete: true });
		await Promise.resolve();
		expect(after.refused.count).toBe(0);
		expect(text(after.editor)).toHaveLength(start);
		expect(after.updates.slice(sent).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(1024);
	},
	60_000,
);

it("shares deleting all of a long document, whose items Yjs records as a few runs", async () => {
	for (let checked of [false, true]) {
		let { editor, updates, refused } = room(checked);
		// 12,000 paragraphs, 600 in each edit: some 170,000 items, each edit's in a row.
		for (let i = 0; i < 20; i++) {
			editor.update(() => {
				for (let j = 0; j < 600; j++) {
					lexical.$getRoot().append(
						lexical.$createParagraphNode().append(lexical.$createTextNode("a")),
					);
				}
			}, { discrete: true });
		}
		expect(refused.count).toBe(0);
		let sent = updates.length;
		clear(editor);
		await Promise.resolve();
		expect(refused.count).toBe(0);
		expect(text(editor)).toBe("");
		expect(Math.max(...updates.slice(sent))).toBeLessThan(64 * 1024);
	}
}, 60_000);

it("undoes a move of more than the server takes in one update, which the shared document gets anew", async () => {
	for (let checked of [false, true]) {
		let { editor, updates, refused } = room(checked);
		// Two paragraphs of 300 KiB each, each shared on its own, after "kept".
		for (let i = 0; i < 2; i++) {
			editor.update(() => {
				let paragraph = lexical.$createParagraphNode().append(
					lexical.$createTextNode("y".repeat(300 * 1024)),
				);
				lexical.$getRoot().append(paragraph);
			}, { discrete: true });
		}
		let sent = updates.length;
		// Both moved before "kept", in one edit.
		editor.update(() => {
			let [kept, first, second] = lexical.$getRoot().getChildren();
			kept!.insertBefore(first!);
			kept!.insertBefore(second!);
		}, { discrete: true });
		await Promise.resolve();
		if (checked) {
			expect(refused.count).toBe(1);
			expect(updates).toHaveLength(sent);
		} else {
			expect(Math.max(...updates.slice(sent))).toBeGreaterThan(limits.MAX_UPDATE_BYTES);
		}
	}
});

it("applies what comes from the shared document, however large", async () => {
	let { editor, refused } = room();
	editor.update(() => {
		lexical.$getRoot().append(
			lexical.$createParagraphNode().append(lexical.$createTextNode("y".repeat(600 * 1024))),
		);
	}, { discrete: true, tag: lexical.COLLABORATION_TAG });
	await Promise.resolve();

	expect(refused.count).toBe(0);
	// "kept", a blank line, and the new paragraph.
	expect(text(editor)).toHaveLength(4 + 2 + 600 * 1024);
});

it(
	"locks the document the moment saving pauses, and refuses a paste meanwhile before reading it",
	async () => {
		jest.useFakeTimers();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: wire(), doc });
		await provider.connect();
		let { editor, updates } = room();
		registerSaveLimits(editor, provider);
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
		expect(updates).toEqual([]);
		expect(text(editor)).toBe("kept");
		provider.disconnect();
	},
	60_000,
);
