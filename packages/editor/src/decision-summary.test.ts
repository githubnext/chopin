import { describe, expect, it } from "bun:test";

import {
	decisionSummary,
	everyCollapsed,
	isCollapsed,
	setAll,
	toggleCard,
} from "./decision-summary";
import { keepCollapsedView, readCollapsedView } from "./decisions-view";

const QUESTIONS = [
	{ id: "rows", prompt: "How much space should a list row take?", answer: "28px" },
	{ id: "sections", prompt: "And between sections?", answer: "24px" },
];

describe("a collapsed decision", () => {
	it("shows each question and, once answered, the answer chosen for it", () => {
		expect(decisionSummary(QUESTIONS, "decided")).toEqual({
			status: "answered",
			lines: [
				{ id: "rows", question: "How much space should a list row take?", answer: "28px" },
				{ id: "sections", question: "And between sections?", answer: "24px" },
			],
		});
		// An answer the document does not hold yet is not made up.
		expect(decisionSummary([{ id: "rows", prompt: "Rows?" }], "decided")).toEqual({
			status: "answered",
			lines: [{ id: "rows", question: "Rows?" }],
		});
	});

	it("shows no answer on a card that is not answered, whatever it held before", () => {
		let questions = [{ id: "rows", prompt: "Rows?" }, { id: "gap", prompt: "Gap?" }];
		for (
			let [status, shown] of [
				["open", "unanswered"],
				["reopened", "unanswered"],
				["discarded", "discarded"],
				["expired", "expired"],
			] as const
		) {
			expect(decisionSummary(QUESTIONS, status)).toEqual({
				status: shown,
				lines: [
					{ id: "rows", question: "How much space should a list row take?" },
					{ id: "sections", question: "And between sections?" },
				],
			});
			expect(decisionSummary(questions, status).lines.map(line => line.question))
				.toEqual(["Rows?", "Gap?"]);
		}
		expect(decisionSummary([], "decided")).toEqual({ status: "answered", lines: [] });
	});
});

describe("which cards are collapsed", () => {
	it("collapses every card or none, and each card the other way on its own", () => {
		let ids = ["a", "b"];
		let open = setAll(false);
		expect(ids.map(id => isCollapsed(open, id))).toEqual([false, false]);
		let one = toggleCard(open, "a");
		expect(ids.map(id => isCollapsed(one, id))).toEqual([true, false]);
		expect(everyCollapsed(one, ids)).toBe(false);
		let both = toggleCard(one, "b");
		expect(everyCollapsed(both, ids)).toBe(true);
		expect(isCollapsed(toggleCard(both, "a"), "a")).toBe(false);
		// Collapse all, then one opened again; Expand all forgets each card's own choice.
		let all = toggleCard(setAll(true), "b");
		expect(ids.map(id => isCollapsed(all, id))).toEqual([true, false]);
		expect(everyCollapsed(all, ids)).toBe(false);
		expect(ids.map(id => isCollapsed(setAll(false), id))).toEqual([false, false]);
		expect(everyCollapsed(setAll(true), [])).toBe(false);
	});

	it("keeps Collapse all for each person in this browser, off until chosen", () => {
		let stored = new Map<string, string>();
		let storage = {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem: (key: string, value: string) => {
				stored.set(key, value);
				return true;
			},
		};
		expect(readCollapsedView("ana", storage)).toBe(false);
		keepCollapsedView("ana", true, storage);
		expect(readCollapsedView("ana", storage)).toBe(true);
		expect(readCollapsedView("lee", storage)).toBe(false);
		keepCollapsedView("ana", false, storage);
		expect(readCollapsedView("ana", storage)).toBe(false);
	});
});
