/**
 * Bare web and email addresses become links as they are typed, pasted or received.
 *
 * Four things made a long line take time that grows with the square of its length, in MDXEditor's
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
 *
 * Here one matcher finds each address from where it is anchored, its "@" or its scheme, and reads
 * no further than the address it returns but for a look of a few dozen letters past it; and
 * Lexical's detection links at most `READ` addresses in a reading of a text node, and none in a
 * paragraph of more than `CHILDREN` nodes. A line takes time in proportion to its length.
 *
 * What becomes a link is what MDXEditor's expressions find, but:
 * - An address that comes before a web address in a text node is linked too. MDXEditor's detection
 *   tried web addresses first, and went on from the end of the one it found.
 * - A local part in quotes is up to RFC 5321's 64 letters, and two addresses in quotes on one line
 *   are two links, where MDXEditor's took them and the words between as one.
 * - A paragraph's addresses are linked until it holds `CHILDREN` nodes, a few hundred links; the
 *   rest stay text.
 */

import { $createAutoLinkNode, $isAutoLinkNode, $isLinkNode, registerAutoLink } from "@lexical/link";
import { createRootEditorSubscription$, realmPlugin } from "@mdxeditor/editor";
import { $createTextNode, $isElementNode, $isLineBreakNode, $isTextNode, TextNode } from "lexical";

import type { LinkMatcher } from "@lexical/link";
import type { LexicalEditor, LexicalNode } from "lexical";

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
 * Before Lexical's detection reads a text node, link at once the addresses in it that it would
 * link and that only the node's own text decides, in a few splits of the node: up to its last space
 * that no address crosses, or to its end if no text follows it. And set how much of the rest
 * Lexical's detection reads.
 */
function registerLinkCreation(editor: LexicalEditor): () => void {
	return editor.registerNodeTransform(TextNode, node => {
		let parent = node.getParent();
		// Lexical's detection reads a link whole again for each of its nodes that changed: one of more
		// than `ONE_AT_A_TIME` nodes is text, as it would be in a paragraph of that many.
		if ($isAutoLinkNode(parent) && parent.getChildrenSize() > ONE_AT_A_TIME) {
			// Each moved while first in the link, after the one before: Lexical walks to a node to move it.
			let after: LexicalNode = parent;
			for (let child of parent.getChildren()) after = after.insertAfter(child);
			parent.remove();
			parent = node.getParent();
		}
		let size = parent?.getChildrenSize() ?? 0;
		skipping = size > ONE_AT_A_TIME;
		reading = READ;
		if (!parent || $isLinkNode(parent) || !node.isSimpleText() || size > AT_ONCE) return;
		let text = node.getTextContent();
		// After a link, Lexical's detection decides whether the text belongs to it.
		if ($isAutoLinkNode(node.getPreviousSibling()) && !SEPARATOR.test(text[0] ?? "")) return;
		let next = node.getNextSibling();
		let last = $isTextNode(next) && next.isSimpleText() ? settled(text) : text.length;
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
			if (before && after && from <= last) {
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

/**
 * The last place in `text` that no address crosses, or -1: a space with no quote within the reach
 * of a quoted local part on either side. Lexical's detection reads a text node with the nodes after
 * it, up to a space, so the addresses that end before this place the node alone decides.
 */
function settled(text: string): number {
	let quotes: number[] = [];
	for (let i = text.indexOf('"'); i !== -1; i = text.indexOf('"', i + 1)) quotes.push(i);
	let reach = QUOTED + 2;
	// Back from the end, `near` is the first quote no further back than `reach` from `i`; it only
	// moves back, so the walk reads each letter and each quote once.
	let near = quotes.length;
	for (let i = text.length - 1; i >= 0; i--) {
		while (near > 0 && quotes[near - 1]! >= i - reach) near--;
		if (/\s/.test(text[i]!) && (near === quotes.length || quotes[near]! > i + reach)) return i;
	}
	return -1;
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
