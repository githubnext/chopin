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

/** The update that undoes an edit too large to share, which is not itself measured. */
const UNDONE_TAG = "plan-too-large";

/**
 * What a node adds to an update beyond what it says of itself (`exportJSON`): Lexical's binding
 * keeps its type and each property as attributes. Measured through the real binding, an empty
 * paragraph costs 55 bytes more than its JSON and a line of one letter 40 more, so each new node
 * is taken at more than either.
 */
const NODE_BYTES = 100;

const encoder = new TextEncoder();

/** The size of each of `keys` in `state`, as its JSON in UTF-8, or nothing for a node it lacks. */
function sizes(state: EditorState, keys: NodeKey[]): Map<NodeKey, number> {
	let found = new Map<NodeKey, number>();
	state.read(() => {
		for (let key of keys) {
			let node = $getNodeByKey(key);
			if (node) found.set(key, encoder.encode(JSON.stringify(node.exportJSON())).byteLength);
		}
	});
	return found;
}

/**
 * How much an update from `before` to `after` adds to the shared document, at most: each node it
 * made, in full, and what each node it changed grew by, each with what the binding keeps beside it.
 * Removing adds next to nothing.
 */
function addedBytes(
	before: EditorState,
	after: EditorState,
	dirtyLeaves: Set<NodeKey>,
	dirtyElements: Map<NodeKey, boolean>,
): number {
	let keys = [...dirtyLeaves, ...dirtyElements.keys()];
	let was = sizes(before, keys);
	let added = 0;
	for (let [key, size] of sizes(after, keys)) {
		let previous = was.get(key);
		if (previous === undefined) added += size + NODE_BYTES;
		else if (size > previous) added += size - previous + NODE_BYTES;
	}
	return added;
}

/**
 * Hand each of this editor's own updates to the shared document (`syncLexicalUpdateToYjs`), unless
 * it would add more than the server takes in one update: then the editor goes back to where it was,
 * and `tooLarge` is told. Returns what stops it.
 */
export function registerSync(
	editor: LexicalEditor,
	binding: Binding,
	provider: Provider,
	tooLarge: () => void,
): () => void {
	return editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) => {
			if (tags.has("skip-collab")) return;
			// What came from the shared document is in it already, and what undoes an edit adds nothing.
			let local = !tags.has(COLLABORATION_TAG) && !tags.has(UNDONE_TAG);
			if (
				local
				&& addedBytes(prevEditorState, editorState, dirtyLeaves, dirtyElements)
					> limits.MAX_UPDATE_BYTES
			) {
				editor.setEditorState(prevEditorState, { tag: UNDONE_TAG });
				tooLarge();
				return;
			}
			syncLexicalUpdateToYjs(
				binding,
				provider,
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
