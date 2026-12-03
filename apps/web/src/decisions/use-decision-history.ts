/**
 * Past decisions for the Decisions list: every settled decision the person can read, newest asked
 * first, or those the list's search finds once typing settles, a page at a time. The state and
 * its rules are `history-model.ts`; this runs its reads. When the open list sees a card leave
 * (`refresh` rises), as when a decision is answered, the pages shown are read again from the
 * first, so the card takes its place here and none is skipped.
 */

import { useCallback, useEffect, useMemo, useReducer } from "react";

import {
	dropHistoryRepositories,
	EMPTY_HISTORY,
	historyFailed,
	historyRead,
	historyView,
	moreHistory,
	refreshHistory,
	retryHistory,
	startHistory,
	wantHistory,
} from "./history-model";
import { historyPage } from "./inbox-api";
import { historyRequest, overSearchLimit } from "./inbox-model";

import type { DecisionHistoryCard, DecisionHistoryPage } from "@chopin/protocol/decision-inbox";
import type { DecisionHistoryStatus, HistoryRead, HistoryState } from "./history-model";

export type { DecisionHistoryStatus };

export type DecisionHistory = {
	/** `idle` while the list is not shown, or for a search no decision could hold. */
	status: DecisionHistoryStatus;
	/** What was found, newest asked first. */
	cards: readonly DecisionHistoryCard[];
	/** Another page can be read. */
	more: boolean;
	/** The next page is being read, or reading it failed. */
	moreStatus: "idle" | "loading" | "error";
	onMore: () => void;
	onRetry: () => void;
};

/** Typing settles for this long before a search is sent, and a burst of changes before a refresh. */
const SEARCH_SETTLE_MS = 250;

type Action =
	| { type: "want"; query: string | undefined }
	| { type: "start" }
	| { type: "refresh" }
	| { type: "more" }
	| { type: "retry" }
	| { type: "read"; id: number; pages: DecisionHistoryPage[] }
	| { type: "failed"; id: number }
	| { type: "drop"; repositoryIds: ReadonlySet<string> };

function reduce(state: HistoryState, action: Action): HistoryState {
	switch (action.type) {
		case "want":
			return wantHistory(state, action.query);
		case "start":
			return startHistory(state);
		case "refresh":
			return refreshHistory(state);
		case "more":
			return moreHistory(state);
		case "retry":
			return retryHistory(state);
		case "read":
			return historyRead(state, action.id, action.pages);
		case "failed":
			return historyFailed(state, action.id);
		case "drop":
			return dropHistoryRepositories(state, action.repositoryIds);
	}
}

/** The pages one read asks for: from the first, as many as a refresh reads again, or the next. */
async function pagesOf(read: HistoryRead, signal: AbortSignal): Promise<DecisionHistoryPage[]> {
	if (read.kind === "more") return [await historyPage(read.query, read.cursor, signal)];
	let wanted = read.kind === "refresh" ? read.pages : 1;
	let pages: DecisionHistoryPage[] = [];
	let cursor: string | undefined;
	do {
		let page = await historyPage(read.query, cursor, signal);
		pages.push(page);
		cursor = page.next;
	} while (cursor && pages.length < wanted);
	return pages;
}

export function useDecisionHistory(
	query: string,
	enabled: boolean,
	/** Rises each time the open list sees a card leave it. */
	refresh = 0,
	/** Repositories the person can no longer read. */
	dropped?: ReadonlySet<string>,
): DecisionHistory {
	let wanted = enabled ? historyRequest(query) : undefined;
	let over = enabled && overSearchLimit(query);
	let [state, dispatch] = useReducer(reduce, EMPTY_HISTORY);

	// The query is asked for at once, so what was read for another is narrowed as typed; its first
	// read starts once typing settles.
	useEffect(() => {
		dispatch({ type: "want", query: wanted });
		if (wanted === undefined) return;
		let timer = window.setTimeout(() => dispatch({ type: "start" }), SEARCH_SETTLE_MS);
		return () => window.clearTimeout(timer);
	}, [wanted]);

	useEffect(() => {
		if (refresh === 0) return;
		let timer = window.setTimeout(() => dispatch({ type: "refresh" }), SEARCH_SETTLE_MS);
		return () => window.clearTimeout(timer);
	}, [refresh]);

	useEffect(() => {
		if (dropped && dropped.size > 0) dispatch({ type: "drop", repositoryIds: dropped });
	}, [dropped]);

	// One read at a time; one the state no longer waits on is let go.
	let reading = state.reading;
	useEffect(() => {
		if (!reading) return;
		let controller = new AbortController();
		pagesOf(reading, controller.signal).then(
			pages => {
				if (!controller.signal.aborted) dispatch({ type: "read", id: reading.id, pages });
			},
			() => {
				if (!controller.signal.aborted) dispatch({ type: "failed", id: reading.id });
			},
		);
		return () => controller.abort();
	}, [reading?.id]);

	let onMore = useCallback(() => dispatch({ type: "more" }), []);
	let onRetry = useCallback(() => dispatch({ type: "retry" }), []);
	let view = useMemo(() => historyView(state, over), [state, over]);
	return useMemo(() => ({ ...view, onMore, onRetry }), [view, onMore, onRetry]);
}
