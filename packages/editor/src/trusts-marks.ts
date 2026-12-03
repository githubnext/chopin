import type { EditorState, LexicalNode, NodeKey } from "lexical";

type Commit = {
	dirtyElements: Map<NodeKey, boolean>;
	dirtyLeaves: Set<NodeKey>;
	editorState: EditorState;
	prevEditorState: EditorState;
};

/**
 * One answer per commit, however many listeners ask. Kept with everything it was read from, since
 * Lexical commits the same state again against another one (`setRootElement` does, against an empty
 * state and with no marks); every listener of one commit is handed the same four objects. Held
 * weakly, as the state is: a strong hold on the state before would keep every state of the session.
 */
const answers = new WeakMap<
	EditorState,
	{
		prevEditorState: WeakRef<EditorState>;
		dirtyElements: WeakRef<Map<NodeKey, boolean>>;
		dirtyLeaves: WeakRef<Set<NodeKey>>;
		trusted: boolean;
	}
>();

/**
 * Whether an update's dirty marks name every node it changed, so a listener may look at those
 * alone. An ordinary update keeps each node it did not touch as the same object and marks each one
 * it did, with its ancestors, a removed one included; `setEditorState` swaps in other nodes and
 * marks only the root.
 */
export function trustsMarks(commit: Commit): boolean {
	let { dirtyElements, dirtyLeaves, editorState, prevEditorState } = commit;
	let known = answers.get(editorState);
	if (
		known?.prevEditorState.deref() === prevEditorState
		&& known.dirtyElements.deref() === dirtyElements && known.dirtyLeaves.deref() === dirtyLeaves
	) {
		return known.trusted;
	}
	let trusted = marksAll(commit);
	answers.set(editorState, {
		prevEditorState: new WeakRef(prevEditorState),
		dirtyElements: new WeakRef(dirtyElements),
		dirtyLeaves: new WeakRef(dirtyLeaves),
		trusted,
	});
	return trusted;
}

function marksAll({ dirtyElements, dirtyLeaves, editorState, prevEditorState }: Commit): boolean {
	let before = prevEditorState._nodeMap;
	let after = editorState._nodeMap;
	let marked = (key: NodeKey) => dirtyElements.has(key) || dirtyLeaves.has(key);
	for (let [key, node] of after) {
		if (before.get(key) !== node && !marked(key)) return false;
	}
	// A node gone unmarked was removed without saying so, unless it went with a container that was
	// marked as it was removed: Lexical drops a removed container's children without marks.
	for (let [key, node] of before) {
		if (after.has(key) || marked(key)) continue;
		let held = node as LexicalNode & { __slotHost?: NodeKey | null };
		let parent = held.__parent ?? held.__slotHost ?? null;
		if (parent === null || after.has(parent)) return false;
	}
	return true;
}
