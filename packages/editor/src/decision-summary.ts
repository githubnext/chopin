/**
 * A decision card collapsed in the Decisions view: each question, and the answer chosen for it
 * once the card is answered, as the document's decision hover card shows one answered question.
 * Which cards are collapsed is the reader's own view, never written to the document.
 */

export type SummaryStatus = "answered" | "unanswered" | "discarded" | "expired";

/** One question of a collapsed card; `answer` only on an answered card's. */
export type SummaryLine = { id: string; question: string; answer?: string };

export type DecisionSummary = { status: SummaryStatus; lines: SummaryLine[] };

/**
 * What a collapsed card shows: every question's prompt in order and, only on an answered
 * (`decided`) card, each one's answer as the document holds it. An open or reopened card is
 * unanswered whatever an earlier answer was; a discarded or expired one has no answer.
 */
export function decisionSummary(
	questions: ReadonlyArray<{ id: string; prompt: string; answer?: string }>,
	status: "open" | "decided" | "reopened" | "discarded" | "expired",
): DecisionSummary {
	let shown: SummaryStatus = status === "decided"
		? "answered"
		: status === "discarded"
		? "discarded"
		: status === "expired"
		? "expired"
		: "unanswered";
	let lines: SummaryLine[] = [];
	for (let question of questions) {
		if (shown === "answered" && question.answer !== undefined) {
			lines.push({ id: question.id, question: question.prompt, answer: question.answer });
		} else {
			lines.push({ id: question.id, question: question.prompt });
		}
	}
	return { status: shown, lines };
}

/**
 * Which cards are collapsed: every card when `all`, else none, except the cards in `flipped`,
 * each shown the other way.
 */
export type Collapsed = { all: boolean; flipped: ReadonlySet<string> };

export function isCollapsed(state: Collapsed, id: string): boolean {
	return state.all !== state.flipped.has(id);
}

/** One card shown the other way; the rest as they were. */
export function toggleCard(state: Collapsed, id: string): Collapsed {
	let flipped = new Set(state.flipped);
	if (!flipped.delete(id)) flipped.add(id);
	return { all: state.all, flipped };
}

/** Every card collapsed, or every card open, whatever each was. */
export function setAll(all: boolean): Collapsed {
	return { all, flipped: new Set() };
}

/** Every one of these cards is collapsed: what Collapse all would leave. */
export function everyCollapsed(state: Collapsed, ids: readonly string[]): boolean {
	return ids.length > 0 && ids.every(id => isCollapsed(state, id));
}
