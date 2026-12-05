/**
 * A one-line title typed into an element of its own, outside the document's editor: a callout's
 * title, a disclosure's summary. Line breaks become spaces and the text stops at its limit, with
 * the caret kept where the person put it.
 */

type TitleSelection = { anchor: number; focus: number };

function titleSelection(element: HTMLElement): TitleSelection | undefined {
	let selection = window.getSelection();
	if (!selection?.anchorNode || !selection.focusNode) return;
	if (!element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) return;

	let offset = (node: Node, at: number) => {
		let range = document.createRange();
		range.selectNodeContents(element);
		range.setEnd(node, at);
		return range.toString().length;
	};
	return {
		anchor: offset(selection.anchorNode, selection.anchorOffset),
		focus: offset(selection.focusNode, selection.focusOffset),
	};
}

function restoreTitleSelection(element: HTMLElement, saved?: TitleSelection) {
	if (!saved) return;
	let text = element.firstChild ?? element.appendChild(document.createTextNode(""));
	let length = text.textContent?.length ?? 0;
	window.getSelection()?.setBaseAndExtent(
		text,
		Math.min(saved.anchor, length),
		text,
		Math.min(saved.focus, length),
	);
}

export function plainTitle(element: HTMLElement, max: number): string {
	let raw = element.textContent ?? "";
	let title = raw.replace(/[\r\n]+/g, " ").slice(0, max);
	if (raw === title && element.childElementCount === 0) return title;

	let selection = titleSelection(element);
	element.textContent = title;
	restoreTitleSelection(element, selection);
	return title;
}

export function pastePlainTitle(element: HTMLElement, value: string, max: number): string {
	let selection = window.getSelection();
	let range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
	if (!selection || !range || !element.contains(range.commonAncestorContainer)) {
		element.append(value.replace(/[\r\n]+/g, " "));
		return plainTitle(element, max);
	}

	let plain = value.replace(/[\r\n]+/g, " ");

	range.deleteContents();
	let pasted = document.createTextNode(plain);
	range.insertNode(pasted);
	range.setStart(pasted, plain.length);
	range.collapse(true);
	selection.removeAllRanges();
	selection.addRange(range);
	return plainTitle(element, max);
}
