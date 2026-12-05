import { $isRootNode } from "lexical";
import { $isCalloutNode, $isColumnNode, $isDetailsNode, $isTabNode } from "@chopin/dialect";

import type { LexicalNode } from "lexical";

/**
 * Whether a node holds blocks side by side: the document, a callout, a column, a tab or a
 * disclosure. Every block action asks this one question, so a new container is a block host
 * for all of them or for none.
 */
export function $isBlockHost(node: LexicalNode | null | undefined): boolean {
	return $isRootNode(node) || $isCalloutNode(node) || $isColumnNode(node) || $isTabNode(node)
		|| $isDetailsNode(node);
}
