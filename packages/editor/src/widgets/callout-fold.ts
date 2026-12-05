import { $setState } from "lexical";
import { calloutFoldState } from "@chopin/dialect";

import type { CalloutNode } from "@chopin/dialect";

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

/** Fold a callout to its title: closed, it shows its title and nothing of its body. */
export function $foldToTitle(callout: CalloutNode): void {
	$setState(callout, calloutFoldState, 0);
}

/** Unfold a callout: it shows every block, for every reader. */
export function $unfold(callout: CalloutNode): void {
	$setState(callout, calloutFoldState, null);
}
