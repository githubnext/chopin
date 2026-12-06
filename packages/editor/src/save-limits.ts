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
	$getSelection,
	$isElementNode,
	$isRangeSelection,
	$isTextNode,
	COLLABORATION_TAG,
	COMMAND_PRIORITY_CRITICAL,
	DROP_COMMAND,
	mergeRegister,
	PASTE_COMMAND,
} from "lexical";
import * as Y from "yjs";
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

/**
 * What deleting one item adds to an update, at most. Yjs records what an update deletes as runs of
 * items, each a clock and a length, under the id of the client that made them and a count of its
 * runs, each at most 5 bytes; one item is at most one run.
 */
const DELETED_BYTES = 20;

const encoder = new TextEncoder();

function bytes(text: string): number {
	return encoder.encode(text).byteLength;
}

/** A node as the binding writes it: its text, if a text node, everything else it says of itself, and its children's keys. */
type Written = { text: string; rest: string; children: NodeKey[] };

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
			found.set(key, { text, rest, children });
			if (deep) { for (let child of children) visit(child, true); }
		};
		for (let key of keys) visit(key, false);
		for (let key of under) visit(key, true);
	});
	return found;
}

/**
 * How the binding splits a text node's change from `before` to `after`, with the caret at `cursor`
 * (`simpleDiffWithCursor` in `@lexical/yjs`): it removes `remove` letters from `index`, and inserts
 * `insert` there.
 */
function change(
	before: string,
	after: string,
	cursor: number,
): { index: number; remove: number; insert: string } {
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
	return {
		index: left,
		remove: before.length - left - right,
		insert: after.slice(left, after.length - right),
	};
}

/** A node as the binding keeps it in the shared document. */
type Collab = NonNullable<ReturnType<Binding["collabNodeMap"]["get"]>>;

/** The shared type the binding keeps `node` in, whose item is its place in its parent's text. */
function shared(node: Collab): { _item: Y.Item | null; _map: Map<string, Y.Item> } {
	return "_xmlText" in node ? node._xmlText : "_xmlElem" in node ? node._xmlElem : node._map;
}

/** A run of one client's items, as Yjs records a deletion. */
type Run = { client: number; clock: number; len: number };

/** What deleting `item` deletes, unless it is deleted already: it, and all within a type it holds. */
function deleting(item: Y.Item | null, runs: Run[]): void {
	if (!item || item.deleted) return;
	runs.push({ client: item.id.client, clock: item.id.clock, len: item.length });
	if (!(item.content instanceof Y.ContentType)) return;
	let { type } = item.content;
	for (let child = type._start; child; child = child.right) deleting(child, runs);
	for (let child of type._map.values()) deleting(child, runs);
}

/** What the binding deletes to take `node` out: its place, all within it, and a text node's text. */
function removing(node: Collab, runs: Run[]): void {
	let place = shared(node)._item;
	deleting(place, runs);
	let left = "_text" in node ? node._text.length : 0;
	for (let item = place?.right; item && left > 0; item = item.right) {
		if (item.deleted || !item.countable) continue;
		deleting(item, runs);
		left -= item.length;
	}
}

/** What the binding deletes to remove `remove` letters from `index` of text node `node`. */
function cutting(node: Collab, index: number, remove: number, runs: Run[]): void {
	let at = 0;
	for (let item = shared(node)._item?.right; item && at < index + remove; item = item.right) {
		if (item.deleted || !item.countable) continue;
		let from = Math.max(at, index);
		let to = Math.min(at + item.length, index + remove);
		if (from < to) {
			runs.push({ client: item.id.client, clock: item.id.clock + from - at, len: to - from });
		}
		at += item.length;
	}
}

/** The items a change of `node`'s properties can delete: each property's, and each of its state's. */
function properties(node: Collab): number {
	let count = 0;
	for (let item of shared(node)._map.values()) {
		if (item.deleted) continue;
		count++;
		if (!(item.content instanceof Y.ContentType)) continue;
		for (let state of item.content.type._map.values()) if (!state.deleted) count++;
	}
	return count;
}

/** The bytes of `n` written as Yjs writes a number. */
function uint(n: number): number {
	let size = 1;
	for (; n > 0x7f; size++) n = Math.floor(n / 0x80);
	return size;
}

