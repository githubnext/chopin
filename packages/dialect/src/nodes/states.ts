/**
 * Every node state the dialect keeps, and reading it as it arrives.
 *
 * A node that arrives through Yjs holds its state as raw values until something reads them with
 * their config. Lexical's Yjs binding writes only read state when it writes a node anew, which it
 * does whenever the node moves: by a drag, a key, or Lexical's own edits, such as a line made a
 * heading or a list item indented. A move of state no one has read drops it for everyone else, the
 * server included, which then refuses an image with no source.
 */

import { $getNodeByKey, $getState, $isElementNode, COLLABORATION_TAG, HISTORIC_TAG } from "lexical";

import { calloutFoldState } from "./callout-fold";
import { labelState, titleState, typeState } from "./containers";
import {
	altState,
	identifierState,
	imageWidthState,
	inlineState,
	languageState,
	metaState,
	srcState,
} from "./content";
import { decisionState } from "./decision";
import { summaryState } from "./details";
import { experimentDecisionState, experimentState, viewState } from "./experiment";
import { idState } from "./identity";
import { questionnaireState } from "./questionnaire";
import { alignState } from "./table";

import type { AnyStateConfig, LexicalEditor, LexicalNode } from "lexical";

export const PLAN_STATES: ReadonlyMap<string, AnyStateConfig> = new Map(
	[
		idState,
		labelState,
		typeState,
		titleState,
		calloutFoldState,
		languageState,
		metaState,
		inlineState,
		srcState,
		altState,
		imageWidthState,
		identifierState,
		summaryState,
		alignState,
		questionnaireState,
		decisionState,
		experimentState,
		viewState,
		experimentDecisionState,
	].map((config): [string, AnyStateConfig] => [config.key, config]),
);

/** Read every state a node holds unread, with its config, so a move writes it whole. */
function $know(node: LexicalNode): void {
	let [unread] = node.getLatest().__state?.getInternalState() ?? [];
	for (let key of Object.keys(unread ?? {})) {
		let config = PLAN_STATES.get(key);
		if (config) $getState(node, config);
	}
}

/** Read the state of a node about to move, and of everything in it. */
export function $restate<T extends LexicalNode>(node: T): T {
	$know(node);
	if ($isElementNode(node)) { for (let child of node.getChildren()) $restate(child); }
	return node;
}

/**
 * Read the state of every node that arrives through Yjs, remote or undone, as it arrives: before
 * anything can move it, since an update asked for while Lexical tells its listeners waits for
 * them all. Reading sends nothing to Yjs, and costs what the update changed.
 */
export function registerStateReading(editor: LexicalEditor): () => void {
	return editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState, tags }) => {
		if (!tags.has(COLLABORATION_TAG) && !tags.has(HISTORIC_TAG)) return;
		editorState.read(() => {
			for (let key of dirtyElements.keys()) {
				let node = $getNodeByKey(key);
				if (node) $know(node);
			}
			for (let key of dirtyLeaves) {
				let node = $getNodeByKey(key);
				if (node) $know(node);
			}
		});
	});
}
