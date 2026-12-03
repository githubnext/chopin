import { describe, expect, test } from "bun:test";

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

import type { DecisionHistoryCard, DecisionHistoryPage } from "@chopin/protocol/decision-inbox";
import type { HistoryState } from "./history-model";

function card(id: string, repositoryId = "R_score"): DecisionHistoryCard {
	return {
		id,
		channelId: "doc",
		documentTitle: "Release plan",
		path: "/documents/octo-org/score/release-plan",
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: `Title ${id}`,
		prompt: `Prompt ${id}`,
		questions: 1,
		status: "answered",
		answer: "Yes",
		origin: "planner",
	};
}

function page(ids: string[], next?: string): DecisionHistoryPage {
	return {
		cards: ids.map(id => card(id)),
		...(next ? { next } : {}),
		unavailable: [],
		refused: [],
	};
}

function ids(state: HistoryState): string[] {
	return historyView(state).cards.map(value => value.id);
}

/** The read in flight, which a test answers. */
function reading(state: HistoryState) {
	expect(state.reading).toBeDefined();
	return state.reading!;
}

/** Every past decision asked for and its first page read: `first`, with more to come. */
function shown(first = ["a", "b"], next: string | undefined = "p2"): HistoryState {
	let state = startHistory(wantHistory(EMPTY_HISTORY, ""));
	return historyRead(state, reading(state).id, [page(first, next)]);
}

describe("reads, one at a time", () => {
	test("a refresh that lands after Show more was asked keeps the page Show more reads", () => {
		let state = refreshHistory(shown());
		let refresh = reading(state);
		expect(refresh).toMatchObject({ kind: "refresh", pages: 1 });

		// Show more waits for the refresh rather than racing it, and says it is loading.
		state = moreHistory(state);
		expect(state.reading).toBe(refresh);
		expect(historyView(state).moreStatus).toBe("loading");

		// The refresh lands; the page after its first is read next, from its own cursor.
		state = historyRead(state, refresh.id, [page(["new", "a"], "p2b")]);
		let more = reading(state);
		expect(more).toMatchObject({ kind: "more", cursor: "p2b" });
		state = historyRead(state, more.id, [page(["b", "c"])]);
		expect(ids(state)).toEqual(["new", "a", "b", "c"]);
		expect(state.read?.pages).toBe(2);
		expect(historyView(state)).toMatchObject({ status: "ready", more: false, moreStatus: "idle" });
		expect(state.reading).toBeUndefined();
	});

	test("a refresh asked while Show more is on its way never lets it go, and reads both pages again", () => {
		let state = moreHistory(shown());
		let more = reading(state);
		state = refreshHistory(state);
		// The page asked for stays on its way: nothing aborts it.
		expect(state.reading).toBe(more);

		state = historyRead(state, more.id, [page(["c"], "p3")]);
		expect(ids(state)).toEqual(["a", "b", "c"]);
		let refresh = reading(state);
		expect(refresh).toMatchObject({ kind: "refresh", pages: 2 });
		state = historyRead(state, refresh.id, [page(["new", "a"], "p2b"), page(["b", "c"], "p3b")]);
		expect(ids(state)).toEqual(["new", "a", "b", "c"]);
		expect(state.read?.pages).toBe(2);
		expect(historyView(state).more).toBe(true);
	});

	test("an answer to a read nobody waits on any more changes nothing", () => {
		let state = shown();
		let more = reading(moreHistory(state));
		// The search changed while that page was on its way.
		state = wantHistory(moreHistory(state), "release");
		expect(state.reading).toBeUndefined();
		expect(historyRead(state, more.id, [page(["stale"])])).toBe(state);
		expect(historyFailed(state, more.id)).toBe(state);
	});

	test("a refresh that lands clears a Show more that failed before it", () => {
		let state = moreHistory(shown());
		state = historyFailed(state, reading(state).id);
		expect(historyView(state).moreStatus).toBe("error");
		state = refreshHistory(state);
		state = historyRead(state, reading(state).id, [page(["new", "a"], "p2b")]);
		expect(historyView(state)).toMatchObject({ status: "ready", more: true, moreStatus: "idle" });
	});

	test("a page that could not be read says so, and is asked for again", () => {
		let state = moreHistory(shown());
		state = historyFailed(state, reading(state).id);
		expect(historyView(state)).toMatchObject({ status: "ready", moreStatus: "error", more: true });
		expect(ids(state)).toEqual(["a", "b"]);
		state = moreHistory(state);
		expect(reading(state)).toMatchObject({ kind: "more", cursor: "p2" });
		expect(historyView(state).moreStatus).toBe("loading");
	});
});

