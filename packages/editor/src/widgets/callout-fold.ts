import { $setState, createCommand } from "lexical";
import { calloutFoldState } from "@chopin/dialect";

import type { CalloutNode } from "@chopin/dialect";
import type { LexicalCommand, NodeKey } from "lexical";

/**
 * Close a callout in this reader's view, as Show less does: a person who has just chosen how it
 * folds sees it folded that way.
 */
export const CLOSE_CALLOUT_COMMAND: LexicalCommand<NodeKey> = createCommand("CLOSE_CALLOUT");

/**
 * Whether a callout shows only its leading blocks, or none, its title alone.
 *
 * Folding is a view preference: the document's `fold` says how many blocks lead,
 * and each reader opens the rest for themselves. A caret inside a hidden block
 * always opens it, so nobody types into something they cannot see.
 */
export type Fold = "none" | "folded" | "open";

export function foldOf(
	{ fold, blocks, opened, caret }: {
		/** Leading blocks the document keeps visible, 0 for only the title; null never folds. */
		fold: number | null;
		/** Blocks in the callout's body. */
		blocks: number;
		/** The reader opened it. */
		opened: boolean;
		/** Index of the body block holding the caret, if it is in this callout. */
		caret?: number;
	},
): Fold {
	if (fold === null || blocks <= fold) return "none";
	if (opened || (caret !== undefined && caret >= fold)) return "open";
	return "folded";
}

/**
 * Set how many of a callout's leading blocks stay in view when it is closed, for every reader: 0
 * for its title alone, and null to unfold it, so it shows every block.
 */
export function $setFold(callout: CalloutNode, fold: number | null): void {
	$setState(callout, calloutFoldState, fold);
}
