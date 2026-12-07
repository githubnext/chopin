/**
 * Bare web and email addresses become links as they are typed, pasted or received.
 *
 * Five things made a long line take time that grows with the square of its length, in MDXEditor's
 * detection (`linkPlugin`'s auto-link), which this replaces, or in Lexical's, which it is built on:
 * - MDXEditor's expression for an email address backtracks over a run of letters with no "@" in
 *   it, from each letter of the run: a line of 100,000 letters held the editor for about 6 s, and
 *   so did each letter typed into it.
 * - Lexical's detection asks again for the first address in what follows each one it finds, and
 *   MDXEditor's web expression read to the end of the line each time.
 * - Lexical's detection links one address at a time, and each costs as many steps as there are
 *   nodes before it in its paragraph: 8,000 addresses on a line took 3 s.
 * - Lexical's detection reads a text node with the nodes after it up to a space, again from each
 *   node, so a run of formatting with no space costs as many steps as its nodes squared.
 * - Lexical's detection reads a link whole again for each of its nodes that changed.
 *
 * Here one matcher finds each address from where it is anchored, its "@" or its scheme, and reads
 * no further than the address it returns but for a look of a few dozen letters past it. A text node
 * no text follows has its addresses linked at once. Lexical's detection links the rest, at most
 * `READ` addresses in a reading of a text node, and none in a paragraph of more than
 * `ONE_AT_A_TIME` nodes. A line takes time in proportion to its length.
 *
 * What becomes a link is what MDXEditor's expressions find, but:
 * - An address that comes before a web address in a text node is linked too. MDXEditor's detection
 *   tried web addresses first, and went on from the end of the one it found.
 * - A local part in quotes is up to RFC 5321's 64 letters, and two addresses in quotes on one line
 *   are two links, where MDXEditor's took them and the words between as one.
 * - A paragraph's addresses are linked until it holds `AT_ONCE` nodes, a few hundred links; the
 *   rest stay text. In one of more than `ONE_AT_A_TIME`, only those in a text node no text
 *   follows are linked; and a link of more than `ONE_AT_A_TIME` nodes is text.
 */

import { $createAutoLinkNode, $isAutoLinkNode, $isLinkNode, registerAutoLink } from "@lexical/link";
import { createRootEditorSubscription$, realmPlugin } from "@mdxeditor/editor";
import {
	$createTextNode,
	$getSelection,
	$isElementNode,
	$isLineBreakNode,
	$isNodeSelection,
	$isRangeSelection,
	$isTextNode,
	$setSelection,
	TextNode,
} from "lexical";

import type { LinkMatcher } from "@lexical/link";
import type { ElementNode, LexicalEditor, LexicalNode, NodeKey } from "lexical";

/** Where an address can be anchored: an email address's "@", or a web address's start. */
const ANCHOR = /@|https?:\/\/|www\./g;

/**
 * A web address, as MDXEditor finds one, from where it starts. It reads at most 256 letters before
 * its last dot, and then only what it takes.
 */
