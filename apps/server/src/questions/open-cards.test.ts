import { describe, expect, it } from "bun:test";
import * as Question from "@chopin/question";

import { sidecarOpenCards } from "./open-cards";
import { sidecarUnansweredDecisions } from "./unanswered";
import { UNANSWERED_SIDECARS } from "./unanswered.test-fixtures";

const DEFINITION = Question.identified({
	questions: [{
		id: "q",
		header: "Storage",
		question: "Where should room state live?",
		multiple: false,
		options: [{ id: "disk", label: "On disk", description: "" }],
	}],
});

/** The draft with its option chosen, as an edit in the document leaves it. */
function chosen(): number[] {
	let model = Question.create(DEFINITION).fork() as unknown as Question.Model;
	model.api.val(["q", "mode"]).set("choices");
	model.api.val(["q", "choice"]).set("disk");
	return [...model.toBinary()];
}

function card(id: string, extra: Record<string, unknown> = {}) {
	return { id, status: "open", origin: "planner", history: [], definition: DEFINITION, ...extra };
}

describe("open decision cards", () => {
	it("lists the cards the unanswered count counts, one row per card", () => {
		for (let { name, sidecar, expected } of UNANSWERED_SIDECARS) {
			let cards = sidecarOpenCards(sidecar);
			expect({ name, unanswered: cards.reduce((sum, item) => sum + item.unanswered, 0) })
				.toEqual({ name, unanswered: expected });
			expect({ name, total: sidecarUnansweredDecisions(sidecar) }).toEqual({
				name,
				total: expected,
			});
		}
	});

	it("summarizes what the inbox shows of each card", () => {
		let cards = sidecarOpenCards({
			questions: [
				card("asked", { askedAt: 1_700_000_000, origin: "human", askedBy: "ana" }),
				card("reopened", {
					status: "reopened",
					origin: "conversation",
					history: [{ choices: ["disk"], owner: "lee", at: 1 }],
				}),
				card("no-header", {
					definition: { questions: [{ ...DEFINITION.questions[0], header: "  " }] },
				}),
				card("answered", { status: "answered", answers: { q: "On disk" } }),
			],
			openQuestions: [
				{ id: "asked", definition: DEFINITION, model: chosen(), revision: 3 },
				{
					id: "reopened",
					definition: DEFINITION,
					model: [...Question.create(DEFINITION).toBinary()],
					revision: 7,
				},
			],
		});
		expect(cards).toEqual([
			{
				id: "asked",
				generation: 1,
				status: "open",
				title: "Storage",
				prompt: "Where should room state live?",
				questions: 1,
				unanswered: 1,
				askedAt: 1_700_000_000,
				origin: "human",
				askedBy: "ana",
				revision: 3,
				draft: true,
			},
			{
				id: "reopened",
				generation: 2,
				status: "reopened",
				title: "Storage",
				prompt: "Where should room state live?",
				questions: 1,
				unanswered: 1,
				origin: "conversation",
				revision: 7,
				draft: false,
			},
			{
				id: "no-header",
				generation: 1,
				status: "open",
				title: "Where should room state live?",
				prompt: "Where should room state live?",
				questions: 1,
				unanswered: 1,
				origin: "planner",
				revision: 0,
				draft: false,
			},
		]);
	});

	it("keeps text PostgreSQL's jsonb can store", () => {
		let [found] = sidecarOpenCards({
			questions: [card("nul", {
				definition: {
					questions: [{ ...DEFINITION.questions[0], header: "a\u0000b", question: "c\ud800d" }],
				},
			})],
		});
		expect({ title: found?.title, prompt: found?.prompt }).toEqual({
			title: "a\uFFFDb",
			prompt: "c\uFFFDd",
		});
	});
});
