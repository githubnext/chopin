import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DecisionRows, DecisionSearch, SidebarModeSwitch, switchCount } from "./decision-list";
import { cardKey, compareCards } from "./inbox-model";

import type { ComponentProps } from "react";
import type { DecisionInboxCard } from "@chopin/protocol/decision-inbox";

const NOW = new Date(2026, 10, 30, 15, 0, 0);

function card(id: string, overrides: Partial<DecisionInboxCard> = {}): DecisionInboxCard {
	return {
		id,
		generation: 1,
		channelId: "doc-a",
		channelRevision: 1,
		documentTitle: "Verify create order",
		path: "/documents/octo-org/pet-store/verify-create-order",
		repositoryId: "R_pet",
		repositoryOwner: "octo-org",
		repositoryName: "pet-store",
		projectPosition: 0,
		title: `Title ${id}`,
		prompt: `Prompt ${id}`,
		questions: 1,
		unanswered: 1,
		status: "open",
		origin: "planner",
		revision: 1,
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
	test("is two tabs, the chosen one selected and in the tab order", () => {
		let html = renderToStaticMarkup(
			createElement(SidebarModeSwitch, { count: 42, mode: "decisions", onMode: () => {} }),
		);
		expect(html).toContain('role="tablist"');
		expect(html.match(/role="tab"/g)).toHaveLength(2);
		expect(html).toMatch(
			/aria-selected="false"[^>]*data-sidebar-mode="projects"[^>]*tabindex="-1"/,
		);
		expect(html).toMatch(/aria-selected="true"[^>]*data-sidebar-mode="decisions"[^>]*tabindex="0"/);
		expect(html).toContain('aria-label="Decisions, 42 open decisions"');
		expect(text(html)).toBe("Projects Decisions 42");
	});

	test("counts open cards, and shows no count before the list is read or when none are open", () => {
		expect(switchCount({ cards: [card("a"), card("b")], status: "ready" })).toBe(2);
		expect(switchCount({ cards: [], status: "loading" })).toBeUndefined();
		for (let count of [undefined, 0]) {
			let html = renderToStaticMarkup(
				createElement(SidebarModeSwitch, { count, mode: "projects", onMode: () => {} }),
			);
			expect(text(html)).toBe("Projects Decisions");
		}
	});

	test("one decision is said in the singular", () => {
		let html = renderToStaticMarkup(
			createElement(SidebarModeSwitch, { count: 1, mode: "projects", onMode: () => {} }),
		);
		expect(html).toContain('aria-label="Decisions, 1 open decision"');
	});
});

describe("search decisions", () => {
	test("is the sidebar action until used, then a field holding the query", () => {
		let closed = renderToStaticMarkup(
			createElement(DecisionSearch, {
				hint: "⌘K",
				onOpen: () => {},
				onQuery: () => {},
				open: false,
				query: "",
			}),
		);
		expect(text(closed)).toBe("Search decisions ⌘K");
		expect(closed).not.toContain("<input");
		let open = renderToStaticMarkup(
			createElement(DecisionSearch, {
				onOpen: () => {},
				onQuery: () => {},
				open: true,
				query: "cart",
			}),
		);
		expect(open).toMatch(
			/<input[^>]*placeholder="Search decisions"[^>]*type="search"[^>]*value="cart"/,
		);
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
			/decision-row-title">Title today<\/span><span class="decision-row-age">4m<\/span><span class="decision-row-place"><span class="decision-row-project">pet-store<\/span><span class="decision-row-document">Verify create order/,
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
			'aria-label="Title today. pet-store, Verify create order. 2 questions. not opened yet"',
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
