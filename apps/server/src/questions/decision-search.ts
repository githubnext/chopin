/**
 * What a search of the Decisions inbox finds among settled decisions. Memory storage applies these
 * rules as written; PostgreSQL applies the same in its query, and the shared storage contract
 * holds the two equal.
 */

import { DECISION_SEARCH_LIMIT, DECISION_SEARCH_WORDS } from "@chopin/protocol/decision-inbox";

/**
 * The query's words, lowercased, each once, in the order typed: undefined for a query with none,
 * longer than `DECISION_SEARCH_LIMIT`, with more than `DECISION_SEARCH_WORDS`, or holding a NUL,
 * which no stored text holds (PostgreSQL's text refuses one).
 */
export function searchWords(query: string): string[] | undefined {
	if (query.length > DECISION_SEARCH_LIMIT || query.includes("\0")) return undefined;
	let words: string[] = [];
	for (let word of query.toLowerCase().split(/\s+/)) {
		if (word && !words.includes(word)) words.push(word);
	}
	return words.length > 0 && words.length <= DECISION_SEARCH_WORDS ? words : undefined;
}

/** A document whose decisions a search may read, as storage has it. */
export type SearchedDocument = {
	repositoryId: string;
	archived: boolean;
	/** A child's parent, or `null` once the parent is gone; absent for a top-level document. */
	parent?: { repositoryId: string; archived: boolean; child: boolean } | null;
};

/**
 * The person may search the document's decisions: its repository is one they can read now, it is
 * not archived, and a child's parent is a top-level, unarchived document of the same repository.
 * The open list's rule, so a search finds nothing the inbox would not list.
 */
export function searchable(document: SearchedDocument, readable: readonly string[]): boolean {
	if (!readable.includes(document.repositoryId) || document.archived) return false;
	let parent = document.parent;
	if (parent === undefined) return true;
	if (parent === null) return false;
	return parent.repositoryId === document.repositoryId && !parent.child && !parent.archived;
}

/** Every word is somewhere in the text. */
export function matches(text: string, words: readonly string[]): boolean {
	for (let word of words) {
		if (!text.includes(word)) return false;
	}
	return true;
}

/** A settled card the search finds: its document may be searched and it holds every word. */
export function found(
	document: SearchedDocument,
	text: string,
	readable: readonly string[],
	words: readonly string[],
): boolean {
	return searchable(document, readable) && matches(text, words);
}

/**
 * The text a search reads of one card and its place: the card's title, first prompt and answer,
 * then its project, its document and a child's parent, lowercased. Fields are kept apart by a line
 * break, which no word holds, so a word is found within one field.
 */
export function cardText(card: { title: string; prompt: string; answer?: string }): string {
	return [card.title, card.prompt, card.answer ?? ""].join("\n").toLowerCase();
}

export function placeText(
	place: { repositoryOwner: string; repositoryName: string; title: string; parentTitle?: string },
): string {
	return [place.repositoryOwner, place.repositoryName, place.title, place.parentTitle ?? ""].join(
		"\n",
	).toLowerCase();
}
