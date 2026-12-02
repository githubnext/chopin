/**
 * Past decisions for the Decisions list's search: the settled decisions the server finds for the
 * query as typed, read once typing settles and a page at a time after that. Only the latest
 * query's answers are kept; an answer to an earlier one is dropped.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { historyPage } from "./inbox-api";
import { historyQuery, overSearchLimit } from "./inbox-model";

import type { DecisionHistoryCard } from "@chopin/protocol/decision-inbox";

/** `over-limit`: the search holds more words or characters than past decisions are searched with. */
export type DecisionHistoryStatus = "idle" | "over-limit" | "loading" | "ready" | "error";

export type DecisionHistory = {
	/** `idle` with no query to search. */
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

type Found = {
	query?: string;
	status: DecisionHistoryStatus;
	cards: DecisionHistoryCard[];
	next?: string;
	moreStatus: DecisionHistory["moreStatus"];
};

/** Typing settles for this long before a search is sent. */
const SEARCH_SETTLE_MS = 250;

const IDLE: Found = { status: "idle", cards: [], moreStatus: "idle" };

export function useDecisionHistory(query: string, enabled: boolean): DecisionHistory {
	let sent = enabled ? historyQuery(query) : undefined;
	let over = enabled && overSearchLimit(query);
	let [found, setFound] = useState<Found>(IDLE);
	let [attempt, setAttempt] = useState(0);
	let current = useRef(found);
	current.current = found;
	let reading = useRef<AbortController>(undefined);

	useEffect(() => {
		reading.current?.abort();
		if (!sent) {
			setFound(IDLE);
			return;
		}
		// What the last search found stays shown, narrowed by the list as typed, until this one answers.
		setFound(state => ({ query: sent, status: "loading", cards: state.cards, moreStatus: "idle" }));
		let abort = new AbortController();
		let timer = window.setTimeout(() => {
			historyPage(sent, undefined, abort.signal).then(
				page => {
					if (abort.signal.aborted) return;
					setFound({
						query: sent,
						status: "ready",
						cards: page.cards,
						...(page.next ? { next: page.next } : {}),
						moreStatus: "idle",
					});
				},
				() => {
					// What an earlier search found is not this one's: none is shown beside the failure.
					if (!abort.signal.aborted) {
						setFound({ query: sent, status: "error", cards: [], moreStatus: "idle" });
					}
				},
			);
		}, SEARCH_SETTLE_MS);
		return () => {
			window.clearTimeout(timer);
			abort.abort();
		};
	}, [sent, attempt]);

	let onMore = useCallback(() => {
		let { query: searched, next, moreStatus } = current.current;
		if (!searched || !next || moreStatus === "loading") return;
		let abort = new AbortController();
		reading.current = abort;
		setFound(state => ({ ...state, moreStatus: "loading" }));
		historyPage(searched, next, abort.signal).then(
			page => {
				if (abort.signal.aborted || current.current.query !== searched) return;
				setFound(state => {
					let { next: _read, ...rest } = state;
					return {
						...rest,
						cards: [...state.cards, ...page.cards],
						...(page.next ? { next: page.next } : {}),
						moreStatus: "idle",
					};
				});
			},
			() => {
				if (abort.signal.aborted || current.current.query !== searched) return;
				setFound(state => ({ ...state, moreStatus: "error" }));
			},
		);
	}, []);
	useEffect(() => () => reading.current?.abort(), []);

	let onRetry = useCallback(() => setAttempt(value => value + 1), []);

	return useMemo(() => ({
		status: over ? "over-limit" : found.status,
		cards: over ? [] : found.cards,
		more: !over && !!found.next,
		moreStatus: found.moreStatus,
		onMore,
		onRetry,
	}), [found, onMore, onRetry, over]);
}