const WEB =
	/((https?:\/\/(www\.)?)|(www\.))[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/y;

/** A letter of an address's local part, unquoted. */
const LOCAL = /[^<>()[\]\\.,;:\s@"]/;

/** A host's address in brackets, after an address's "@". */
const BRACKETED = /\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\]/y;

/** A letter of a domain's label. */
const LABEL = /[a-zA-Z0-9-]/;

const LETTER = /[a-zA-Z]/;

/** The longest local part in quotes found: RFC 5321's limit on any local part. */
const QUOTED = 64;

const LINE_END = /[\n\r\u2028\u2029]/;

function found(text: string, start: number, end: number, url: (text: string) => string) {
	let matched = text.slice(start, end);
	return { index: start, length: end - start, text: matched, url: url(matched) };
}

/** The first address in `text` by where it is anchored, web or email. */
export const address: LinkMatcher = text => {
	ANCHOR.lastIndex = 0;
	for (let anchor = ANCHOR.exec(text); anchor; anchor = ANCHOR.exec(text)) {
		let at = anchor.index;
		ANCHOR.lastIndex = at + 1;
		if (anchor[0] === "@") {
			let email = emailAt(text, at);
			if (email) return found(text, email.start, email.end, matched => `mailto:${matched}`);
			continue;
		}
		WEB.lastIndex = at;
		let web = WEB.exec(text);
		if (web) {
			return found(
				text,
				at,
				at + web[0].length,
				matched => matched.startsWith("http") ? matched : `https://${matched}`,
			);
		}
	}
	return null;
};

/**
 * The email address whose first "@" is the one at `at`, if there is one: the address ending there
 * that starts earliest, or one in quotes that holds this "@" and starts earlier still.
 */
function emailAt(text: string, at: number): { start: number; end: number } | undefined {
	let start = localPart(text, at);
	let end = start === undefined ? undefined : domain(text, at + 1);
	if (start === undefined || end === undefined) return undefined;
	let email = { start, end };
	// An "@" in quotes is followed, within the quotes' 64 letters, by the address's own.
	let window = Math.min(text.length, start + QUOTED + 2);
	for (let next = at + 1; next < window; next++) {
		if (text[next] !== "@" || text[next - 1] !== '"') continue;
		let quoted = localPart(text, next);
		let after = quoted === undefined ? undefined : domain(text, next + 1);
		if (quoted !== undefined && after !== undefined && quoted < email.start) {
			email = { start: quoted, end: after };
		}
	}
	return email;
}

/** Where the local part before the "@" at `at` starts, at its earliest, if there is one. */
function localPart(text: string, at: number): number | undefined {
	if (text[at - 1] === '"') {
		// In quotes: from the earliest quote on the line with a letter or more before the last.
		let start: number | undefined;
		for (let i = at - 3; i >= Math.max(0, at - 2 - QUOTED); i--) {
			if (LINE_END.test(text[i + 1]!)) break;
			if (text[i] === '"') start = i;
		}
		return start;
	}
	// Letters and single dots between them, back from the "@".
	let start = at;
	while (start > 0) {
		let letter = text[start - 1]!;
		if (LOCAL.test(letter)) start--;
		else if (letter === "." && start < at && text[start] !== ".") start--;
		else break;
	}
	if (text[start] === ".") start++;
	return start < at ? start : undefined;
}

/**
 * Where the domain from `from` ends, as MDXEditor's expression matches one, if there is one: an
 * address in brackets, or labels each ending in a dot and then a top-level name of two letters or
 * more, as many labels as can be. Each letter is read at most twice, where an expression of this
 * shape backtracks once a match is long.
 */
function domain(text: string, from: number): number | undefined {
	BRACKETED.lastIndex = from;
	if (BRACKETED.test(text)) return BRACKETED.lastIndex;
	let end: number | undefined;
	let label = from;
	for (let i = from; i < text.length; i++) {
		if (LABEL.test(text[i]!)) continue;
		if (text[i] !== "." || i === label) break;
		let name = i + 1;
		while (name < text.length && LETTER.test(text[name]!)) name++;
		if (name - (i + 1) >= 2) end = name;
		label = i + 1;
	}
	return end;
}

/** What may come before and after a link: Lexical's detection links nothing else. */
const SEPARATOR = /[.,;\s]/;

/**
 * The most nodes a paragraph may hold for addresses in it to be linked at once, and one at a time
 * by Lexical's detection; and the most addresses that links in one reading of a text node.
 *
 * Lexical's detection links one address at a time, each costing as many steps as there are nodes
 * before it, and reads a text node with the nodes after it up to a space, again from each node.
 * After it links one address in a reading it checks the next against the wrong letters, so it can
 * link a few in a reading and the rest in the readings after, of which an update allows 99.
 * Without these limits a line of many addresses, or a long run of formatting with no space, took
 * time that grows with the square of its length. A paragraph's links stay a few hundred, which also
 * keeps the update that adds them within what the server takes.
 */
const AT_ONCE = 512;
const ONE_AT_A_TIME = 128;
const READ = 64;

/** Whether Lexical's detection is to skip the text node it reads next, and how many addresses it may still find in it. */
let skipping = false;
let reading = 0;

/**
 * Before Lexical's detection reads a text node, set how much of it it reads; and if no text follows
 * the node, which Lexical's detection would read on into, link at once, in one split, the addresses
 * in it that it would link, by its rules at the node's ends.
 */
function registerLinkCreation(editor: LexicalEditor): () => void {
	return editor.registerNodeTransform(TextNode, node => {
		let parent = node.getParent();
		// Lexical's detection reads a link whole again for each of its nodes that changed: one of more
		// than `ONE_AT_A_TIME` nodes is text, as it would be in a paragraph of that many.
		if ($isAutoLinkNode(parent) && parent.getChildrenSize() > ONE_AT_A_TIME) {
			unwrapAll(parent.getParentOrThrow());
			parent = node.getParent();
		}
		let size = parent?.getChildrenSize() ?? 0;
		skipping = size > ONE_AT_A_TIME;
		reading = READ;
		if (!parent || $isLinkNode(parent) || !node.isSimpleText() || size > AT_ONCE) return;
		let text = node.getTextContent();
		// After a link, Lexical's detection decides whether the text belongs to it.
		if ($isAutoLinkNode(node.getPreviousSibling()) && !SEPARATOR.test(text[0] ?? "")) return;
		// Lexical's detection reads on into text after the node, and links there as it reads.
		let next = node.getNextSibling();
		if ($isTextNode(next) && next.isSimpleText()) return;
		let room = Math.floor((AT_ONCE - size) / 2);
		let offsets: number[] = [];
		let urls: string[] = [];
		for (
			let from = 0, match = address(text);
			match && urls.length < room;
			match = address(text.slice(from))
		) {
			let start = from + match.index;
			from = start + match.length;
			let before = start > 0 ? SEPARATOR.test(text[start - 1]!) : previousValid(node);
			let after = from < text.length ? SEPARATOR.test(text[from]!) : nextValid(node);
			if (before && after) {
				offsets.push(start, from);
				urls.push(match.url);
			}
		}
		if (urls.length === 0) return;
		let pieces = node.splitText(...offsets);
		let first = offsets[0] === 0 ? 0 : 1;
		urls.forEach((url, i) => wrap(pieces[first + 2 * i]!, url));
	});
}

/**
 * Put the nodes of each link in `paragraph` of more than `ONE_AT_A_TIME` where the link is, and the
 * caret or selection where it was, in one walk of the paragraph: Lexical walks to a node from its
 * parent's first to move it, or to keep a selection beside it, so each node is moved while it is
 * its link's first, with no selection kept, and the selection is set once at the end.
 */
function unwrapAll(paragraph: ElementNode): void {
	let selection = $getSelection();
	let points = $isRangeSelection(selection) ? [selection.anchor, selection.focus] : [];
	let held = points.map(point => ({ type: point.type, key: point.key, offset: point.offset }));
	$setSelection(null);
	// Each link unwrapped: its key, where it was among the paragraph's nodes, and how many it held.
	let unwrapped: { key: NodeKey; at: number; count: number }[] = [];
	let at = 0;
	for (let child = paragraph.getFirstChild(); child; at++) {
		let next = child.getNextSibling();
		if ($isAutoLinkNode(child) && child.getChildrenSize() > ONE_AT_A_TIME) {
			unwrapped.push({ key: child.getKey(), at, count: child.getChildrenSize() });
			let after: LexicalNode = child;
			for (let piece of child.getChildren()) after = after.insertAfter(piece, false);
			child.remove();
		}
		child = next;
	}
	if (!$isRangeSelection(selection)) {
		// Kept as it was, but for the links gone.
		if ($isNodeSelection(selection)) { for (let link of unwrapped) selection.delete(link.key); }
		$setSelection(selection);
		return;
	}
	// How many more nodes the paragraph holds before the place that was `at` than it did.
	let grown = (at: number) =>
		unwrapped.reduce((sum, link) => link.at < at ? sum + link.count - 1 : sum, 0);
	held.forEach((point, i) => {
		let link = unwrapped.find(link => link.key === point.key);
		if (point.type === "element" && link) {
			points[i]!.set(paragraph.getKey(), link.at + grown(link.at) + point.offset, "element");
		} else if (point.type === "element" && point.key === paragraph.getKey()) {
			points[i]!.set(paragraph.getKey(), point.offset + grown(point.offset), "element");
		}
	});
	$setSelection(selection);
}

/** Whether what comes before `node` lets a link start where it starts, as Lexical's detection decides. */
function previousValid(node: TextNode): boolean {
	let previous: LexicalNode | null = node.getPreviousSibling();
	if ($isElementNode(previous)) previous = previous.getLastDescendant();
	return previous === null || $isLineBreakNode(previous)
		|| ($isTextNode(previous) && SEPARATOR.test(previous.getTextContent().at(-1) ?? ""));
}

/** Whether what comes after `node` lets a link end where it ends, as Lexical's detection decides. */
function nextValid(node: TextNode): boolean {
	let next: LexicalNode | null = node.getNextSibling();
	if ($isElementNode(next)) next = next.getFirstDescendant();
	return next === null || $isLineBreakNode(next)
		|| ($isTextNode(next) && SEPARATOR.test(next.getTextContent()[0] ?? ""));
}

/** Put `piece` in a link to `url`, as Lexical's detection does: a copy of it in the link, which replaces it. */
function wrap(piece: TextNode, url: string): void {
	let text = $createTextNode(piece.getTextContent());
	text.setFormat(piece.getFormat());
	text.setDetail(piece.getDetail());
	text.setStyle(piece.getStyle());
	piece.replace($createAutoLinkNode(url).append(text));
}

/** Link detection as MDXEditor's `linkPlugin` gives it, with `address` for its expressions. */
export function registerLinkDetection(editor: LexicalEditor): () => void {
	let creation = registerLinkCreation(editor);
	let detection = registerAutoLink(editor, {
		matchers: [text => reading-- > 0 ? address(text) : null],
		changeHandlers: [],
		excludeParents: [() => skipping],
	});
	return () => {
		creation();
		detection();
	};
}

export const linkDetectionPlugin = realmPlugin({
	init(realm) {
		realm.pub(createRootEditorSubscription$, registerLinkDetection);
	},
});
