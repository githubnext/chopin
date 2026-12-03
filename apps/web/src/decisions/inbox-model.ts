/**
 * The Decisions inbox's list, as pure state: every open card the person can answer, held one
 * document at a time so a document's cards are replaced whole when the server says they changed,
 * and kept in the server's order (`@chopin/protocol/decision-inbox`).
 */

import { DECISION_SEARCH_LIMIT, DECISION_SEARCH_WORDS } from "@chopin/protocol/decision-inbox";

import { cardKey } from "./inbox-path";

import type { DecisionHistoryCard, DecisionInboxCard } from "@chopin/protocol/decision-inbox";

export { cardKey };

function askedTime(card: DecisionInboxCard): number | undefined {
	if (card.askedAt === undefined) return undefined;
	let time = Date.parse(card.askedAt);
	return Number.isFinite(time) ? time : undefined;
}

function descending(first: string, second: string): number {
	return first < second ? 1 : first > second ? -1 : 0;
}

/**
 * The server's order: newest asked first, cards asked before Chopin kept the time after every
 * dated one, then card id and document id, both descending.
 */
export function compareCards(first: DecisionInboxCard, second: DecisionInboxCard): number {
	let firstAt = askedTime(first);
	let secondAt = askedTime(second);
	if (firstAt !== secondAt) {
		if (firstAt === undefined) return 1;
		if (secondAt === undefined) return -1;
		return secondAt - firstAt;
	}
	return descending(first.id, second.id) || descending(first.channelId, second.channelId);
}

export type InboxState = {
	/** Each document's open cards, as last read. */
	documents: ReadonlyMap<string, readonly DecisionInboxCard[]>;
	/** The storage revision each document was last read at, so an older read never wins. */
	revisions: ReadonlyMap<string, number>;
	/** The newest read sent for each document on its own. */
	sent: ReadonlyMap<string, number>;
	/** The newest read of the whole list sent, which covers every document. */
	wholeSent: number;
	/** The last request number given out. */
	clock: number;
};

export const EMPTY_INBOX: InboxState = {
	documents: new Map(),
	revisions: new Map(),
	sent: new Map(),
	wholeSent: 0,
	clock: 0,
};

/** Every open card, in the server's order. */
export function inboxCards(state: InboxState): DecisionInboxCard[] {
	return [...state.documents.values()].flat().sort(compareCards);
}

/**
 * A number for a read as it is sent: of one document, or of the whole list when none is named.
 * Sending a read makes every earlier read of what it covers stale, whenever its answer comes:
 * archiving or losing access leaves a document's revision as it was, so the revision alone cannot
 * tell an answer read before the change from one read after it.
 */
export function sendRead(
	state: InboxState,
	channelId?: string,
): { state: InboxState; sent: number } {
	let clock = state.clock + 1;
	if (channelId === undefined) return { state: { ...state, clock, wholeSent: clock }, sent: clock };
	let sent = new Map(state.sent);
	sent.set(channelId, clock);
	return { state: { ...state, clock, sent }, sent: clock };
}

/** The read sent last for the document is this one, or older than this one. */
function newest(state: InboxState, channelId: string, sent: number): boolean {
	return sent >= (state.sent.get(channelId) ?? 0) && sent >= state.wholeSent;
}

/**
 * The whole list, read again. A document read on its own by a request sent after this one, or
 * already read at a newer revision, keeps what it has, and the cards of repositories GitHub could
 * not be asked about stay as they were.
 */
export function applyWholeRead(
	state: InboxState,
	cards: readonly DecisionInboxCard[],
	sent: number,
	unavailable: readonly string[] = [],
): InboxState {
	if (sent < state.wholeSent) return state;
	let read = new Map<string, DecisionInboxCard[]>();
	for (let card of cards) {
		let held = read.get(card.channelId);
		if (held) held.push(card);
		else read.set(card.channelId, [card]);
	}
	let covered = (channelId: string) => {
		if (!newest(state, channelId, sent)) return false;
		let revision = read.get(channelId)?.[0]?.channelRevision;
		let applied = state.revisions.get(channelId);
		return revision === undefined || applied === undefined || revision >= applied;
	};
	let skipped = new Set(unavailable);
	let documents = new Map<string, DecisionInboxCard[]>();
	let revisions = new Map(state.revisions);
	for (let [channelId, held] of state.documents) {
		let repository = held[0]?.repositoryId;
		if (!covered(channelId) || (repository !== undefined && skipped.has(repository))) {
			documents.set(channelId, [...held]);
		}
	}
	for (let [channelId, held] of read) {
		if (!covered(channelId)) continue;
		documents.set(channelId, held);
		revisions.set(channelId, held[0]!.channelRevision);
	}
	return { ...state, documents, revisions };
}

/**
 * One document's cards, read again after the server said they changed: they replace what was
 * held, unless a read sent after this one covers the document, or this one is at an older
 * revision. A document with no revision is gone or no longer readable, and leaves the list.
 */