/** The bytes of an update's record of `runs`, as Yjs writes it once it merges those that touch (`writeDeleteSet`). */
function encoded(runs: Run[]): number {
	let clients = new Map<number, Run[]>();
	for (let run of runs) {
		let own = clients.get(run.client);
		if (own) own.push(run);
		else clients.set(run.client, [run]);
	}
	let size = uint(clients.size);
	for (let [client, own] of clients) {
		own.sort((a, b) => a.clock - b.clock);
		let count = 0;
		for (let i = 0; i < own.length; count++) {
			let { clock, len } = own[i]!;
			let end = clock + len;
			for (i++; i < own.length && own[i]!.clock <= end; i++) {
				end = Math.max(end, own[i]!.clock + own[i]!.len);
			}
			size += uint(clock) + uint(end - clock);
		}
		size += uint(client) + uint(count);
	}
	return size;
}

/**
 * How large the update from `before` to `after` can be, at most, as `binding` writes it.
 *
 * What it inserts: each node put under another, in full, with all beneath it, whether new or moved,
 * as the binding writes a moved node anew; for each text node changed in place, the text the binding
 * inserts; and for each node whose properties changed, all of them; each with what the binding
 * keeps beside it.
 *
 * What it deletes: each item of the shared document that a node taken out holds, or that holds the
 * letters a text node loses, and, for each node whose properties changed, each of their items. That
 * is counted at the most an item can add, and, only if that could be too much, as Yjs writes it,
 * which finds where each text node's letters are.
 */
function updateBytes(
	before: EditorState,
	after: EditorState,
	binding: Binding,
	dirtyLeaves: Set<NodeKey>,
	dirtyElements: Map<NodeKey, boolean>,
): number {
	let dirty = [...dirtyLeaves, ...dirtyElements.keys()];
	let then = written(before, dirty);
	let now = written(after, dirty);
	// The children each dirty element writes anew or takes out, as the binding walks them
	// (`syncChildrenFromLexical` in `@lexical/yjs`): a child out of its place is written anew.
	let added: NodeKey[] = [];
	let removed: [parent: NodeKey, child: NodeKey][] = [];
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
				removed.push([key, prev[i++]!]);
			} else {
				added.push(next[j++]!);
				if (had.has(next[j - 1]!)) removed.push([key, prev[i++]!]);
			}
		}
		for (; j < next.length && i >= prev.length; j++) added.push(next[j]!);
		for (; i < prev.length && j >= next.length; i++) removed.push([key, prev[i]!]);
	}
	let put = written(after, [], added);

	let inserted = 0;
	for (let node of put.values()) inserted += bytes(node.text) + bytes(node.rest) + NODE_BYTES;
	let runs: Run[] = [];
	for (let [parent, key] of removed) {
		let node = binding.collabNodeMap.get(key);
		// What a node written anew had is taken out with its old place.
		if (node && !put.has(parent)) removing(node, runs);
	}
	let cuts: { node: Collab; index: number; remove: number }[] = [];
	let letters = 0;
	let props = 0;
	after.read(() => {
		let selection = $getSelection();
		for (let [key, node] of now) {
			if (put.has(key)) continue;
			let was = then.get(key);
			if (!was) {
				inserted += bytes(node.text) + bytes(node.rest) + NODE_BYTES;
				continue;
			}
			let collab = binding.collabNodeMap.get(key);
			if (node.text !== was.text) {
				let cursor = $isRangeSelection(selection) && selection.isCollapsed()
						&& selection.anchor.key === key
					? selection.anchor.offset
					: node.text.length;
				let { index, remove, insert } = change(was.text, node.text, cursor);
				inserted += bytes(insert) + NODE_BYTES;
				if (collab) cuts.push({ node: collab, index, remove });
				letters += remove;
			}
			if (node.rest !== was.rest) {
				inserted += bytes(node.rest) + NODE_BYTES;
				if (collab) props += properties(collab);
			}
		}
	});
	let most = inserted + (runs.length + letters + props) * DELETED_BYTES + NODE_BYTES;
	if (most <= limits.MAX_UPDATE_BYTES) return most;
	for (let { node, index, remove } of cuts) cutting(node, index, remove, runs);
	return inserted + encoded(runs) + props * DELETED_BYTES + NODE_BYTES;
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
				&& updateBytes(from, editorState, binding, dirtyLeaves, dirtyElements)
					> limits.MAX_UPDATE_BYTES
			) {
				shared = from;
				editor.setEditorState(from, { tag: UNDONE_TAG });
				// Set from an update listener, the state waits for the next update: this one, at once.
				editor.update(() => {}, { discrete: true });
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
