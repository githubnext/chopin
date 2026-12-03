/**
 * Past decisions for the Decisions list, as pure state: what the list asks for (every past
 * decision, or a search), the pages read for it, and the one read in flight. Reads run one at a
 * time: a refresh or a Show more asked for while another read is on its way waits for it, so
 * neither undoes nor drops the other, and a refresh reads again every page shown. Cards are kept
 * with the query they were read for: another query's show only while the current one is first
 * read, for the list to narrow as typed, and never beside its failure or once it answers.
 */

import type { DecisionHistoryCard, DecisionHistoryPage } from "@chopin/protocol/decision-inbox";

/** `over-limit`: the search holds more words or characters than past decisions are searched with. */
export type DecisionHistoryStatus = "idle" | "over-limit" | "loading" | "ready" | "error";

/**
 * One read: the first of a query, from its first page; a refresh, every page shown read again
 * from the first; or the page after `cursor`.
 */
type Asked =
	| { kind: "first"; query: string }
	| { kind: "refresh"; query: string; pages: number }
	| { kind: "more"; query: string; cursor: string };

export type HistoryRead = Asked & { id: number };

/** Pages read for one query, in the server's order. */
type Pages = { query: string; cards: DecisionHistoryCard[]; next?: string; pages: number };

export type HistoryState = {
	/** What the list asks for: "" for every past decision, a search, or nothing while hidden. */
	query?: string;
	/** The last pages read, and the query they were read for. */
	read?: Pages;
	/** The query whose first read or refresh failed, until it is read again. */
	failed?: string;
	moreFailed: boolean;
	/** The read in flight. */
	reading?: HistoryRead;
	/** Asked for while another read was on its way: run once it lands. */
	refreshWanted: boolean;
	moreWanted: boolean;
	/** The last read's id. */
	clock: number;
};

export const EMPTY_HISTORY: HistoryState = {
	moreFailed: false,
	refreshWanted: false,
	moreWanted: false,
	clock: 0,
};

/** The list asks for this query now, or for nothing while it is hidden. */
export function wantHistory(state: HistoryState, query: string | undefined): HistoryState {
	if (query === state.query) return state;
	if (query === undefined) return { ...EMPTY_HISTORY, clock: state.clock };
	let { failed: _failed, reading: _reading, ...rest } = state;
	// A read for another query is dropped: its answer, whenever it comes, is not this one's.
	let kept = state.reading?.query === query ? { reading: state.reading } : {};
	return {
		...rest,
		...kept,
		query,
		moreFailed: false,
		refreshWanted: false,
		moreWanted: false,
	};
}

function begin(state: HistoryState, read: Asked): HistoryState {
	let id = state.clock + 1;
	return { ...state, clock: id, reading: { ...read, id } };
}

/** Typing settled: the query's first read starts, unless its pages are read or on their way. */
export function startHistory(state: HistoryState): HistoryState {
	let query = state.query;
	if (query === undefined || state.reading || state.read?.query === query) return state;
	return begin(state, { kind: "first", query });
}

/**
 * The open list read a change: every page shown is read again, once the read in flight lands if
 * one is, as it may have been read before the change. A query whose first read has not started
 * needs none: that read reads what is there.
 */
export function refreshHistory(state: HistoryState): HistoryState {
	let query = state.query;
	if (query === undefined) return state;
	if (state.reading) return { ...state, refreshWanted: true };
	if (state.read?.query !== query) return state;
	return begin(state, { kind: "refresh", query, pages: state.read.pages });
}

/** Show more: the page after those shown, once the read in flight lands if one is. */
export function moreHistory(state: HistoryState): HistoryState {
	let query = state.query;
	let read = state.read;
	if (query === undefined || read?.query !== query || !read.next) return state;
	if (state.reading?.kind === "more") return state;
	let asked = { ...state, moreFailed: false };
	if (state.reading) return { ...asked, moreWanted: true };
	return begin(asked, { kind: "more", query, cursor: read.next });
}

/** Try again after a failure: the query is read again, from its first page. */
export function retryHistory(state: HistoryState): HistoryState {
	let query = state.query;
	if (query === undefined || state.failed !== query || state.reading) return state;
	let { failed: _failed, ...rest } = state;
	return state.read?.query === query
		? begin(rest, { kind: "refresh", query, pages: state.read.pages })
		: begin(rest, { kind: "first", query });
}

