/**
 * The shape of a figure in plan source: one image or fenced block, then its caption.
 *
 * Validation, import and export read a `Figure` through these, so the three agree on what a
 * figure and its caption are.
 */

import type { Nodes, Parent } from "mdast";
import type { MdxJsxTextElement } from "mdast-util-mdx-jsx";

export const FIGURE = "Figure";
export const CAPTION = "Caption";

/** The caption a paragraph holds and nothing else, if it holds one. */
export function captionOf(node: Nodes): MdxJsxTextElement | undefined {
	if (node.type !== "paragraph" || node.children.length !== 1) return undefined;
	let only = node.children[0]!;
	return only.type === "mdxJsxTextElement" && only.name === CAPTION ? only : undefined;
}

/** Whether a node is a caption or a paragraph with one among its inline content. */
export function holdsCaption(node: Nodes): boolean {
	if ((node.type === "mdxJsxTextElement" || node.type === "mdxJsxFlowElement")) {
		return node.name === CAPTION;
	}
	return node.type === "paragraph"
		&& node.children.some(child => child.type === "mdxJsxTextElement" && child.name === CAPTION);
}

/** An image alone in its paragraph, a sized image on its own line, or one fenced block. */
export function isFigureBody(node: Nodes): boolean {
	if (node.type === "code") return true;
	if (node.type === "mdxJsxFlowElement") return node.name === "Image";
	if (node.type !== "paragraph" || node.children.length !== 1) return false;
	let only = node.children[0]!;
	return only.type === "image" || (only.type === "mdxJsxTextElement" && only.name === "Image");
}

/** What inline content reads as, for measuring a caption. */
export function phrasingText(node: Nodes): string {
	if (node.type === "text" || node.type === "inlineCode" || node.type === "inlineMath") {
		return node.value;
	}
	let kids = (node as Parent).children ?? [];
	return kids.map(child => phrasingText(child as Nodes)).join("");
}