export function applyDocumentRead(
	state: InboxState,
	channelId: string,
	sent: number,
	revision: number | undefined,
	cards: readonly DecisionInboxCard[],
): InboxState {
	if (!newest(state, channelId, sent)) return state;
	let applied = state.revisions.get(channelId);
	if (revision !== undefined && applied !== undefined && revision < applied) return state;
	let documents = new Map(state.documents);
	let open = cards.filter(card => card.channelId === channelId);
	if (open.length > 0) documents.set(channelId, open);
	else documents.delete(channelId);
	let revisions = new Map(state.revisions);
	if (revision !== undefined) revisions.set(channelId, revision);
	return { ...state, documents, revisions };
}

/**
 * A card this browser saved leaves at once, unless a read at or after the save's revision is
 * already applied: that read holds the card as it is now, reopened perhaps, and stands.
 */
export function withoutCard(state: InboxState, key: string, savedAt?: number): InboxState {
	let channelId = key.slice(0, key.indexOf("/"));
	let applied = state.revisions.get(channelId);
	if (savedAt !== undefined && applied !== undefined && applied >= savedAt) return state;
	let held = state.documents.get(channelId);
	if (!held?.some(card => cardKey(card) === key)) return state;
	let documents = new Map(state.documents);
	let rest = held.filter(card => cardKey(card) !== key);
	if (rest.length > 0) documents.set(channelId, rest);
	else documents.delete(channelId);
	return { ...state, documents };
}

/**
 * A card the list held is no longer in it: answered, closed or out of reach, so the past
 * decisions may have changed. Cards that only arrive, or change in place, are not.
 */
export function cardsLeft(before: InboxState, after: InboxState): boolean {
	let held = new Set(inboxCards(after).map(cardKey));
	return inboxCards(before).some(card => !held.has(cardKey(card)));
}

/** Repositories the person can no longer read leave with every card of theirs. */
export function withoutRepositories(
	state: InboxState,
	repositoryIds: readonly string[],
): InboxState {
	let dropped = new Set(repositoryIds);
	let documents = new Map(
		[...state.documents].filter(([, cards]) => !dropped.has(cards[0]?.repositoryId ?? "")),
	);
	return documents.size === state.documents.size ? state : { ...state, documents };
}

/** How many projects the cards come from. */
export function projectCount(cards: readonly DecisionInboxCard[]): number {
	return new Set(cards.map(card => card.repositoryId)).size;
}

export type DayGroup = "Today" | "Yesterday" | "Earlier";

function dayStart(time: number): number {
	let date = new Date(time);
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

/** Which divider a card sits under, by the reader's calendar day. Undated cards are Earlier. */
export function dayGroup(askedAt: string | undefined, now: Date): DayGroup {
	let time = askedAt === undefined ? NaN : Date.parse(askedAt);
	if (!Number.isFinite(time)) return "Earlier";
	let today = dayStart(now.getTime());
	if (time >= today) return "Today";
	let yesterday = new Date(today);
	yesterday.setDate(yesterday.getDate() - 1);
	return time >= yesterday.getTime() ? "Yesterday" : "Earlier";
}

/** Runs of cards under one divider each, in list order. */
export function dayGroups(
	cards: readonly DecisionInboxCard[],
	now: Date,
): Array<{ label: DayGroup; cards: DecisionInboxCard[] }> {
	let groups: Array<{ label: DayGroup; cards: DecisionInboxCard[] }> = [];
	for (let card of cards) {
		let label = dayGroup(card.askedAt, now);
		let last = groups.at(-1);
		if (last?.label === label) last.cards.push(card);
		else groups.push({ label, cards: [card] });
	}
	return groups;
}

type Filtered =
	& Pick<
		DecisionInboxCard,
		"title" | "prompt" | "repositoryOwner" | "repositoryName" | "documentTitle" | "parent"
	>
	& { answer?: string };

/** Cards whose title, question, answer, project or document hold every word of the query. */
export function filterCards<Card extends Filtered>(cards: readonly Card[], query: string): Card[] {
	let words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...cards];
	return cards.filter(card => {
		let text = [
			card.title,
			card.prompt,
			card.answer ?? "",
			card.repositoryOwner,
			card.repositoryName,
			card.documentTitle,
			card.parent?.title ?? "",
		].join("\n").toLowerCase();
		return words.every(word => text.includes(word));
	});
}

/** The search holds more than past decisions are searched with. */
export function overSearchLimit(query: string): boolean {
	let trimmed = query.trim();
	if (trimmed.length > DECISION_SEARCH_LIMIT) return true;
	return new Set(trimmed.toLowerCase().split(/\s+/)).size > DECISION_SEARCH_WORDS;
}

/**
 * What a search of past decisions sends for the filter as typed: the query trimmed, or nothing
 * for one with no words, past what the server takes (`DECISION_SEARCH_LIMIT` characters,
 * `DECISION_SEARCH_WORDS` words), or holding a NUL, which no decision holds.
 */
export function historyQuery(query: string): string | undefined {
	let trimmed = query.trim();
	if (!trimmed || overSearchLimit(trimmed) || trimmed.includes("\0")) return undefined;
	return trimmed;
}

