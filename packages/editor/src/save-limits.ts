/**
 * What the editor takes in, as far as it can be saved.
 *
 * The provider pauses past `PAUSE_BYTES` unsaved (`PlanProvider.paused`), and the document is
 * locked while it does. The lock is React state, applied after a render, so it is also applied here
 * at once, before any further input reaches the document.
 *
 * And one edit can carry more than any lock can stop: a paste, a drop or a Markdown conversion is a
 * single update, and the server refuses one larger than `MAX_UPDATE_BYTES` for good, after which
 * nothing this tab sends again can be saved. What an edit adds is known only once the editor has
 * made it, from whichever form of the clipboard it took; it reaches the shared document only when
 * `registerSync` hands it over. So that is where it is measured, and one too large is undone in
 * the editor before the shared document, or anyone else, ever has it.
 */

import { syncLexicalUpdateToYjs } from "@lexical/yjs";
import {
	$getNodeByKey,
	$isTextNode,
	COLLABORATION_TAG,
	COMMAND_PRIORITY_CRITICAL,
	DROP_COMMAND,
	mergeRegister,
	PASTE_COMMAND,
} from "lexical";
import { limits } from "@chopin/dialect";

import type { Binding, Provider } from "@lexical/yjs";
import type { EditorState, LexicalEditor, NodeKey } from "lexical";
import type { PlanProvider } from "./provider";

/** The update that undoes an edit too large to share, which the shared document never had. */
const UNDONE_TAG = "plan-too-large";

/**
 * What a node adds to an update beyond what it says of itself (`exportJSON`): Lexical's binding
 * keeps its type and each property as attributes. Measured through the real binding, an empty
 * paragraph costs 55 bytes more than its JSON and a line of one letter 40 more, so each new or
 * changed node is taken at more than either.
 */
const NODE_BYTES = 100;

const encoder = new TextEncoder();

function bytes(text: string): number {
	return encoder.encode(text).byteLength;
}

/** A node as the binding writes it: the text of a text node, and everything else it says of itself. */
type Written = { text: string; rest: string };

/** Each of `keys` in `state` as the binding writes it, or nothing for a node it lacks. */
function written(state: EditorState, keys: NodeKey[]): Map<NodeKey, Written> {
	let found = new Map<NodeKey, Written>();
	state.read(() => {
		for (let key of keys) {
			let node = $getNodeByKey(key);
			if (!node) continue;
			let json = node.exportJSON();
			let text = $isTextNode(node) ? node.getTextContent() : "";
			found.set(key, { text, rest: JSON.stringify(text ? { ...json, text: "" } : json) });
		}
	});
	return found;
}

/**
 * The text the binding inserts when a text node goes from `before` to `after`: what lies between
 * the parts they share at the start and at the end (`simpleDiffWithCursor` in `@lexical/yjs`), as
 * split with the caret at either end, whichever inserts more.
 */
function inserted(before: string, after: string): string {
	let most = "";
	for (let cursor of [0, Infinity]) {
		let left = 0;
		let right = 0;
		while (
			left < before.length && left < after.length && before[left] === after[left] && left < cursor
		) left++;
		while (
			right + left < before.length && right + left < after.length
			&& before[before.length - right - 1] === after[after.length - right - 1]
		) {
			right++;
		}
		while (
			right + left < before.length && right + left < after.length && before[left] === after[left]
		) left++;
		let insert = after.slice(left, after.length - right);
		if (insert.length > most.length) most = insert;
	}
	return most;
}

/**
 * How much an update from `before` to `after` adds to the shared document, at most: each node it
 * made, in full; for each text node it changed, the text the binding inserts; and for each node
 * whose properties changed, all of them; each with what the binding keeps beside it. Removing adds
 * next to nothing.
 */
function addedBytes(
	before: EditorState,
	after: EditorState,
	dirtyLeaves: Set<NodeKey>,
	dirtyElements: Map<NodeKey, boolean>,
): number {
	let keys = [...dirtyLeaves, ...dirtyElements.keys()];
	let was = written(before, keys);
	let added = 0;
	for (let [key, now] of written(after, keys)) {
		let then = was.get(key);
		if (!then) {
			added += bytes(now.text) + bytes(now.rest) + NODE_BYTES;
			continue;
		}
		if (now.text !== then.text) added += bytes(inserted(then.text, now.text)) + NODE_BYTES;
		if (now.rest !== then.rest) added += bytes(now.rest) + NODE_BYTES;
	}
	return added;
}

/**
 * Hand each of this editor's own updates to the shared document (`syncLexicalUpdateToYjs`), unless
 * it would add more than the server takes in one update: then the editor goes back to where it was,
 * which the shared document never had otherwise, and `tooLarge` is told. Returns what stops it.
 */
export function registerSync(
	editor: LexicalEditor,
	binding: Binding,
	provider: Provider,
	tooLarge: () => void,
): () => void {
	// While an edit is being undone, the state the shared document has.
	let shared: EditorState | undefined;
	return editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) => {
			if (tags.has("skip-collab")) return;
			// Going back from an edit undone: the shared document has what the editor went back to, never
			// the edit, so anything made since (Lexical may fold it into the same update) goes on from there.
			let from = tags.has(UNDONE_TAG) && shared ? shared : prevEditorState;
			if (tags.has(UNDONE_TAG)) shared = undefined;
			// What came from the shared document is in it already.
			if (
				!tags.has(COLLABORATION_TAG)
				&& addedBytes(from, editorState, dirtyLeaves, dirtyElements) > limits.MAX_UPDATE_BYTES
			) {
				shared = from;
				editor.setEditorState(from, { tag: UNDONE_TAG });
				tooLarge();
				return;
			}
			syncLexicalUpdateToYjs(
				binding,
				provider,
				from,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			);
		},
	);
}

/**
 * Lock `editor` as soon as `provider` pauses, and refuse a paste or drop while it is paused, before
 * anything of it is read. Returns what undoes both.
 */
export function registerSaveLimits(
	editor: LexicalEditor,
	provider: Pick<PlanProvider, "paused" | "on" | "off">,
): () => void {
	let paused = (value: boolean) => {
		if (value) editor.setEditable(false);
	};
	// The host already says why nothing goes in.
	let refuse = (event: Event): boolean => {
		if (!provider.paused) return false;
		event.preventDefault();
		return true;
	};
	provider.on("paused", paused);
	return mergeRegister(
		() => provider.off("paused", paused),
		editor.registerCommand(PASTE_COMMAND, refuse, COMMAND_PRIORITY_CRITICAL),
		editor.registerCommand(DROP_COMMAND, refuse, COMMAND_PRIORITY_CRITICAL),
	);
}
