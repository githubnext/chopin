/**
 * Figures in the editor: adding and removing a caption, the keys at a caption's edges, and the
 * figure's shape kept as people edit it.
 *
 * A figure holds its image paragraph or fenced block, then its caption. Typing, pasting, dragging
 * and turning blocks into others can break that, and each break is put back in the same update:
 * whatever does not belong in the figure moves out beside it, in the order it was in, and a
 * figure left with nothing to caption, or with no caption, becomes the blocks it held. A caption
 * with nothing written in it yet stays while someone types; it is saved as no figure at all.
 */

import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
	$createParagraphNode,
	$getSelection,
	$isElementNode,
	$isParagraphNode,
	$isRangeSelection,
	$isRootNode,
	COMMAND_PRIORITY_HIGH,
	DELETE_CHARACTER_COMMAND,
	DELETE_LINE_COMMAND,
	DELETE_WORD_COMMAND,
	KEY_BACKSPACE_COMMAND,
	KEY_DELETE_COMMAND,
	mergeRegister,
	ParagraphNode,
} from "lexical";
import {
	$createFigureCaptionNode,
	$createFigureNode,
	$isBlankCaption,
	$isCalloutNode,
	$isColumnNode,
	$isFigureBody,
	$isFigureCaptionNode,
	$isFigureNode,
	$isImageNode,
	$isTabNode,
	FigureCaptionNode,
	FigureNode,
} from "@chopin/dialect";

import type { ElementNode, LexicalEditor, LexicalNode, PointType } from "lexical";

/** Where a figure may sit: among the document's own blocks, or a callout's, column's or tab's. */
function $holdsFigures(node: LexicalNode | null): boolean {
	return $isRootNode(node) || $isCalloutNode(node) || $isColumnNode(node) || $isTabNode(node);
}

/** An image alone in its paragraph or a fenced block, where a figure may sit, without a caption yet. */
export function $captionable(block: LexicalNode | null | undefined): boolean {
	return !!block && $isFigureBody(block) && $holdsFigures(block.getParent());
}

/** The figure a node is in, if it is in one. */
export function $figureOf(node: LexicalNode | null | undefined): FigureNode | undefined {
	for (let at = node; at; at = at.getParent()) {
		if ($isFigureNode(at)) return at;
	}
	return undefined;
}

/**
 * Set a moved node's state again, and that of everything in it.
 *
 * Lexical's Yjs binding writes a moved node into the shared document anew, and writes only the
 * node state this client has read or set; a node that arrived from Yjs and was never read
 * carries its state unread. Moved as it was, an image reached every other client, the server
 * included, with no source, which the server refuses, and a fence with no language. Setting each
 * value again makes all of it this client's to write.
 */
function $restate(node: LexicalNode): LexicalNode {
	if (node.getLatest().__state) {
		node.getWritable().updateFromJSON(
			node.exportJSON() as Parameters<typeof node.updateFromJSON>[0],
		);
	}
	if ($isElementNode(node)) { for (let child of node.getChildren()) $restate(child); }
	return node;
}

/** Put a block in a figure with an empty caption, and the caret in the caption. */
export function $addCaption(block: LexicalNode): FigureCaptionNode | undefined {
	if (!$captionable(block)) return undefined;
	let figure = $createFigureNode();
	let caption = $createFigureCaptionNode();
	block.insertBefore(figure);
	figure.append($restate(block), caption);
	caption.select();
	return caption;
}

/** Take a figure's caption away, leaving what it captioned where the figure was. */
export function $removeCaption(figure: FigureNode): void {
	let body = figure.getChildren().find(child => !$isFigureCaptionNode(child));
	for (let child of figure.getChildren()) {
		if ($isFigureCaptionNode(child)) child.remove();
		else figure.insertBefore($restate(child));
	}
	figure.remove();
	if ($isElementNode(body)) body.selectEnd();
}

/** A caption's inline content as a paragraph of its own, in the caption's place. */
function $asParagraph(caption: FigureCaptionNode): ElementNode {
	return caption.replace($createParagraphNode(), true);
}

/** Move nodes out of a figure, after it, keeping their order. */
function $after(figure: FigureNode, nodes: readonly LexicalNode[]): void {
	let at: LexicalNode = figure;
	for (let node of nodes) {
		at.insertAfter($restate(node));
		at = node;
	}
}

/** Put everything a figure holds where the figure is, captions as paragraphs, and remove it. */
function $dissolve(figure: FigureNode): void {
	let moved = false;
	for (let child of figure.getChildren()) {
		if ($isFigureCaptionNode(child) && $isBlankCaption(child)) {
			child.remove();
			continue;
		}
		figure.insertBefore($restate($isFigureCaptionNode(child) ? $asParagraph(child) : child));
		moved = true;
	}
	// A figure that held nothing worth keeping leaves a line to write on, as a deleted image does.
	if (moved) figure.remove();
	else figure.replace($createParagraphNode()).select();
}

