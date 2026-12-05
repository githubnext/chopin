import { describe, expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
	DecisionFilter,
	DecisionRows,
	SidebarModePanel,
	SidebarModeSwitch,
	switchCount,
} from "./decision-list";
import { cardKey, compareCards } from "./inbox-model";

import type { ComponentProps } from "react";
import type { DecisionHistoryCard, DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { DecisionHistory } from "./use-decision-history";

const NOW = new Date(2026, 10, 30, 15, 0, 0);

function card(id: string, overrides: Partial<DecisionInboxCard> = {}): DecisionInboxCard {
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
		seen: true,
		...overrides,
	};
}

function ago(minutes: number): string {
	return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

function rows(
	props: Partial<ComponentProps<typeof DecisionRows>> & { cards: DecisionInboxCard[] },
) {
	return renderToStaticMarkup(
		createElement(DecisionRows, {
			now: NOW,
			onPages: () => {},
			onRetry: () => {},
			pages: 1,
			query: "",
			status: "ready",
			total: props.cards.length,
			unseen: value => !value.seen,
			...props,
		}),
	);
}

function text(html: string): string {
	return html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replaceAll("&quot;", '"')
		.replace(/\s+/g, " ").trim();
}

describe("the switch", () => {
	test("is two tabs over the panel they show, the selected one alone in the tab order", () => {
		let html = renderToStaticMarkup(
			createElement(Fragment, null, [
				createElement(SidebarModeSwitch, {
					count: 42,
					key: "switch",
					mode: "decisions",
					onMode: () => {},
					panel: "sidebar-panel",
				}),
				createElement(SidebarModePanel, {
					children: "The list",
					id: "sidebar-panel",
					key: "panel",
					mode: "decisions",
				}),
			]),
		);
		expect(html).toMatch(/aria-label="Show in sidebar"[^>]*role="tablist"/);
		expect(html.match(/role="tab"/g)).toHaveLength(2);
		expect(html).toMatch(
			/aria-controls="sidebar-panel"[^>]*aria-selected="false"[^>]*data-sidebar-mode="projects"[^>]*id="sidebar-panel-projects"[^>]*role="tab"[^>]*tabindex="-1"/,
		);
		expect(html).toMatch(
			/aria-controls="sidebar-panel"[^>]*aria-selected="true"[^>]*data-sidebar-mode="decisions"[^>]*id="sidebar-panel-decisions"[^>]*role="tab"[^>]*tabindex="0"/,
		);
		// The panel is named by the selected tab.
		expect(html).toContain(
			'<div aria-labelledby="sidebar-panel-decisions" id="sidebar-panel" role="tabpanel">The list</div>',
		);
		expect(html).toContain('aria-label="Decisions, 42 open decisions"');
		expect(text(html)).toBe("Projects Decisions 42 The list");
	});

	test("counts open cards, and shows no count before the list is read or when none are open", () => {
		expect(switchCount({ cards: [card("a"), card("b")], status: "ready" })).toBe(2);
		expect(switchCount({ cards: [], status: "loading" })).toBeUndefined();
		for (let count of [undefined, 0]) {
			let html = renderToStaticMarkup(
				createElement(SidebarModeSwitch, { count, mode: "projects", onMode: () => {}, panel: "p" }),
			);
			expect(text(html)).toBe("Projects Decisions");
		}
	});

	test("one decision is said in the singular", () => {
		let html = renderToStaticMarkup(
			createElement(SidebarModeSwitch, {
				count: 1,
				mode: "projects",
				onMode: () => {},
				panel: "p",
			}),
		);
		expect(html).toContain('aria-label="Decisions, 1 open decision"');
	});
});

describe("search decisions", () => {
	test("is a field of its own that holds the query, apart from document search", () => {
		let html = renderToStaticMarkup(
			createElement(DecisionFilter, { onQuery: () => {}, query: "cart" }),
		);
		expect(html).toMatch(
			/<input[^>]*aria-label="Search decisions"[^>]*placeholder="Search decisions"[^>]*type="search"[^>]*value="cart"/,
		);
		// ⌘K stays the documents' search: the field claims no chord.
		expect(html).not.toMatch(/⌘|Ctrl|<kbd/);
	});
});

describe("the list", () => {
	let cards = [
		card("today", { askedAt: ago(4), seen: false, questions: 2 }),
		card("hour", { askedAt: ago(60), channelId: "doc-b", documentTitle: "Machine resources" }),
		card("yesterday", { askedAt: ago(60 * 22) }),
		card("old", { askedAt: ago(60 * 24 * 4) }),
		card("undated"),
	].sort(compareCards);

	test("runs newest first under Today, Yesterday and Earlier, each once", () => {
		let shown = text(rows({ cards }));
		expect(shown.startsWith("5 open in 1 project Today")).toBe(true);
		let order = ["Today", "Title today", "Title hour", "Yesterday", "Title yesterday", "Earlier"]
			.map(word => shown.indexOf(word));
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(shown.match(/Today/g)).toHaveLength(1);
		expect(shown).toContain("Title old 4d");
	});

	test("a row is two lines: what and how long ago, then project and document", () => {
		let html = rows({ cards: [cards[0]!] });
		expect(html).toMatch(
			/decision-row-title">Title today<\/span><span class="decision-row-age">4m<\/span><span class="decision-row-place"><span class="decision-row-project">corner-shop<\/span><span class="decision-row-document">Verify create order/,
		);
		expect(html).toContain('href="/decisions/doc-a/today"');
		// Separated by layout, never a glyph; built from code points, as scripts/no-middot.test.ts is.
		let separators = [0xb7, 0x2022, 0x2f, 0x7c].map(point => String.fromCodePoint(point));
		expect(separators.some(glyph => text(html).includes(glyph))).toBe(false);
	});

	test("marks unseen cards, the current card, and counts several questions quietly", () => {
		let html = rows({ cards, currentKey: cardKey(cards[1]!) });
		expect(html.match(/data-unseen="true"/g)).toHaveLength(1);
		expect(html.match(/aria-current="page"/g)).toHaveLength(1);
		expect(html).toMatch(/aria-current="page"[^>]*aria-label="Title hour\./);
		expect(html.match(/decision-row-count/g)).toHaveLength(1);
		expect(html).toContain(
			'aria-label="Title today. corner-shop, Verify create order. 2 questions. not opened yet"',
		);
	});

	test("shows a page at a time, and as far as the current card", () => {
		let many = Array.from(
			{ length: 30 },
			(_, index) => card(`card-${String(index).padStart(2, "0")}`, { askedAt: ago(index) }),
		).sort(compareCards);
		let html = rows({ cards: many });
		expect(html.match(/data-decision-row=/g)).toHaveLength(25);
		expect(text(html)).toContain("Show 5 more");
		let current = rows({ cards: many, currentKey: cardKey(many[27]!) });
		expect(current.match(/data-decision-row=/g)).toHaveLength(30);
		expect(text(current)).not.toContain("Show");
	});

	test("says when it is loading, failed, empty or matches nothing", () => {
		expect(text(rows({ cards: [], status: "loading" }))).toContain("Loading decisions…");
		let failed = rows({ cards: [], status: "error" });
		expect(text(failed)).toContain("Couldn't load decisions. Try again");
		let empty = text(rows({ cards: [] }));
		expect(empty).toContain("No open decisions");
		expect(empty).not.toContain("open in");
		let none = text(rows({ cards: [], query: "refund", total: 5 }));
		expect(none).toContain("0 of 5 match");
		expect(none).toContain("No decisions match “refund”");
	});

	test("a search says how many of the open cards match", () => {
		expect(text(rows({ cards: cards.slice(0, 2), query: "title", total: 5 })))
			.toContain("2 of 5 match");
	});
});

function past(id: string, overrides: Partial<DecisionHistoryCard> = {}): DecisionHistoryCard {
	return {
		id,
		channelId: "doc-r",
		documentTitle: "Release plan",
		path: "/documents/octo-org/score/release-plan",
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: `Past ${id}`,
		prompt: `Prompt ${id}`,
		questions: 1,
		status: "answered",
		answer: "Weekly",
		origin: "planner",
		...overrides,
	};
}

function found(
	cards: DecisionHistoryCard[],
	overrides: Partial<DecisionHistory> = {},
): DecisionHistory {
	return {
		status: "ready",
		cards,
		more: false,
		moreStatus: "idle",
		onMore: () => {},
		onRetry: () => {},
		...overrides,
	};
}

describe("past decisions in a search", () => {
	let settled = [
		past("cadence", { askedAt: ago(60 * 24 * 3), questions: 2 }),
		past("names", { status: "discarded", answer: undefined, title: "Weekly names" }),
		past("tokens", { status: "expired", answer: undefined, title: "Weekly tokens" }),
	];

	test("are listed under the open matches, each with its answer or how it closed", () => {
		let html = rows({
			cards: [card("open", { title: "Weekly sync" })],
			history: found(settled),
			query: "weekly",
			total: 3,
		});
		let shown = text(html);
		expect(shown).toContain("1 of 3 match");
		expect(shown.indexOf("Title open")).toBe(-1);
		expect(shown.indexOf("Weekly sync")).toBeLessThan(shown.indexOf("Past decisions"));
		expect(shown).toContain("Past decisions Past cadence 3d Weekly score Release plan 2");
		expect(shown).toContain("Weekly names Discarded score Release plan");
		expect(shown).toContain("Weekly tokens Expired score Release plan");
		// Each opens in the inbox to read, and says what it is to a screen reader.
		expect(html).toContain('href="/decisions/past/doc-r/cadence"');
		expect(html).toContain(
			'aria-label="Past cadence. Answered: Weekly. score, Release plan. 2 questions"',
		);
		expect(html).toContain('aria-label="Weekly names. Discarded. score, Release plan"');
		expect(html.match(/data-decision-past=/g)).toHaveLength(3);
		// The answer carries the hover card's check; a decision closed without one carries none.
		expect(html.match(/decision-row-outcome"><[a-z]+ [^>]*data-nucleo-icon/g)).toHaveLength(1);
	});

	test("are narrowed as the query is typed, before the search answers", () => {
		let shown = text(rows({ cards: [], history: found(settled), query: "names", total: 3 }));
		expect(shown).toContain("Weekly names");
		expect(shown).not.toContain("Past cadence");
	});

	test("say they are being searched, failed, or found nothing, and show more on request", () => {
		let searching = text(
			rows({ cards: [], history: found([], { status: "loading" }), query: "x", total: 3 }),
		);
		expect(searching).toContain("Searching past decisions…");
		expect(searching).not.toContain("No decisions match");
		let failed = text(
			rows({ cards: [], history: found([], { status: "error" }), query: "x", total: 3 }),
		);
		expect(failed).toContain("Couldn't search past decisions. Try again");
		let none = text(rows({ cards: [], history: found([]), query: "x", total: 3 }));
		expect(none).toContain("No decisions match “x”");
		expect(none).not.toContain("Past decisions");
		let more = text(rows({ cards: [], history: found(settled, { more: true }), query: "w" }));
		expect(more).toContain("Show more past decisions");
		let over = rows({
			cards: [],
			history: found([], { status: "over-limit" }),
			query: "x",
			total: 3,
		});
		expect(text(over)).toContain(
			"Past decisions are searched with up to 10 words and 200 characters.",
		);
		expect(over).toMatch(/role="status">Past decisions are searched/);
		expect(text(over)).not.toContain("No decisions match");
	});

	test("are searched even with no open decisions", () => {
		let shown = text(rows({ cards: [], history: found(settled), query: "weekly" }));
		expect(shown).not.toContain("No open decisions");
		expect(shown).not.toContain("match");
		expect(shown).toContain("Past decisions");
	});
});

describe("past decisions with nothing typed", () => {
	let settled = [
		past("cadence", { askedAt: ago(60 * 24 * 3) }),
		past("names", { status: "cancelled", answer: undefined, title: "Weekly names" }),
	];

	test("are listed under the open ones, the one on screen current, each opening to read", () => {
		let html = rows({
			cards: [card("open", { askedAt: ago(5) })],
			currentPastKey: "doc-r/names",
			history: found(settled),
		});
		let shown = text(html);
		expect(shown).toContain("1 open in 1 project");
		expect(shown.indexOf("Title open")).toBeLessThan(shown.indexOf("Past decisions"));
		expect(shown).toContain("Past decisions Past cadence 3d Weekly score Release plan");
		expect(shown).toContain("Weekly names Cancelled score Release plan");
		expect(html).toContain('href="/decisions/past/doc-r/cadence"');
		expect(html).toMatch(/aria-current="page"[^>]*data-decision-past="doc-r\/names"/);
		expect(html.match(/aria-current=/g)).toHaveLength(1);
	});

	test("follow an empty open list, and say when they are loading or could not be read", () => {
		let empty = text(rows({ cards: [], history: found(settled) }));
		expect(empty).toContain("No open decisions");
		expect(empty.indexOf("No open decisions")).toBeLessThan(empty.indexOf("Past decisions"));
		let loading = text(rows({ cards: [], history: found([], { status: "loading" }) }));
		expect(loading).toContain("Loading past decisions…");
		let failed = text(rows({ cards: [], history: found([], { status: "error" }) }));
		expect(failed).toContain("Couldn't load past decisions. Try again");
		// None at all: no section.
		expect(text(rows({ cards: [], history: found([]) }))).not.toContain("Past decisions");
	});
});
