import { describe, expect, test } from "bun:test";

import {
	applyDocumentRead,
	applyWholeRead,
	cardKey,
	cardsLeft,
	compareCards,
	dayGroup,
	dayGroups,
	EMPTY_INBOX,
	filterCards,
	historyQuery,
	historyRequest,
	inboxCards,
	inboxView,
	nextAfter,
	overSearchLimit,
	pastCards,
	sendRead,
	shownRows,
	stepFrom,
	withoutCard,
	withoutRepositories,
} from "./inbox-model";

import { decisionPath, parseDecisionPath, pastDecisionPath } from "./inbox-path";

import type { DecisionHistoryCard, DecisionInboxCard } from "@chopin/protocol/decision-inbox";

const NOW = new Date(2026, 10, 30, 15, 0, 0);

function minutesAgo(minutes: number): string {
	return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

function card(
	id: string,
	overrides: Partial<DecisionInboxCard> = {},
): DecisionInboxCard {
	return {
		id,
		generation: 1,
		channelId: "doc-a",
		channelRevision: 1,
		documentTitle: "Verify create order",
		path: "/documents/octo-org/corner-shop/verify-create-order",
		repositoryId: "R_shop",
		repositoryOwner: "octo-org",
		repositoryName: "corner-shop",
		projectPosition: 0,
		title: `Title ${id}`,
		prompt: `Prompt ${id}`,
		questions: 1,
		unanswered: 1,
		status: "open",
		origin: "planner",
		draft: false,
		canAnswer: true,
		seen: false,
		...overrides,
	};
}

function keys(cards: readonly DecisionInboxCard[]): string[] {
	return cards.map(cardKey);
}

describe("order", () => {
	test("newest asked first, undated last, then card id and document id descending", () => {
		let cards = [
			card("01-undated", { channelId: "doc-b" }),
			card("old", { askedAt: minutesAgo(600) }),
			card("02-undated", { channelId: "doc-a" }),
			card("new", { askedAt: minutesAgo(1) }),
			card("02-undated", { channelId: "doc-b" }),
			card("tie-a", { askedAt: minutesAgo(5) }),
			card("tie-b", { askedAt: minutesAgo(5) }),
		];
		expect(keys(cards.toSorted(compareCards))).toEqual([
			"doc-a/new",
			"doc-a/tie-b",
			"doc-a/tie-a",
			"doc-a/old",
			"doc-b/02-undated",
			"doc-a/02-undated",
			"doc-b/01-undated",
		]);
	});

	test("the list is the same whichever document's read arrived first", () => {
		let a = [card("x", { askedAt: minutesAgo(3) }), card("y", { askedAt: minutesAgo(9) })];
		let b = [card("z", { askedAt: minutesAgo(5), channelId: "doc-b" })];
		let first = applyDocumentRead(
			applyDocumentRead(EMPTY_INBOX, "doc-a", 1, 1, a),
			"doc-b",
			2,
			1,
			b,
		);
		let second = applyDocumentRead(
			applyDocumentRead(EMPTY_INBOX, "doc-b", 1, 1, b),
			"doc-a",
			2,
			1,
			a,
		);
		expect(keys(inboxCards(first))).toEqual(["doc-a/x", "doc-b/z", "doc-a/y"]);
		expect(keys(inboxCards(second))).toEqual(keys(inboxCards(first)));
	});
});

describe("dividers", () => {
	test("Today, Yesterday and Earlier by the reader's calendar day", () => {
		let midnight = new Date(2026, 10, 30, 0, 0, 0).getTime();
		expect(dayGroup(new Date(midnight + 1).toISOString(), NOW)).toBe("Today");
		expect(dayGroup(new Date(midnight - 1).toISOString(), NOW)).toBe("Yesterday");
		expect(dayGroup(new Date(midnight - 86_400_000 - 1).toISOString(), NOW)).toBe("Earlier");
		expect(dayGroup(undefined, NOW)).toBe("Earlier");
	});

	test("a card asked a little ahead of this clock is still Today, never below Earlier", () => {
		expect(dayGroup(new Date(NOW.getTime() + 86_400_000).toISOString(), NOW)).toBe("Today");
	});

	test("each divider appears once, in list order", () => {
		let cards = [
			card("ahead", { askedAt: new Date(NOW.getTime() + 60_000).toISOString() }),
			card("today", { askedAt: minutesAgo(30) }),
			card("yesterday", { askedAt: minutesAgo(60 * 20) }),
			card("week", { askedAt: minutesAgo(60 * 24 * 7) }),
			card("undated"),
		].sort(compareCards);
		expect(dayGroups(cards, NOW).map(group => [group.label, group.cards.map(value => value.id)]))
			.toEqual([
				["Today", ["ahead", "today"]],
				["Yesterday", ["yesterday"]],
				["Earlier", ["week", "undated"]],
			]);
	});
});

describe("search", () => {
	let cards = [
		card("a", { title: "Empty cart", prompt: "What should create_order answer?" }),
		card("b", { title: "Banner", repositoryName: "design-system", documentTitle: "Count tokens" }),
		card("c", {
			title: "Paging",
			documentTitle: "Verify endpoint",
			parent: { channelId: "p", title: "Verify the corner shop" },
		}),
	];

	test("matches every word in the title, question, project and document", () => {
		expect(filterCards(cards, "cart").map(value => value.id)).toEqual(["a"]);
		expect(filterCards(cards, "CREATE_ORDER").map(value => value.id)).toEqual(["a"]);
		expect(filterCards(cards, "design tokens").map(value => value.id)).toEqual(["b"]);
		expect(filterCards(cards, "corner shop").map(value => value.id)).toEqual(["a", "c"]);
		expect(filterCards(cards, "verify paging").map(value => value.id)).toEqual(["c"]);
		expect(filterCards(cards, "  ").map(value => value.id)).toEqual(["a", "b", "c"]);
		expect(filterCards(cards, "refund")).toEqual([]);
	});

	test("matches a past decision's answer too", () => {
		let settled: DecisionHistoryCard = {
			id: "s",
			channelId: "doc-r",
			documentTitle: "Release plan",
			path: "/documents/octo-org/score/release-plan",
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Cadence",
			prompt: "How often do we release?",
			questions: 1,
			status: "answered",
			answer: "Every Tuesday",
			origin: "planner",
		};
		expect(filterCards([settled], "tuesday release")).toEqual([settled]);
		expect(filterCards([settled], "monday")).toEqual([]);
	});

	test("sends a past search only for words the server takes", () => {
		expect(historyQuery("  weekly  release ")).toBe("weekly  release");
		expect(historyQuery(" \t")).toBeUndefined();
		expect(historyQuery("a".repeat(200))).toBe("a".repeat(200));
		expect(historyQuery("a".repeat(201))).toBeUndefined();
		let ten = Array.from({ length: 10 }, (_, index) => `w${index}`).join(" ");
		expect(historyQuery(ten)).toBe(ten);
		expect(historyQuery(`${ten} w10`)).toBeUndefined();
		expect(historyQuery(`${ten} W0`)).toBe(`${ten} W0`);
		// No decision holds a NUL; the server refuses one.
		expect(historyQuery("yes\0no")).toBeUndefined();
	});

	test("says when a search holds more than past decisions are searched with", () => {
		let ten = Array.from({ length: 10 }, (_, index) => `w${index}`).join(" ");
		expect(overSearchLimit(ten)).toBe(false);
		expect(overSearchLimit(`${ten} w10`)).toBe(true);
		expect(overSearchLimit("a".repeat(200))).toBe(false);
		expect(overSearchLimit(` ${"a".repeat(201)} `)).toBe(true);
		expect(overSearchLimit("")).toBe(false);
	});

	test("lists a past decision once, and never one the open list holds", () => {
		let settled = (id: string, channelId = "doc-a") =>
			({ id, channelId, status: "answered" }) as DecisionHistoryCard;
		let found = [settled("one"), settled("two"), settled("one"), settled("one", "doc-b")];
		expect(pastCards(found, [card("two")]).map(cardKey)).toEqual(["doc-a/one", "doc-b/one"]);
	});

	test("asks for every past decision with nothing typed, else the search as sent", () => {
		expect(historyRequest("")).toBe("");
		expect(historyRequest(" \t")).toBe("");
		expect(historyRequest("  weekly ")).toBe("weekly");
		expect(historyRequest("a".repeat(201))).toBeUndefined();
		expect(historyRequest("yes\0no")).toBeUndefined();
	});

	test("a card answered while the page is open is never in both lists, and is past once read", () => {
		let settled = (id: string, channelId = "doc-a") =>
			({ id, channelId, status: "answered" }) as DecisionHistoryCard;
		let answered = card("answered", { askedAt: minutesAgo(30) });
		let waiting = card("waiting", { channelId: "doc-b", askedAt: minutesAgo(10) });
		let first = sendRead(EMPTY_INBOX);
		let open = applyWholeRead(first.state, [answered, waiting], first.sent);
		let both = (state: typeof open, found: DecisionHistoryCard[]) => [
			...inboxCards(state).map(cardKey),
			...pastCards(found, inboxCards(state)).map(cardKey),
		];
		let before = [settled("older")];
		expect(both(open, before)).toEqual(["doc-b/waiting", "doc-a/answered", "doc-a/older"]);

		// Past decisions read again first, while the open list still holds it: it shows once, open.
		let refreshed = [settled("answered"), settled("older")];
		expect(both(open, refreshed)).toEqual(["doc-b/waiting", "doc-a/answered", "doc-a/older"]);

		// Its document read without it, at the answer's revision: it is past, once.
		let read = sendRead(open, "doc-a");
		let taken = applyDocumentRead(read.state, "doc-a", read.sent, 2, []);
		expect(both(taken, refreshed)).toEqual(["doc-b/waiting", "doc-a/answered", "doc-a/older"]);
		expect(inboxCards(taken).map(cardKey)).toEqual(["doc-b/waiting"]);

		// Saved from this browser: it leaves the open list at once, and is past once read again.
		let saved = withoutCard(open, cardKey(answered), 2);
		expect(both(saved, refreshed).filter(key => key === "doc-a/answered")).toHaveLength(1);
		for (let state of [open, taken, saved]) {
			for (let found of [before, refreshed]) {
				let keys = both(state, found);
				expect(new Set(keys).size).toBe(keys.length);
			}
		}
	});
});

describe("past decisions read again", () => {
	test("only when a card leaves the open list, not for a read that changes nothing or adds", () => {
		let first = sendRead(EMPTY_INBOX);
		let open = applyWholeRead(first.state, [card("a"), card("b")], first.sent);
		expect(cardsLeft(EMPTY_INBOX, open)).toBe(false);
		// The same list read again, as when the window comes back into use.
		let again = sendRead(open);
		let same = applyWholeRead(again.state, [card("a"), card("b")], again.sent);
		expect(cardsLeft(open, same)).toBe(false);
		// A card asked, or one changed in place, as when someone starts an answer in its document.
		let read = sendRead(same, "doc-a");
		let asked = applyDocumentRead(read.state, "doc-a", read.sent, 2, [
			card("a", { draft: true }),
			card("b"),
			card("c"),
		]);
		expect(cardsLeft(same, asked)).toBe(false);
		// One answered here or elsewhere, or out of reach.
		expect(cardsLeft(asked, withoutCard(asked, "doc-a/b", 3))).toBe(true);
		expect(cardsLeft(asked, withoutRepositories(asked, ["R_shop"]))).toBe(true);
	});
});

describe("addresses", () => {
	test("an open card's and a past card's are told apart, and read back", () => {
		let value = { channelId: "doc/a", id: "card 1" };
		expect(decisionPath(value)).toBe("/decisions/doc%2Fa/card%201");
		expect(pastDecisionPath(value)).toBe("/decisions/past/doc%2Fa/card%201");
		expect(parseDecisionPath(decisionPath(value))).toEqual({
			channelId: "doc/a",
			cardId: "card 1",
		});
		expect(parseDecisionPath(pastDecisionPath(value))).toEqual({
			channelId: "doc/a",
			cardId: "card 1",
			past: true,
		});
		// A document named "past" keeps its open cards' addresses.
		expect(parseDecisionPath("/decisions/past/card")).toEqual({
			channelId: "past",
			cardId: "card",
		});
		expect(parseDecisionPath("/decisions")).toEqual({});
		expect(parseDecisionPath("/decisions/past/a/b/c")).toBeUndefined();
	});
});

describe("reads", () => {
	test("a document's read replaces its rows, and a read sent before it never wins", () => {
		let first = sendRead(EMPTY_INBOX, "doc-a");
		let second = sendRead(first.state, "doc-a");
		let state = applyDocumentRead(second.state, "doc-a", second.sent, 5, [card("new")]);
		state = applyDocumentRead(state, "doc-a", first.sent, 5, [card("old")]);
		expect(keys(inboxCards(state))).toEqual(["doc-a/new"]);
		let third = sendRead(state, "doc-a");
		state = applyDocumentRead(third.state, "doc-a", third.sent, 6, []);
		expect(inboxCards(state)).toEqual([]);
	});

	test("an older revision never wins, whenever it was sent", () => {
		let first = sendRead(EMPTY_INBOX, "doc-a");
		let state = applyDocumentRead(first.state, "doc-a", first.sent, 5, [card("new")]);
		let second = sendRead(state, "doc-a");
		state = applyDocumentRead(second.state, "doc-a", second.sent, 4, [card("old")]);
		expect(keys(inboxCards(state))).toEqual(["doc-a/new"]);
	});

	test("a read sent before the whole list's is dropped, even at the same revision", () => {
		let early = sendRead(EMPTY_INBOX, "doc-a");
		let whole = sendRead(early.state);
		// Archived: the whole read no longer lists the document, at the revision it had.
		let state = applyWholeRead(whole.state, [], whole.sent);
		state = applyDocumentRead(state, "doc-a", early.sent, 1, [card("resurrected")]);
		expect(inboxCards(state)).toEqual([]);
	});

	test("a document read sent after the whole list's keeps its rows, whichever lands first", () => {
		let whole = sendRead(EMPTY_INBOX);
		let later = sendRead(whole.state, "doc-a");
		let listed = [card("stale-a"), card("b", { channelId: "doc-b" })];
		let first = applyDocumentRead(later.state, "doc-a", later.sent, 2, [card("asked")]);
		first = applyWholeRead(first, listed, whole.sent);
		let second = applyWholeRead(later.state, listed, whole.sent);
		second = applyDocumentRead(second, "doc-a", later.sent, 2, [card("asked")]);
		expect(keys(inboxCards(first)).sort()).toEqual(["doc-a/asked", "doc-b/b"]);
		expect(keys(inboxCards(second)).sort()).toEqual(["doc-a/asked", "doc-b/b"]);
	});

	test("a whole read sent before a save never brings the saved card back", () => {
		let whole = sendRead(EMPTY_INBOX);
		let state = applyDocumentRead(whole.state, "doc-a", 0, 1, []);
		state = { ...state, documents: new Map([["doc-a", [card("c1")]]]) };
		// Saved at revision 2: it leaves, and the read sent after the save fences the document.
		state = withoutCard(state, "doc-a/c1", 2);
		let after = sendRead(state, "doc-a");
		state = applyWholeRead(after.state, [card("c1", { channelRevision: 1 })], whole.sent);
		expect(inboxCards(state)).toEqual([]);
		state = applyDocumentRead(state, "doc-a", after.sent, 2, []);
		expect(inboxCards(state)).toEqual([]);
	});

	test("an older whole read never replaces a newer one", () => {
		let older = sendRead(EMPTY_INBOX);
		let newer = sendRead(older.state);
		let state = applyWholeRead(newer.state, [card("now")], newer.sent);
		state = applyWholeRead(state, [card("then")], older.sent);
		expect(keys(inboxCards(state))).toEqual(["doc-a/now"]);
	});

	test("repositories GitHub could not be asked about keep their rows", () => {
		let seed = sendRead(EMPTY_INBOX, "doc-a");
		let state = applyDocumentRead(seed.state, "doc-a", seed.sent, 1, [card("kept")]);
		let whole = sendRead(state);
		state = applyWholeRead(whole.state, [], whole.sent, ["R_shop"]);
		expect(keys(inboxCards(state))).toEqual(["doc-a/kept"]);
		let again = sendRead(state);
		state = applyWholeRead(again.state, [], again.sent);
		expect(inboxCards(state)).toEqual([]);
	});

	test("a saved card leaves unless a read at or after the save already stands", () => {
		let state = applyDocumentRead(EMPTY_INBOX, "doc-a", 1, 3, [card("x"), card("y")]);
		expect(keys(inboxCards(withoutCard(state, "doc-a/x", 4)))).toEqual(["doc-a/y"]);
		// Reopened at 3 after the save committed at 2: the newer read stands.
		expect(keys(inboxCards(withoutCard(state, "doc-a/x", 2))).sort()).toEqual([
			"doc-a/x",
			"doc-a/y",
		]);
	});

	test("repositories the person lost leave with all their cards", () => {
		let state = applyDocumentRead(EMPTY_INBOX, "doc-a", 1, 1, [card("x")]);
		state = applyDocumentRead(state, "doc-b", 2, 1, [
			card("y", { channelId: "doc-b", repositoryId: "R_other" }),
		]);
		expect(keys(inboxCards(withoutRepositories(state, ["R_shop"])))).toEqual(["doc-b/y"]);
	});
});

describe("stepping and advancing", () => {
	let cards = [
		card("a", { askedAt: minutesAgo(1) }),
		card("b", { askedAt: minutesAgo(2) }),
		card("c", { askedAt: minutesAgo(3) }),
	];

	test("K and J stop at either end", () => {
		expect(stepFrom(cards, "doc-a/b", 1)?.id).toBe("c");
		expect(stepFrom(cards, "doc-a/b", -1)?.id).toBe("a");
		expect(stepFrom(cards, "doc-a/c", 1)).toBeUndefined();
		expect(stepFrom(cards, "doc-a/a", -1)).toBeUndefined();
	});

	test("after a save: the next card, else the one before, else nowhere", () => {
		expect(nextAfter(cards, cards[0]!)?.id).toBe("b");
		expect(nextAfter(cards, cards[2]!)?.id).toBe("b");
		expect(nextAfter([cards[1]!], cards[1]!)).toBeUndefined();
	});

	test("a saved card the list already lost still leads to the card that followed it", () => {
		let without = [cards[0]!, cards[2]!];
		expect(nextAfter(without, cards[1]!)?.id).toBe("c");
		expect(nextAfter([cards[0]!], cards[1]!)?.id).toBe("a");
	});
});

describe("the inbox view", () => {
	let cards = [
		card("a", { askedAt: minutesAgo(1) }),
		card("b", { askedAt: minutesAgo(2) }),
		card("c", { askedAt: minutesAgo(3) }),
		card("d", { askedAt: minutesAgo(4) }),
		card("e", { askedAt: minutesAgo(5) }),
	];

	test("loading, error and empty before a card can be shown", () => {
		expect(inboxView({ cards: [], status: "loading" }).kind).toBe("loading");
		expect(inboxView({ cards: [], status: "error" }).kind).toBe("error");
		expect(inboxView({ cards: [], status: "ready" }).kind).toBe("empty");
		expect(inboxView({ cards, status: "ready" })).toEqual({ kind: "first", card: cards[0] });
	});

	test("a card shows its place, of the whole list, and the three after it", () => {
		let view = inboxView({ cards, key: "doc-a/b", status: "ready" });
		expect(view.kind === "card" && [view.index, view.total, view.upNext.map(value => value.id)])
			.toEqual([1, 5, ["c", "d", "e"]]);
	});

	test("a card that leaves while shown was answered elsewhere, and offers the next", () => {
		let view = inboxView({
			before: cards,
			cards: cards.filter(value => value.id !== "b"),
			key: "doc-a/b",
			status: "ready",
		});
		expect(view.kind === "gone" && [view.elsewhere, view.next?.id, view.total])
			.toEqual([true, "c", 4]);
	});

	test("a card that leaves while this browser saves it is the save's, not news", () => {
		let view = inboxView({
			before: cards,
			cards: cards.filter(value => value.id !== "b"),
			key: "doc-a/b",
			saving: true,
			status: "ready",
		});
		expect(view.kind).toBe("saving");
	});

	test("a listed card its read still cannot find says so, and offers the next findable one", () => {
		let view = inboxView({
			cards,
			key: "doc-a/b",
			status: "ready",
			unfound: new Set(["doc-a/b", "doc-a/c"]),
		});
		expect(view.kind === "unfound" && [view.next?.id, view.total]).toEqual(["d", 5]);
		let last = inboxView({
			cards: [cards[0]!],
			key: "doc-a/a",
			status: "ready",
			unfound: new Set(["doc-a/a"]),
		});
		expect(last.kind === "unfound" && last.next).toBeUndefined();
	});

	test("an address that was never open says so, and offers the newest", () => {
		let view = inboxView({ cards, key: "doc-a/zzz", status: "ready" });
		expect(view.kind === "gone" && [view.elsewhere, view.next?.id]).toEqual([false, "a"]);
	});
});

describe("Show more", () => {
	test("shows the pages asked for, and always as far as the card on screen", () => {
		expect(shownRows(42, 1, -1)).toBe(25);
		expect(shownRows(42, 2, -1)).toBe(42);
		expect(shownRows(10, 1, -1)).toBe(10);
		expect(shownRows(42, 1, 30)).toBe(42);
		expect(shownRows(80, 1, 30)).toBe(50);
	});
});
