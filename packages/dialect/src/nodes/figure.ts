/**
 * A figure and its caption.
 *
 * Both are element nodes with ordinary Lexical children, so a caption is typed like any line of
 * prose and merges per character like one. The figure holds its image paragraph or fenced block
 * and then its caption, in that order.
 *
 * Export is total: a figure whose shape a person or an agent has broken (an empty caption, an
 * image deleted, a second block typed into it) is written out as the blocks it holds, the
 * caption as a plain paragraph, so no state the editor can reach becomes source the dialect
 * refuses, and nothing written in it is lost. `@chopin/editor` puts the shape back as it breaks.
 */

import {
	$applyNodeReplacement,
	$createParagraphNode,
	$isLineBreakNode,
	$isParagraphNode,
	$isTextNode,
	ElementNode,
} from "lexical";

import { $isCodeBlockNode, $isImageNode } from "./content";

import type {
	EditorConfig,
	LexicalNode,
	LexicalUpdateJSON,
	ParagraphNode,
	RangeSelection,
	SerializedElementNode,
} from "lexical";
import type { CodeBlockNode } from "./content";

export class FigureNode extends ElementNode {
	static override getType(): string {
		return "plan-figure";
	}

	static override clone(node: FigureNode): FigureNode {
		return new FigureNode(node.__key);
	}

	static override importJSON(serialized: SerializedElementNode): FigureNode {
		return $createFigureNode().updateFromJSON(
			serialized as LexicalUpdateJSON<SerializedElementNode>,
		);
	}

	override createDOM(_config: EditorConfig): HTMLElement {
		let dom = document.createElement("figure");
		dom.className = "planFigure";
		return dom;
	}

	override updateDOM(): boolean {
		return false;
	}

	override isShadowRoot(): boolean {
		return false;
	}

	override canBeEmpty(): boolean {
		return false;
	}

	override canIndent(): boolean {
		return false;
	}
}

export class FigureCaptionNode extends ElementNode {
	static override getType(): string {
		return "plan-figure-caption";
	}

	static override clone(node: FigureCaptionNode): FigureCaptionNode {
		return new FigureCaptionNode(node.__key);
	}

	static override importJSON(serialized: SerializedElementNode): FigureCaptionNode {
		return $createFigureCaptionNode().updateFromJSON(
			serialized as LexicalUpdateJSON<SerializedElementNode>,
		);
	}

	override createDOM(_config: EditorConfig): HTMLElement {
		let dom = document.createElement("figcaption");
		dom.className = "planFigureCaption caption";
		return dom;
	}

	override updateDOM(): boolean {
		return false;
	}

	override canIndent(): boolean {
		return false;
	}

	/** Enter ends the caption: the next line is a paragraph after the figure, not inside it. */
	override insertNewAfter(_selection: RangeSelection, restoreSelection = true): ParagraphNode {
		let paragraph = $createParagraphNode();
		let figure = this.getParent();
		($isFigureNode(figure) ? figure : this).insertAfter(paragraph, restoreSelection);
		return paragraph;
	}
}

export function $createFigureNode(): FigureNode {
	return $applyNodeReplacement(new FigureNode());
}

export function $isFigureNode(node: LexicalNode | null | undefined): node is FigureNode {
	return node instanceof FigureNode;
}

export function $createFigureCaptionNode(): FigureCaptionNode {
	return $applyNodeReplacement(new FigureCaptionNode());
}

export function $isFigureCaptionNode(
	node: LexicalNode | null | undefined,
): node is FigureCaptionNode {
	return node instanceof FigureCaptionNode;
}

/** What a figure shows: an image alone in its paragraph, or one fenced block. */
export function $isFigureBody(
	node: LexicalNode | null | undefined,
): node is ParagraphNode | CodeBlockNode {
	if ($isCodeBlockNode(node)) return true;
	return $isParagraphNode(node) && node.getChildrenSize() === 1
		&& $isImageNode(node.getFirstChild());
}

/** A caption with nothing to read in it: no children, or only blank text and line breaks. */
export function $isBlankCaption(caption: FigureCaptionNode): boolean {
	return caption.getChildren().every(child =>
		$isLineBreakNode(child) || ($isTextNode(child) && !child.getTextContent().trim())
	);
}

/** A figure's body and caption, when it holds exactly those and the caption has something in it. */
export function $figureParts(
	figure: FigureNode,
): { body: ParagraphNode | CodeBlockNode; caption: FigureCaptionNode } | undefined {
	let [body, caption, ...rest] = figure.getChildren();
	if (rest.length > 0 || !$isFigureBody(body) || !$isFigureCaptionNode(caption)) return undefined;
	return $isBlankCaption(caption) ? undefined : { body, caption };
}

export const FIGURE_NODES = [FigureNode, FigureCaptionNode];
