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
	$isElementNode,
	$isTextNode,
	COLLABORATION_TAG,
	COMMAND_PRIORITY_CRITICAL,
	DROP_COMMAND,
	mergeRegister,
	PASTE_COMMAND,
} from "lexical";
import { limits } from "@chopin/dialect";

import type { Binding, Provider } from "@lexical/yjs";
import type * as Y from "yjs";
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

/**
 * What one deleted range adds to an update, at most: Yjs records a deletion as a clock and a length
 * for each run of what it removes, each at most 5 bytes.
 */
const RANGE_BYTES = 10;

const encoder = new TextEncoder();

function bytes(text: string): number {
	return encoder.encode(text).byteLength;
}

/** A node as the binding writes it: its text, if a text node, everything else it says of itself, and its children's keys. */
type Written = { text: string; rest: string; keys: number; children: NodeKey[] };

/** Each node of `state` reached from `keys`, as the binding writes it, with those under `under`. */
function written(
	state: EditorState,
	keys: Iterable<NodeKey>,
	under: Iterable<NodeKey> = [],
): Map<NodeKey, Written> {
	let found = new Map<NodeKey, Written>();
	state.read(() => {
		let visit = (key: NodeKey, deep: boolean) => {
			if (found.has(key)) return;
			let node = $getNodeByKey(key);
			if (!node) return;
			let json = node.exportJSON() as Record<string, unknown>;
			let text = $isTextNode(node) ? node.getTextContent() : "";
			let children = $isElementNode(node) ? node.getChildrenKeys() : [];
			let rest = JSON.stringify(text ? { ...json, text: "" } : json);
			found.set(key, { text, rest, keys: Object.keys(json).length, children });
			if (deep) { for (let child of children) visit(child, true); }
		};
		for (let key of keys) visit(key, false);
		for (let key of under) visit(key, true);
	});
	return found;
}

/**
 * Where the binding splits a text node's change from `before` to `after` (`simpleDiffWithCursor` in
 * `@lexical/yjs`), with the caret at either end: the most it inserts, and the most it removes.
 */
function change(before: string, after: string): { insert: string; remove: number } {
	let most = { insert: "", remove: 0 };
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
		if (insert.length > most.insert.length) most.insert = insert;
		most.remove = Math.max(most.remove, before.length - left - right);
	}
	return most;
}

/** The items of `doc` not yet deleted: no deletion can record more ranges than there are. */
function liveItems(doc: Y.Doc): number {
	let live = 0;
	for (let structs of doc.store.clients.values()) {
		for (let struct of structs) if (!struct.deleted) live++;
	}
	return live;
}

/**
 * How large the update from `before` to `after` can be, at most, as the binding writes it to `doc`.
 *
 * What it inserts: each node put under another, in full, with all beneath it, whether new or moved,
 * as the binding writes a moved node anew; for each text node changed in place, the text the binding
 * inserts; and for each node whose properties changed, all of them; each with what the binding
 * keeps beside it.
 *
 * What it deletes: a range for each item removed, at most, and no more items than are removed nor
 * than the document holds. An item is at least one unit of what the binding writes (an embedded
 * node, a letter, a property), so the units a change removes count the items it can remove.
 */
function updateBytes(
	before: EditorState,
	after: EditorState,
	doc: Y.Doc,
	dirtyLeaves: Set<NodeKey>,
	dirtyElements: Map<NodeKey, boolean>,
): number {
	let dirty = [...dirtyLeaves, ...dirtyElements.keys()];
	let then = written(before, dirty);
	let now = written(after, dirty);
	// The children each dirty element writes anew or takes out, as the binding walks them
	// (`syncChildrenFromLexical` in `@lexical/yjs`): a child out of its place is written anew.
	let added: NodeKey[] = [];
	let removed: NodeKey[] = [];
	for (let key of dirtyElements.keys()) {
		let next = now.get(key)?.children;
		if (!next) continue;
		let prev = then.get(key)?.children ?? [];
		let had = new Set(prev);
		let has = new Set(next);
		let i = 0;
		let j = 0;
		while (i < prev.length && j < next.length) {
			if (prev[i] === next[j]) {
				i++;
				j++;
			} else if (!has.has(prev[i]!)) {
				removed.push(prev[i++]!);
			} else {
				added.push(next[j++]!);
				if (had.has(next[j - 1]!)) removed.push(prev[i++]!);
			}
		}
		for (; j < next.length && i >= prev.length; j++) added.push(next[j]!);
		for (; i < prev.length && j >= next.length; i++) removed.push(prev[i]!);
	}
	let put = written(after, [], added);
	let taken = written(before, [], removed);

	let inserted = 0;
	for (let node of put.values()) inserted += bytes(node.text) + bytes(node.rest) + NODE_BYTES;
	let units = 0;
	for (let node of taken.values()) units += 1 + node.text.length + node.keys;
	for (let [key, node] of now) {
		if (put.has(key)) continue;
		let was = then.get(key);
		if (!was) {
			inserted += bytes(node.text) + bytes(node.rest) + NODE_BYTES;
			continue;
		}
		if (node.text !== was.text) {
			let { insert, remove } = change(was.text, node.text);
			inserted += bytes(insert) + NODE_BYTES;
			units += remove;
		}
		if (node.rest !== was.rest) inserted += bytes(node.rest) + NODE_BYTES;
	}
	// Counted only when the units alone could be too many, as it reads the whole document.
	let ranges = inserted + units * RANGE_BYTES > limits.MAX_UPDATE_BYTES
		? Math.min(units, liveItems(doc))
		: units;
	return inserted + ranges * RANGE_BYTES + NODE_BYTES;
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
				&& updateBytes(from, editorState, binding.doc, dirtyLeaves, dirtyElements)
					> limits.MAX_UPDATE_BYTES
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
