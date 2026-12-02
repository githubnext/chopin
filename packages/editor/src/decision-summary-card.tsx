/**
 * A decision card collapsed in the Decisions view: each question and the answer chosen, drawn as
 * the document's decision hover card draws one, or what became of a card with no answer. The
 * whole card is the button that opens it again.
 */

import { CheckIcon, ChevronIcon, ClockIcon, CloseIcon, PendingIcon } from "@chopin/icons";
import { MarkdownLine, questionHeading } from "@chopin/question/react";

import { SidecarCard } from "./card";
import { decisionSummary } from "./decision-summary";

import type { CardStatus, Questionnaire } from "@chopin/dialect";
import type { SummaryStatus } from "./decision-summary";

const WORDS: Record<Exclude<SummaryStatus, "answered">, string> = {
	unanswered: "Unanswered",
	discarded: "Discarded",
	expired: "Expired",
};

function Mark({ status }: { status: SummaryStatus }) {
	if (status === "answered") return <CheckIcon aria-hidden="true" className="icon-first-line" />;
	if (status === "discarded") return <CloseIcon aria-hidden="true" className="icon-first-line" />;
	if (status === "expired") return <ClockIcon aria-hidden="true" className="icon-first-line" />;
	return (
		<span aria-hidden="true" className="decision-summary-pending icon-first-line">
			<PendingIcon />
		</span>
	);
}

export function DecisionSummaryCard(
	{ onExpand, status, value }: {
		onExpand: () => void;
		/** The card's status as the Decisions view reads it: its record's, else its projection's. */
		status: CardStatus;
		value: Questionnaire;
	},
) {
	let summary = decisionSummary(value.questions, status);
	return (
		<SidecarCard
			data-decision-summary=""
			data-plan-sidecar-questionnaire={value.id}
			label={value.questions.length === 1 ? "Decision" : "Question"}
			padded={false}
			settled={summary.status === "discarded" || summary.status === "expired"}
		>
			<button
				aria-expanded={false}
				className="decision-summary"
				data-decision-toggle=""
				onClick={onExpand}
				type="button"
			>
				<span className="decision-summary-lines">
					{summary.lines.map(line => (
						<span className="decision-summary-line" key={line.id}>
							<span className="decision-summary-question">
								<MarkdownLine links={false} text={questionHeading(line.question)} />
							</span>
							<span className="decision-summary-answer" data-status={summary.status}>
								<Mark status={summary.status} />
								<span>
									{summary.status === "answered"
										? line.answer ?? "Saved decision"
										: WORDS[summary.status]}
								</span>
							</span>
						</span>
					))}
				</span>
				<ChevronIcon aria-hidden="true" className="decision-summary-chevron" size={16} />
			</button>
		</SidecarCard>
	);
}

/** The control in an open card's head that collapses it again. */
export function CollapseDecision({ onCollapse }: { onCollapse: () => void }) {
	return (
		<button
			aria-expanded
			aria-label="Collapse decision"
			className="btn btn-icon btn-ghost"
			data-decision-toggle=""
			data-tooltip="Collapse decision"
			onClick={onCollapse}
			type="button"
		>
			<ChevronIcon aria-hidden="true" className="rotate-90" size={16} />
		</button>
	);
}
