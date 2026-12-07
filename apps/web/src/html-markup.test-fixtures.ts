import { parse, parseFragment, serialize } from "parse5";

import type { DefaultTreeAdapterTypes } from "parse5";

export type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

export interface MarkupTextOptions {
	excludeTags?: readonly string[];
	separator?: string;
	collapseWhitespace?: boolean;
}

function isTextNode(node: HtmlNode): node is DefaultTreeAdapterTypes.TextNode {
	return node.nodeName === "#text" && "value" in node;
}

function isElement(node: HtmlNode): node is HtmlElement {
	return "tagName" in node;
}

function isParent(node: HtmlNode): node is HtmlParentNode {
	return "childNodes" in node;
}

function walkElements(root: HtmlNode, visit: (element: HtmlElement) => void): void {
	if (isElement(root)) visit(root);
	if (isParent(root)) {
		for (let child of root.childNodes) walkElements(child, visit);
	}
}

function collectText(node: HtmlNode, excluded: ReadonlySet<string>, parts: string[]): void {
	if (isTextNode(node)) {
		parts.push(node.value);
		return;
	}
	if (node.nodeName === "#comment") return;
	if (isElement(node) && excluded.has(node.tagName.toLowerCase())) return;
	if (isParent(node)) {
		for (let child of node.childNodes) collectText(child, excluded, parts);
	}
}

/** Visible text from an HTML fragment, parsed with `parse5` while omitting comments and excluded tags. */
export function markupText(markup: string, options: MarkupTextOptions = {}): string {
	let excluded = new Set((options.excludeTags ?? []).map(tag => tag.toLowerCase()));
	let parts: string[] = [];
	collectText(parseFragment(markup), excluded, parts);
	let text = parts.join(options.separator ?? "");
	return options.collapseWhitespace ? text.replace(/\s+/g, " ").trim() : text;
}

/** Trimmed text label of every `<button>` element in an HTML fragment. */
export function buttonTexts(markup: string): string[] {
	let labels: string[] = [];
	let excluded = new Set(["script", "style"]);
	walkElements(parseFragment(markup), element => {
		if (element.tagName.toLowerCase() !== "button") return;
		let parts: string[] = [];
		collectText(element, excluded, parts);
		let text = parts.join("").trim();
		if (text) labels.push(text);
	});
	return labels;
}

export function attrValue(element: HtmlElement, name: string): string | undefined {
	let target = name.toLowerCase();
	return element.attrs.find(attr => attr.name.toLowerCase() === target)?.value;
}

/** Locates an inline `<script>` element (no `src` attribute) whose text includes `needle`. */
export function findInlineScript(
	documentHtml: string,
	needle: string,
): { text: string; startOffset: number } | undefined {
	let found: { text: string; startOffset: number } | undefined;
	walkElements(parse(documentHtml, { sourceCodeLocationInfo: true }), element => {
		if (found || element.tagName.toLowerCase() !== "script") return;
		if (attrValue(element, "src") !== undefined) return;
		let type = attrValue(element, "type")?.trim().toLowerCase();
		if (type && type !== "text/javascript" && type !== "application/javascript") return;
		let text = element.childNodes
			.filter(isTextNode)
			.map(child => child.value)
			.join("");
		if (!text.includes(needle)) return;
		found = { text, startOffset: element.sourceCodeLocation?.startOffset ?? -1 };
	});
	return found;
}

/** Start offset of the first HTML element matching `predicate`, or `-1`. */
export function findElementStartOffset(
	documentHtml: string,
	predicate: (element: HtmlElement) => boolean,
): number {
	let offset = -1;
	walkElements(parse(documentHtml, { sourceCodeLocationInfo: true }), element => {
		if (offset !== -1) return;
		if (predicate(element)) offset = element.sourceCodeLocation?.startOffset ?? -1;
	});
	return offset;
}

function stripCommentsAndNormalizeWhitespace(node: HtmlParentNode): void {
	let merged: DefaultTreeAdapterTypes.ChildNode[] = [];
	for (let child of node.childNodes) {
		if (child.nodeName === "#comment") continue;
		if (isTextNode(child)) {
			let previous = merged.at(-1);
			if (previous && isTextNode(previous)) {
				previous.value += child.value;
			} else {
				merged.push({ ...child });
			}
			continue;
		}
		if (isParent(child)) stripCommentsAndNormalizeWhitespace(child);
		merged.push(child);
	}
	let cleaned: DefaultTreeAdapterTypes.ChildNode[] = [];
	for (let child of merged) {
		if (isTextNode(child)) {
			if (/^\s*$/.test(child.value)) continue;
			child.value = child.value.replace(/\s+/g, " ");
		}
		cleaned.push(child);
	}
	node.childNodes = cleaned;
}

/** Normalizes an HTML fragment by parsing it, stripping HTML5 comments, and collapsing formatting whitespace. */
export function normalizeHtmlFragment(markup: string): string {
	let fragment = parseFragment(markup);
	stripCommentsAndNormalizeWhitespace(fragment);
	return serialize(fragment).trim();
}

/** Finds the first element matching `predicate` in an HTML document and returns its normalized inner HTML. */
export function extractNormalizedInnerHtml(
	documentHtml: string,
	predicate: (element: HtmlElement) => boolean,
): string | null {
	let matched: HtmlElement | undefined;
	walkElements(parse(documentHtml), element => {
		if (!matched && predicate(element)) matched = element;
	});
	if (!matched) return null;
	stripCommentsAndNormalizeWhitespace(matched);
	return serialize(matched).trim();
}
