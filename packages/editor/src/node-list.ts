/**
 * What a document's nodes say, in document order, kept current with work in proportion to each edit.
 *
 * A plugin that draws something for every code block, callout or tab group used to walk the whole
 * document after every update, a keystroke included, and hand React a new array of new objects, so
 * every block's controls rendered again for a character typed anywhere else. This keeps the list
 * that walk gives, and reads again only the parts of the tree an update touched.
 *
 * Lexical says what an update touched: writing a node clones it and marks it dirty, and marks every
 * element above it dirty too, so a node an update did not mark is the same object over the same
 * subtree as before. Lexical's reconciler skips such a node on that promise, and so does the binding
 * that sends edits to Yjs. Each element's share of the list is kept by key, with the node object it
 * was read from, and is used again while the element is unmarked and still that object. A value
 * read again that says what it said before is the object it was before, and a list in which nothing
 * changed is the array it was, so React sees a change only where there is one.
 *
 * That promise is checked rather than taken: an update in which a node changed without being marked
 * (a whole state put back with `setEditorState`), an update this list never saw, and a list grown
 * large with removed nodes' shares are all read again from the top. A pick may read only its node
 * and what is below it; anything else can change without marking the node.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { $getRoot, $isElementNode, mergeRegister } from "lexical";

import { trustsMarks } from "./trusts-marks";

import type { EditorState, LexicalEditor, LexicalNode, NodeKey } from "lexical";

/** One entry of the list: what one node says, named by that node's key. */
export type Said = { readonly key: NodeKey };

type Share<T> = { node: LexicalNode; items: readonly T[] };

type Marked = {
	dirtyElements: ReadonlyMap<NodeKey, boolean>;
	dirtyLeaves: ReadonlySet<NodeKey>;
};

export type NodeListOptions<T extends Said> = {
	/**
	 * What a node says, if anything. Read inside the editor state, and it may read only the node
	 * and what is below it: anything else can change without marking the node.
	 */
	pick: (node: LexicalNode) => T | undefined;
	/** Whether two values of one node say the same thing. Every field compared with `Object.is` unless given. */
	same?: (before: T, after: T) => boolean;
	/** The list, once on registering and then each time it changes. */
	onChange: (list: readonly T[]) => void;
	/**
	 * Told when `pick` throws, which then leaves the list as it was and reads it whole next time.
	 * Without it the error is thrown on, out of the update listener.
	 */
	onError?: (error: unknown) => void;
	/** Counts each reading, for tests that hold the work to the edit. */
	stats?: NodeListStats;
};

/** How many times the list was read whole or in part, and how many nodes those readings visited. */
export type NodeListStats = { whole: number; partial: number; visited: number };

const NONE: readonly never[] = [];

export function sameFields<T extends object>(before: T, after: T): boolean {
	let keys = Object.keys(after) as (keyof T)[];
	return Object.keys(before).length === keys.length
		&& keys.every(key => Object.hasOwn(before, key) && Object.is(before[key], after[key]));
}

/**
 * Keeps `onChange` given the list a walk of the whole document with `pick` gives, in document
 * order, reading again only what each update marked. Returns the function that stops it.
 */
export function registerNodeList<T extends Said>(
	editor: LexicalEditor,
	{ pick, same = sameFields, onChange, onError, stats }: NodeListOptions<T>,
): () => void {
	let shares = new Map<NodeKey, Share<T>>();
	let values = new Map<NodeKey, T>();
	let list: readonly T[] = NONE;
	let last: EditorState | undefined;

	let read = (state: EditorState, marked: Marked | undefined): boolean => {
		if (!marked) shares.clear();
		let visit = (node: LexicalNode): readonly T[] => {
			if (stats) stats.visited++;
			let key = node.getKey();
			let share = shares.get(key);
			if (
				marked && share?.node === node && !marked.dirtyElements.has(key)
				&& !marked.dirtyLeaves.has(key)
			) {
				return share.items;
			}
			let fresh = pick(node);
			let before = fresh && values.get(fresh.key);
			let own = before && fresh && same(before, fresh) ? before : fresh;
			if (!$isElementNode(node)) return own ? [own] : NONE;
			let items: T[] = own ? [own] : [];
			for (let child of node.getChildren()) {
				for (let item of visit(child)) items.push(item);
			}
			shares.set(key, { node, items });
			return items;
		};
		let next = state.read(() => visit($getRoot()));
		last = state;
		if (stats) {
			if (marked) stats.partial++;
			else stats.whole++;
		}
		// Removed nodes' shares are never asked for again: once they outnumber the live ones, start over.
		if (shares.size > 2 * state._nodeMap.size + 64) shares.clear();
		if (next.length === list.length && next.every((item, index) => item === list[index])) {
			return false;
		}
		list = next;
		values = new Map(next.map(item => [item.key, item]));
		return true;
	};

	let guarded = (state: EditorState, marked: Marked | undefined): boolean => {
		if (!onError) return read(state, marked);
		try {
			return read(state, marked);
		} catch (error) {
			shares.clear();
			last = undefined;
			onError(error);
			return false;
		}
	};

	guarded(editor.getEditorState(), undefined);
	onChange(list);
	return editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, prevEditorState }) => {
			let marked = { dirtyElements, dirtyLeaves };
			let trusted = prevEditorState === last
				&& trustsMarks({ dirtyElements, dirtyLeaves, editorState, prevEditorState });
			// A selection moving marks nothing, and nothing a pick may read changed.
			if (trusted && dirtyElements.size === 0 && dirtyLeaves.size === 0) {
				last = editorState;
				return;
			}
			if (guarded(editorState, trusted ? marked : undefined)) onChange(list);
		},
	);
}

/** The list `registerNodeList` keeps, as React state. `pick` and `same` are read once. */
export function useNodeList<T extends Said>(
	editor: LexicalEditor,
	pick: (node: LexicalNode) => T | undefined,
	same?: (before: T, after: T) => boolean,
): readonly T[] {
	let [list, setList] = useState<readonly T[]>(NONE);
	let options = useRef({ pick, same });
	useEffect(() => {
		let { pick, same } = options.current;
		return registerNodeList(editor, { pick, same, onChange: setList });
	}, [editor]);
	return list;
}

/**
 * Each of these nodes' elements, as a map that stays the same object until one of them changes.
 *
 * A node's element is not part of its value: Lexical draws a node anew when `updateDOM` asks for
 * it and when it reconciles everything again, as it does when the editor's root element is put back,
 * and what a plugin put on or portalled into the old element is gone with it. (A block moved to
 * another parent keeps its element.) A view kept while its node's value holds has to be told about a
 * new element too.
 */
export function useElements(
	editor: LexicalEditor,
	keys: readonly NodeKey[],
): ReadonlyMap<NodeKey, HTMLElement | null> {
	let latest = useRef(keys);
	latest.current = keys;
	let held = useRef<ReadonlyMap<NodeKey, HTMLElement | null>>(new Map());
	let subscribe = useCallback(
		(changed: () => void) =>
			mergeRegister(editor.registerUpdateListener(changed), editor.registerRootListener(changed)),
		[editor],
	);
	let snapshot = useCallback(() => {
		let wanted = latest.current;
		let before = held.current;
		if (
			before.size === wanted.length
			&& wanted.every(key => before.has(key) && before.get(key) === editor.getElementByKey(key))
		) {
			return before;
		}
		let next = new Map(wanted.map(key => [key, editor.getElementByKey(key)]));
		held.current = next;
		return next;
	}, [editor]);
	return useSyncExternalStore(subscribe, snapshot, snapshot);
}