/** What the past decisions ask for: every one, "", with no words typed, else the search as sent. */
export function historyRequest(query: string): string | undefined {
	return query.trim() ? historyQuery(query) : "";
}

/**
 * Past decisions to list under the open ones: each once, in the server's order, leaving out one
 * the open list holds, as a card reopened since the search read it is.
 */
export function pastCards(
	found: readonly DecisionHistoryCard[],
	open: readonly DecisionInboxCard[],
): DecisionHistoryCard[] {
	let shown = new Set(open.map(cardKey));
	return found.filter(card => {
		let key = cardKey(card);
		if (shown.has(key)) return false;
		shown.add(key);
		return true;
	});
}

/** The card one step before (-1) or after (1) the given one, stopping at either end. */
export function stepFrom(
	cards: readonly DecisionInboxCard[],
	key: string | undefined,
	step: -1 | 1,
): DecisionInboxCard | undefined {
	let index = cards.findIndex(card => cardKey(card) === key);
	if (index === -1) return undefined;
	return cards[index + step];
}

/**
 * Where the inbox goes once a card leaves: the first card that sorts after it, else the last that
 * sorts before it, else nowhere. Found by the card's place in the order, so it holds whether or
 * not the list still has the card, and never lands on one that is no longer open.
 */
export function nextAfter(
	cards: readonly DecisionInboxCard[],
	gone: DecisionInboxCard,
): DecisionInboxCard | undefined {
	let key = cardKey(gone);
	let rest = cards.filter(card => cardKey(card) !== key);
	return rest.find(card => compareCards(gone, card) < 0)
		?? rest.findLast(card => compareCards(gone, card) > 0);
}

/** The sidebar shows the list a page at a time. */
export const INBOX_ROWS_PAGE = 25;

/**
 * How many rows the sidebar shows: the pages asked for, and always as far as the card on screen,
 * so the current row is never hidden behind Show more.
 */
export function shownRows(total: number, pages: number, currentIndex: number): number {
	let asked = INBOX_ROWS_PAGE * Math.max(1, pages);
	let needed = currentIndex >= 0
		? Math.ceil((currentIndex + 1) / INBOX_ROWS_PAGE) * INBOX_ROWS_PAGE
		: 0;
	return Math.min(total, Math.max(asked, needed));
}

/** Who asked, as the inbox says it: the person, else chopin. */
export function askedByName(card: Pick<DecisionInboxCard, "askedBy" | "origin">, planner: string) {
	return card.origin === "human" && card.askedBy ? card.askedBy : planner;
}

/** What the inbox's main view shows for its address and the list as it stands. */
export type InboxView =
	| { kind: "loading" }
	| { kind: "error" }
	/** No open card anywhere. */
	| { kind: "empty" }
	/** `/decisions` with cards waiting: the newest is shown. */
	| { kind: "first"; card: DecisionInboxCard }
	| {
		kind: "card";
		card: DecisionInboxCard;
		/** Its place in the list, from 0. */
		index: number;
		total: number;
		/** The next three, in list order. */
		upNext: DecisionInboxCard[];
	}
	/**
	 * The card on screen is no longer open: `elsewhere` when it left the list while shown (answered
	 * or closed in its document, or by someone else), else it was not open when its address was.
	 */
	| { kind: "gone"; elsewhere: boolean; next?: DecisionInboxCard; total: number }
	/** The card on screen left the list while this browser's answer to it was still on its way. */
	| { kind: "saving" }
	/** The list still holds the card on screen, but reading it again could not find it. */
	| { kind: "unfound"; next?: DecisionInboxCard; total: number };

export function inboxView(
	{ before, cards, key, saving = false, status, unfound = new Set() }: {
		cards: readonly DecisionInboxCard[];
		key?: string;
		/** This browser is saving the card on screen: its leaving is the save's, not news. */
		saving?: boolean;
		status: "loading" | "ready" | "error";
		/** The list as it last held the card on screen, if it ever did. */
		before?: readonly DecisionInboxCard[];
		/** Cards the list holds that reading again could not find. */
		unfound?: ReadonlySet<string>;
	},
): InboxView {
	if (cards.length === 0 && status === "loading") return { kind: "loading" };
	if (cards.length === 0 && status === "error") return { kind: "error" };
	if (key === undefined) return cards[0] ? { kind: "first", card: cards[0] } : { kind: "empty" };
	let index = cards.findIndex(card => cardKey(card) === key);
	if (index !== -1 && unfound.has(key)) {
		let findable = cards.filter(card => !unfound.has(cardKey(card)));
		return { kind: "unfound", next: nextAfter(findable, cards[index]!), total: cards.length };
	}
	if (index !== -1) {
		return {
			kind: "card",
			card: cards[index]!,
			index,
			total: cards.length,
			upNext: cards.slice(index + 1, index + 4),
		};
	}
	if (status === "loading") return { kind: "loading" };
	let gone = before?.find(card => cardKey(card) === key);
	if (gone && saving) return { kind: "saving" };
	let next = gone ? nextAfter(cards, gone) : cards[0];
	return { kind: "gone", elsewhere: !!gone, next, total: cards.length };
}