/** What waited for the read that just landed, if it can run now. */
function follow(state: HistoryState): HistoryState {
	if (state.refreshWanted) {
		let refreshed = refreshHistory({ ...state, refreshWanted: false });
		if (refreshed.reading) return refreshed;
	}
	if (state.moreWanted) return moreHistory({ ...state, moreWanted: false });
	return state;
}

/** A read landed with these pages: the first or refreshed pages, or one more page. */
export function historyRead(
	state: HistoryState,
	id: number,
	pages: readonly DecisionHistoryPage[],
): HistoryState {
	let reading = state.reading;
	if (reading?.id !== id) return state;
	let { reading: _reading, failed: _failed, ...rest } = state;
	let cards = pages.flatMap(page => page.cards);
	let next = pages.at(-1)?.next;
	let read: Pages = reading.kind === "more" && state.read?.query === reading.query
		? {
			query: reading.query,
			cards: [...state.read.cards, ...cards],
			...(next ? { next } : {}),
			pages: state.read.pages + 1,
		}
		: { query: reading.query, cards, ...(next ? { next } : {}), pages: pages.length };
	// Whatever page failed before, these pages carry their own way on.
	return follow({ ...rest, read, moreFailed: false });
}

/** A read failed. */
export function historyFailed(state: HistoryState, id: number): HistoryState {
	let reading = state.reading;
	if (reading?.id !== id) return state;
	let { reading: _reading, read, ...rest } = state;
	if (reading.kind === "more") {
		return follow({ ...rest, ...(read ? { read } : {}), moreFailed: true });
	}
	// Another query's cards are let go with the failure: they were only shown while this one loaded.
	let own = read?.query === reading.query ? { read } : {};
	return { ...rest, ...own, failed: reading.query, refreshWanted: false, moreWanted: false };
}

/**
 * Repositories the person can no longer read take their past decisions with them at once. Pages
 * they leave empty offer no Show more after them and are read again, as are those of a read on
 * its way when they leave, which may hold their rows.
 */
export function dropHistoryRepositories(
	state: HistoryState,
	repositoryIds: ReadonlySet<string>,
): HistoryState {
	let read = state.read;
	let held = !!read && read.cards.some(card => repositoryIds.has(card.repositoryId));
	if (!held && !state.reading) return state;
	if (!read || !held) return refreshHistory(state);
	let { next, ...rest } = read;
	let cards = read.cards.filter(card => !repositoryIds.has(card.repositoryId));
	let emptied = cards.length === 0 && next !== undefined;
	let dropped: HistoryState = {
		...state,
		read: emptied ? { ...rest, cards } : { ...read, cards },
	};
	return emptied || state.reading ? refreshHistory(dropped) : dropped;
}

export type HistoryView = {
	status: DecisionHistoryStatus;
	cards: readonly DecisionHistoryCard[];
	more: boolean;
	moreStatus: "idle" | "loading" | "error";
};

const NO_CARDS: readonly DecisionHistoryCard[] = [];

/**
 * What the list shows. The query's own pages once read, beside a failure to read them again too;
 * while its first read is on its way, the pages of the query before, for the list to narrow as
 * typed; once that read fails, none.
 */
export function historyView(state: HistoryState, over = false): HistoryView {
	let query = state.query;
	if (over) return { status: "over-limit", cards: NO_CARDS, more: false, moreStatus: "idle" };
	if (query === undefined) {
		return { status: "idle", cards: NO_CARDS, more: false, moreStatus: "idle" };
	}
	let own = state.read?.query === query ? state.read : undefined;
	let failed = state.failed === query;
	let status: DecisionHistoryStatus = failed ? "error" : own ? "ready" : "loading";
	return {
		status,
		cards: own?.cards ?? (failed ? NO_CARDS : state.read?.cards ?? NO_CARDS),
		more: !!own?.next && !failed,
		moreStatus: state.reading?.kind === "more" || state.moreWanted
			? "loading"
			: state.moreFailed
			? "error"
			: "idle",
	};
}