/**
 * An image paragraph that has gained other inline content keeps its first image; what came
 * before it goes in a paragraph before the figure, and what came after in one after it.
 */
function $trimImageParagraph(figure: FigureNode, paragraph: ElementNode): void {
	let kids = paragraph.getChildren();
	let image = kids.findIndex($isImageNode);
	let before = kids.slice(0, image);
	let after = kids.slice(image + 1);
	if (before.length > 0) {
		figure.insertBefore($restate($createParagraphNode().append(...before)));
	}
	if (after.length > 0) figure.insertAfter($restate($createParagraphNode().append(...after)));
}

/** Put a figure back in shape: what it captions, then its caption, and nothing else. */
export function $normalizeFigure(figure: FigureNode): void {
	if (!figure.isAttached()) return;
	let kids = figure.getChildren();
	let captions = kids.filter($isFigureCaptionNode);
	let first = kids[0];
	let imageParagraph = $isParagraphNode(first) && first.getChildren().some($isImageNode)
		? first
		: undefined;
	if (
		captions.length === 0 || !$holdsFigures(figure.getParent())
		|| (!$isFigureBody(first) && !imageParagraph)
	) {
		$dissolve(figure);
		return;
	}
	if (imageParagraph && !$isFigureBody(imageParagraph)) {
		$trimImageParagraph(figure, imageParagraph);
	}

	let caption = captions[0]!;
	let extra = kids.slice(1).filter(child => child !== caption);
	$after(
		figure,
		extra.map(child => $isFigureCaptionNode(child) ? $asParagraph(child) : child),
	);
	if (figure.getLastChild() !== caption) figure.append($restate(caption));
}

/** A caption outside a figure is a paragraph. */
function $normalizeCaption(caption: FigureCaptionNode): void {
	if (caption.isAttached() && !$isFigureNode(caption.getParent())) $asParagraph(caption);
}

/** Typing beside an image, or deleting it, changes its paragraph and not the figure around it. */
function $normalizeParagraph(paragraph: ParagraphNode): void {
	let figure = paragraph.getParent();
	if ($isFigureNode(figure)) $normalizeFigure(figure);
}

function $atStart(point: PointType, element: ElementNode): boolean {
	if (point.offset !== 0) return false;
	if (point.key === element.getKey()) return true;
	return element.getFirstDescendant()?.getKey() === point.key;
}

function $atEnd(point: PointType, element: ElementNode): boolean {
	if (point.type === "element" && point.key === element.getKey()) {
		return point.offset === element.getChildrenSize();
	}
	let last = element.getLastDescendant();
	if (!last || last.getKey() !== point.key) return false;
	return point.type === "element" || point.offset === last.getTextContentSize();
}

/**
 * Deleting across a figure's inner edge would pour the caption into the image's paragraph or the
 * fence, so it stops there. Backspace at the start of a caption with nothing in it removes the
 * caption instead, as it would an empty line.
 */
function $boundary(isBackward: boolean): boolean {
	let selection = $getSelection();
	if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
	let figure = $figureOf(selection.anchor.getNode());
	if (!figure) return false;
	let [body, caption] = figure.getChildren();
	if (isBackward && $isFigureCaptionNode(caption) && $atStart(selection.anchor, caption)) {
		if ($isBlankCaption(caption)) $removeCaption(figure);
		return true;
	}
	return !isBackward && $isElementNode(body) && !$isFigureCaptionNode(body)
		&& $atEnd(selection.anchor, body);
}

export function registerFigures(editor: LexicalEditor): () => void {
	let deleting = (isBackward: boolean) => $boundary(isBackward);
	return mergeRegister(
		editor.registerNodeTransform(FigureNode, $normalizeFigure),
		editor.registerNodeTransform(FigureCaptionNode, $normalizeCaption),
		editor.registerNodeTransform(ParagraphNode, $normalizeParagraph),
		editor.registerCommand(KEY_BACKSPACE_COMMAND, event => {
			if (!$boundary(true)) return false;
			event?.preventDefault();
			return true;
		}, COMMAND_PRIORITY_HIGH),
		editor.registerCommand(KEY_DELETE_COMMAND, event => {
			if (!$boundary(false)) return false;
			event?.preventDefault();
			return true;
		}, COMMAND_PRIORITY_HIGH),
		editor.registerCommand(DELETE_CHARACTER_COMMAND, deleting, COMMAND_PRIORITY_HIGH),
		editor.registerCommand(DELETE_WORD_COMMAND, deleting, COMMAND_PRIORITY_HIGH),
		editor.registerCommand(DELETE_LINE_COMMAND, deleting, COMMAND_PRIORITY_HIGH),
	);
}

export function FigurePlugin() {
	let [editor] = useLexicalComposerContext();
	useEffect(() => registerFigures(editor), [editor]);
	return null;
}
