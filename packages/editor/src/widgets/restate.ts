import { $isElementNode } from "lexical";

import type { LexicalNode } from "lexical";

/**
 * Set a moved node's state again, and that of everything in it.
 *
 * Lexical's Yjs binding writes a moved node into the shared document anew, and writes only the
 * node state this client has read or set; a node that arrived from Yjs and was never read
 * carries its state unread. Moved as it was, an image reached every other client, the server
 * included, with no source, which the server refuses, and a fence with no language. Setting each
 * value again makes all of it this client's to write.
 */
export function $restate(node: LexicalNode): LexicalNode {
	if (node.getLatest().__state) {
		node.getWritable().updateFromJSON(
			node.exportJSON() as Parameters<typeof node.updateFromJSON>[0],
		);
	}
	if ($isElementNode(node)) { for (let child of node.getChildren()) $restate(child); }
	return node;
}
