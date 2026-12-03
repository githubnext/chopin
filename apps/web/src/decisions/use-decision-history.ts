/**
 * Past decisions for the Decisions list: every settled decision the person can read, newest asked
 * first, or those the list's search finds once typing settles, a page at a time. Only the latest
 * query's answers are kept; an answer to an earlier one is dropped. When the open list reads a
 * change (`refresh` rises), as when a decision is answered, the pages shown are read again from
 * the first, so one that left the open list takes its place here and none is skipped.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { historyPage } from "./inbox-api";
import { historyRequest, overSearchLimit } from "./inbox-model";

import type { DecisionHistoryCard } from "@chopin/protocol/decision-inbox";

/** `over-limit`: the search holds more words or characters than past decisions are searched with. */
export type DecisionHistoryStatus = "idle" | "over-limit" | "loading" | "ready" | "error";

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

type Found = {
	/** What was asked: the search, or "" for every past decision. */
	query?: string;
	status: DecisionHistoryStatus;
	cards: DecisionHistoryCard[];
	next?: string;
	moreStatus: DecisionHistory["moreStatus"];
	/** Pages read, which a refresh reads again. */
	pages: number;
};

/** Typing settles for this long before a search is sent, and a burst of changes before a refresh. */
const SEARCH_SETTLE_MS = 250;

const IDLE: Found = { status: "idle", cards: [], moreStatus: "idle", pages: 0 };

export function useDecisionHistory(
	query: string,
	enabled: boolean,
	/** Rises each time the open list reads a change. */
	refresh = 0,
): DecisionHistory {
	let sent = enabled ? historyRequest(query) : undefined;
	let over = enabled && overSearchLimit(query);
	let [found, setFound] = useState<Found>(IDLE);
	let [attempt, setAttempt] = useState(0);
	let current = useRef(found);
	current.current = found;
	let reading = useRef<AbortController>(undefined);

	useEffect(() => {
		reading.current?.abort();
		if (sent === undefined) {
			setFound(IDLE);
			return;
		}
		// The same list read again keeps what it shows, and as many pages, until the read answers.
		let again = current.current.query === sent;
		let pages = again ? Math.max(1, current.current.pages) : 1;
		// What the last search found stays shown, narrowed by the list as typed, until this one answers.
		setFound(state =>
			again && state.status !== "error"
				? state
				: { query: sent, status: "loading", cards: state.cards, moreStatus: "idle", pages }
		);
		let abort = new AbortController();
		let timer = window.setTimeout(async () => {
			try {
				let cards: DecisionHistoryCard[] = [];
				let next: string | undefined;
				let read = 0;
				do {
					let page = await historyPage(sent, next, abort.signal);
					cards.push(...page.cards);
					next = page.next;
					read++;
				} while (next && read < pages);
				if (abort.signal.aborted) return;
				setFound({
					query: sent,
					status: "ready",
					cards,
					...(next ? { next } : {}),
					moreStatus: "idle",
					pages: read,
				});
			} catch {
				// What an earlier search found is not this one's: none is shown beside the failure.
				if (!abort.signal.aborted) {
					setFound(state => ({
						query: sent,
						status: "error",
						cards: again ? state.cards : [],
						moreStatus: "idle",
						pages,
					}));
				}
			}
		}, SEARCH_SETTLE_MS);
		return () => {
			window.clearTimeout(timer);
			abort.abort();
		};
	}, [sent, attempt, refresh]);

	let onMore = useCallback(() => {
		let { query: searched, next, moreStatus } = current.current;
		if (searched === undefined || !next || moreStatus === "loading") return;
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
						pages: state.pages + 1,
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
