import { describe, expect, it } from "bun:test";

import { sidecarSettledCards } from "./settled-cards";

function record(id: string, status: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		status,
		origin: "planner",
		history: [],
		definition: {
			questions: [
				{ id: `${id}-q`, header: `${id} header`, question: ` What about ${id}? `, options: [] },
				{ id: `${id}-r`, header: "", question: "And then?", options: [] },
			],
		},
		...extra,
	};
}

describe("settled decision cards", () => {
	it("keeps answered, discarded, cancelled and expired cards, with the first answer", () => {
		let cards = sidecarSettledCards({
			questions: [
				record("open", "open"),
				record("reopened", "reopened"),
				record("answered", "answered", {
					askedAt: 10,
					askedBy: "ana",
					origin: "human",
					answers: { "answered-q": "Weekly", "answered-r": "Later" },
				}),
				record("discarded", "discarded", { answers: { "discarded-q": "Stale" } }),
				record("cancelled", "cancelled", { origin: "unknown", askedAt: -1 }),
				record("expired", "expired"),
				record("answered", "discarded"),
				{ id: "", status: "answered", definition: { questions: [] } },
				{ id: "no-definition", status: "answered" },
			],
		});
		expect(cards).toEqual([
			{
				id: "answered",
				status: "answered",
				title: "answered header",
				prompt: "What about answered?",
				questions: 2,
				answer: "Weekly",
				askedAt: 10,
				origin: "human",
				askedBy: "ana",
			},
			// What a card held before it was discarded is not its answer.
			{
				id: "discarded",
				status: "discarded",
				title: "discarded header",
				prompt: "What about discarded?",
				questions: 2,
				origin: "planner",
			},
			{
				id: "cancelled",
				status: "cancelled",
				title: "cancelled header",
				prompt: "What about cancelled?",
				questions: 2,
				origin: "planner",
			},
			{
				id: "expired",
				status: "expired",
				title: "expired header",
				prompt: "What about expired?",
				questions: 2,
				origin: "planner",
			},
		]);
		expect(sidecarSettledCards(undefined)).toEqual([]);
		expect(sidecarSettledCards({ questions: "none" })).toEqual([]);
	});

	it("reads text PostgreSQL cannot hold as replacement characters", () => {
		let [card] = sidecarSettledCards({
			questions: [record("a\0b", "answered", { answers: { "a\0b-q": "\ud800 lone" } })],
		});
		expect(card).toMatchObject({ id: "a\uFFFDb", answer: "\uFFFD lone" });
	});
});