describe("cards are their query's", () => {
	test("another query's show only while the new one is first read, never beside its failure", () => {
		let state = startHistory(wantHistory(EMPTY_HISTORY, "release"));
		state = historyRead(state, reading(state).id, [page(["r1", "r2"])]);

		// Typed on: what "release" found stays, for the list to narrow, while "release plan" loads.
		state = wantHistory(state, "release plan");
		expect(historyView(state)).toMatchObject({ status: "loading", more: false });
		expect(ids(state)).toEqual(["r1", "r2"]);

		// A change the open list read before typing settles reads nothing of "release" again.
		state = refreshHistory(state);
		expect(state.reading).toBeUndefined();
		expect(historyView(state).status).toBe("loading");

		// "release plan" fails: none of what "release" found is shown beside the failure.
		state = startHistory(state);
		state = historyFailed(state, reading(state).id);
		expect(historyView(state)).toMatchObject({ status: "error", cards: [], more: false });

		// Tried again, it answers, and only its own cards are shown.
		state = retryHistory(state);
		expect(reading(state)).toMatchObject({ kind: "first", query: "release plan" });
		expect(historyView(state).cards).toEqual([]);
		state = historyRead(state, state.reading!.id, [page(["p1"])]);
		expect(historyView(state)).toMatchObject({ status: "ready" });
		expect(ids(state)).toEqual(["p1"]);
	});

	test("the moment the new query answers, the old one's cards are gone", () => {
		let state = shown(["a", "b"]);
		state = startHistory(wantHistory(state, "cadence"));
		expect(ids(state)).toEqual(["a", "b"]);
		state = historyRead(state, reading(state).id, [page([])]);
		expect(historyView(state)).toMatchObject({ status: "ready", cards: [] });
	});

	test("a refresh of a query's own cards that fails keeps them beside the failure", () => {
		let state = refreshHistory(shown());
		state = historyFailed(state, reading(state).id);
		expect(historyView(state).status).toBe("error");
		expect(ids(state)).toEqual(["a", "b"]);
		state = retryHistory(state);
		expect(reading(state)).toMatchObject({ kind: "refresh", pages: 1 });
	});

	test("a refresh while a query's first read is on its way reads it again once it lands", () => {
		let state = startHistory(wantHistory(EMPTY_HISTORY, ""));
		let first = reading(state);
		state = refreshHistory(state);
		expect(state.reading).toBe(first);
		state = historyRead(state, first.id, [page(["a"])]);
		expect(reading(state)).toMatchObject({ kind: "refresh", pages: 1 });
	});

	test("a hidden list keeps nothing, and asks for nothing", () => {
		let state = wantHistory(shown(), undefined);
		expect(historyView(state)).toMatchObject({ status: "idle", cards: [] });
		expect(refreshHistory(state)).toBe(state);
		expect(startHistory(state)).toBe(state);
	});

	test("a search past the limits says so and shows nothing", () => {
		expect(historyView(shown(), true)).toMatchObject({ status: "over-limit", cards: [] });
	});

	test("a refused repository that held the whole page shown offers no Show more, and reads again", () => {
		let state = startHistory(wantHistory(EMPTY_HISTORY, ""));
		state = historyRead(state, reading(state).id, [{
			cards: [card("g1", "R_gone"), card("g2", "R_gone")],
			next: "p2",
			unavailable: [],
			refused: [],
		}]);
		state = dropHistoryRepositories(state, new Set(["R_gone"]));
		expect(historyView(state)).toMatchObject({ cards: [], more: false });
		// What follows the page it held is read again from the first, without the repository.
		expect(reading(state)).toMatchObject({ kind: "refresh", pages: 1 });
	});

	test("a refused repository during a read reads again once it lands, as it may hold its rows", () => {
		let state = refreshHistory(shown());
		let refresh = reading(state);
		state = dropHistoryRepositories(state, new Set(["R_gone"]));
		expect(state.reading).toBe(refresh);
		state = historyRead(state, refresh.id, [{
			cards: [card("a"), card("g1", "R_gone")],
			unavailable: [],
			refused: [],
		}]);
		expect(reading(state)).toMatchObject({ kind: "refresh", pages: 1 });
	});

	test("repositories the person can no longer read take their past decisions with them", () => {
		let state = shown();
		let read = state.read!;
		state = {
			...state,
			read: { ...read, cards: [...read.cards, card("elsewhere", "R_gone")] },
		};
		let dropped = dropHistoryRepositories(state, new Set(["R_gone"]));
		expect(ids(dropped)).toEqual(["a", "b"]);
		expect(dropHistoryRepositories(dropped, new Set(["R_gone"]))).toBe(dropped);
	});
});
