import { $getState, $isElementNode } from "lexical";
import { PLAN_STATES } from "@chopin/dialect";

import type { LexicalNode } from "lexical";

/**
 * Read every state a node holds unread.
 *
 * A node that arrives through Yjs keeps its state as raw values until something reads them.
 * Lexical's Yjs binding writes a node anew whenever it moves, and then writes only the state this
 * client has read: moved unread, an image reached every other client, the server included, with
 * no source, which the server refuses, a fence with no language and a disclosure with no summary.
 * Reading it with its config makes it this client's to write.
 */
function $knowState(node: LexicalNode): void {
	let [unread] = node.getLatest().__state?.getInternalState() ?? [];
	for (let key of Object.keys(unread ?? {})) {
		let config = PLAN_STATES.get(key);
		if (config) $getState(node, config);
	}
}

/** Read the state of a node about to move, and of everything in it. */
export function $restate<T extends LexicalNode>(node: T): T {
	$knowState(node);
	if ($isElementNode(node)) { for (let child of node.getChildren()) $restate(child); }
	return node;
}
