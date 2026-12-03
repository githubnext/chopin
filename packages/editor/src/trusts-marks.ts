import type { EditorState, NodeKey } from "lexical";

type Commit = {
	dirtyElements: Map<NodeKey, boolean>;
	dirtyLeaves: Set<NodeKey>;
	editorState: EditorState;
	prevEditorState: EditorState;
};

/** One answer per committed state, however many listeners ask. */
const answers = new WeakMap<EditorState, boolean>();

/**
 * Whether an update's dirty marks name every node it changed, so a listener may look at those
 * alone. An ordinary update keeps each node it did not touch as the same object and marks each one
 * it did, with its ancestors; `setEditorState` swaps in other nodes and marks only the root.
 */
export function trustsMarks(
	{ dirtyElements, dirtyLeaves, editorState, prevEditorState }: Commit,
): boolean {
	let known = answers.get(editorState);
	if (known !== undefined) return known;
	let before = prevEditorState._nodeMap;
	let trusted = true;
	for (let [key, node] of editorState._nodeMap) {
		if (before.get(key) !== node && !dirtyElements.has(key) && !dirtyLeaves.has(key)) {
			trusted = false;
			break;
		}
	}
	answers.set(editorState, trusted);
	return trusted;
}
