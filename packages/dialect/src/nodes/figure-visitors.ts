/**
 * MDAST <-> Lexical visitors for figures and their captions.
 *
 * In source a caption is `<Caption>…</Caption>` alone in the figure's last paragraph; in Lexical
 * it is its own element holding that inline content, so the paragraph around it exists only in
 * source.
 */

import {
	$createFigureCaptionNode,
	$createFigureNode,
	$figureParts,
	$isBlankCaption,
} from "./figure";
import { $isFigureCaptionNode, $isFigureNode } from "./figure";
import { CAPTION, captionOf, FIGURE } from "../figure";
import { isFlow, PRIORITY } from "./shared";

import type { LexicalExportVisitor, MdastImportVisitor } from "@mdxeditor/editor";
import type { ElementNode } from "lexical";
import type * as Mdast from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import type { FigureCaptionNode, FigureNode } from "./figure";

export const MdastFigureVisitor: MdastImportVisitor<MdxJsxFlowElement> = {
	testNode: isFlow(FIGURE),
	visitNode({ actions }) {
		actions.addAndStepInto($createFigureNode());
	},
	priority: PRIORITY,
};

export const MdastCaptionVisitor: MdastImportVisitor<Mdast.Paragraph> = {
	testNode: node => captionOf(node) !== undefined,
	visitNode({ mdastNode, lexicalParent, actions }) {
		let caption = $createFigureCaptionNode();
		(lexicalParent as ElementNode).append(caption);
		actions.visitChildren(captionOf(mdastNode)!, caption);
	},
	priority: PRIORITY,
};

export const LexicalFigureVisitor: LexicalExportVisitor<FigureNode, Mdast.Nodes> = {
	testLexicalNode: $isFigureNode,
	visitLexicalNode({ lexicalNode, mdastParent, actions }) {
		let parts = $figureParts(lexicalNode);
		if (!parts) {
			// Not a figure as it stands, so its parts are written as the blocks they are.
			for (let child of lexicalNode.getChildren()) actions.visit(child, mdastParent);
			return;
		}
		let figure = actions.appendToParent(mdastParent, {
			type: "mdxJsxFlowElement",
			name: FIGURE,
			attributes: [],
			children: [],
		} as MdxJsxFlowElement) as MdxJsxFlowElement;
		actions.visit(parts.body, figure);
		let paragraph = actions.appendToParent(figure, {
			type: "paragraph",
			children: [],
		}) as Mdast.Paragraph;
		let caption = actions.appendToParent(paragraph, {
			type: "mdxJsxTextElement",
			name: CAPTION,
			attributes: [],
			children: [],
		} as MdxJsxTextElement) as MdxJsxTextElement;
		actions.visitChildren(parts.caption, caption);
	},
	priority: PRIORITY,
};

/** A caption outside a well-formed figure is a line of prose; an empty one is nothing yet. */
export const LexicalFigureCaptionVisitor: LexicalExportVisitor<FigureCaptionNode, Mdast.Nodes> = {
	testLexicalNode: $isFigureCaptionNode,
	visitLexicalNode({ lexicalNode, actions }) {
		if ($isBlankCaption(lexicalNode)) return;
		actions.addAndStepInto("paragraph");
	},
	priority: PRIORITY,
};

export const FIGURE_IMPORT_VISITORS = [MdastFigureVisitor, MdastCaptionVisitor];

export const FIGURE_EXPORT_VISITORS = [LexicalFigureVisitor, LexicalFigureCaptionVisitor];
