import { useState } from "react";
import {
	DecisionCard,
	Decisions,
	DecisionSummaryCard,
	keepCollapsedView,
	QuestionnaireCard,
} from "@chopin/editor";
import { DECIDED, questionnaireFixtureStore } from "@chopin/editor/questionnaire-fixtures";

import { motionContract } from "../../motion-contract";
import { AuditPlate, StateLabel } from "../frame";

import type { Questionnaire } from "@chopin/dialect";
import type { DecisionsProps } from "@chopin/editor";
import type { ReactNode } from "react";

let DENSITY: Questionnaire = {
	id: "audit-density",
	questions: [{
		id: "q",
		header: "Navigation",
		prompt: "Which density should the navigation use?",
		multiple: false,
		options: [{ id: "compact", label: "Compact" }, { id: "comfortable", label: "Comfortable" }],
	}],
};

let ROLLOUT: Questionnaire = {
	id: "audit-rollout",
	questions: [{
		id: "q",
		header: "Rollout",
		prompt: "How should we introduce the new document workflow?",
		multiple: false,
		options: [{ id: "flag", label: "Behind a flag" }, { id: "all", label: "Everyone at once" }],
	}],
};

let DENSITY_DECIDED: Questionnaire = {
	...DENSITY,
	id: "audit-density-decided",
	by: "olivia",
	at: "2026-08-28T10:00:00.000Z",
	status: "decided",
	questions: DENSITY.questions.map(question => ({
		...question,
		answer: "Compact",
		choices: ["compact"],
	})),
};

let TONE: Questionnaire = {
	id: "audit-tone",
	status: "discarded",
	questions: [{
		id: "q",
		header: "Tone",
		prompt: "Should empty states use a sentence or a heading?",
		multiple: false,
		options: [{ id: "sentence", label: "A sentence" }, { id: "heading", label: "A heading" }],
	}],
};

let SPACING_DECIDED: Questionnaire = {
	id: "audit-spacing-decided",
	by: "olivia",
	at: "2026-08-29T10:00:00.000Z",
	status: "decided",
	questions: [{
		id: "rows",
		header: "Rows",
		prompt: "How much space should a list row take?",
		multiple: false,
		options: [{ id: "28", label: "28px" }, { id: "32", label: "32px" }],
		answer: "28px",
		choices: ["28"],
	}, {
		id: "sections",
		header: "Sections",
		prompt: "And between sections?",
		multiple: false,
		options: [{ id: "16", label: "16px" }, { id: "24", label: "24px" }],
		answer: "24px",
		choices: ["24"],
	}],
};

let SHORTCUTS_EXPIRED: Questionnaire = {
	id: "audit-shortcuts-expired",
	status: "expired",
	questions: [{
		id: "q",
		header: "Shortcuts",
		prompt: "Should a control's tooltip show its shortcut?",
		multiple: false,
		options: [{ id: "always", label: "Always" }, { id: "never", label: "Never" }],
	}],
};

let DECK = questionnaireFixtureStore([DENSITY, ROLLOUT]);
let COLLAPSED = questionnaireFixtureStore([
	{ ...ROLLOUT, id: "audit-rollout-collapsed" },
	{ ...DENSITY_DECIDED, id: "audit-density-collapsed" },
	{ ...DECIDED, id: "audit-auth-collapsed" },
	{ ...TONE, id: "audit-tone-collapsed" },
	SHORTCUTS_EXPIRED,
]);
/** Whose Decisions view the collapsed specimen is: a person who chose Collapse all. */
const COLLAPSED_VIEWER = "design-audit-collapsed";
let SINGLE = questionnaireFixtureStore([{ ...ROLLOUT, id: "audit-rollout-single" }, {
	...DECIDED,
	id: "audit-auth-single",
}]);
let RESOLVED = questionnaireFixtureStore([DENSITY_DECIDED, { ...DECIDED, id: "audit-auth" }]);
let EMPTY = questionnaireFixtureStore([]);

/** Two questions each, so neither has a "Decision" head and its collapse sits on its line. */
let TWO_QUESTIONS = [{
	id: "rows",
	header: "Rows",
	prompt: "How much space should a list row take?",
	multiple: false,
	options: [{ id: "28", label: "28px" }, { id: "32", label: "32px" }],
}, {
	id: "sections",
	header: "Sections",
	prompt: "And between sections?",
	multiple: false,
	options: [{ id: "16", label: "16px" }, { id: "24", label: "24px" }],
}];
let SETTLED_TWO = questionnaireFixtureStore([
	{ id: "audit-two-discarded", status: "discarded", questions: TWO_QUESTIONS },
	{ id: "audit-two-expired", status: "expired", questions: TWO_QUESTIONS },
	// Decided, before the document holds its answer.
	{ ...DENSITY, id: "audit-saved-pending", status: "decided" },
]);

let MOTION = motionContract("collapse");
let QUESTION_MOTION = { contract: motionContract("content-swap"), immediately: () => false };

function Pane(
	{ children, label, reveal, self = "maggieappleton", store }: {
		children?: ReactNode;
		label: string;
		reveal?: DecisionsProps["reveal"];
		self?: string;
		store: typeof DECK;
	},
) {
	return (
		<Sample label={label}>
			<div className="design-audit-decisions-pane">
				<Decisions
					motion={MOTION}
					questionMotion={QUESTION_MOTION}
					reveal={reveal}
					self={self}
					store={store}
				/>
			</div>
			{children}
		</Sample>
	);
}

/**
 * The pane as it opens for a person who chose Collapse all, which is kept in this browser, and a
 * decision a link asks for (as a past decision found by the inbox's search does) opening in it,
 * or, for one the document no longer holds (a cancelled one), saying so.
 */
function CollapsedPane() {
	useState(() => keepCollapsedView(COLLAPSED_VIEWER, true));
	let [reveal, setReveal] = useState<DecisionsProps["reveal"]>();
	let link = (widget: string) => () =>
		setReveal(current => ({ widget, token: (current?.token ?? 0) + 1 }));
	return (
		<Pane
			label="Collapsed: open, answered, discarded and expired"
			reveal={reveal}
			self={COLLAPSED_VIEWER}
			store={COLLAPSED}
		>
			<div className="flex flex-wrap gap-2">
				<button
					className="btn btn-sm btn-secondary"
					onClick={link("audit-auth-collapsed")}
					type="button"
				>
					Open a link to the auth decision
				</button>
				<button
					className="btn btn-sm btn-secondary"
					onClick={link("audit-cancelled")}
					type="button"
				>
					Open a link to a cancelled decision
				</button>
			</div>
		</Pane>
	);
}

/** No decisions, and a link to a cancelled one, which the pane says is gone above its empty state. */
function EmptyPane() {
	let [reveal, setReveal] = useState<DecisionsProps["reveal"]>();
	return (
		<Pane label="No decisions yet" reveal={reveal} store={EMPTY}>
			<button
				className="btn btn-sm btn-secondary justify-self-start"
				onClick={() =>
					setReveal(current => ({ widget: "audit-cancelled", token: (current?.token ?? 0) + 1 }))}
				type="button"
			>
				Open a link to a cancelled decision here
			</button>
		</Pane>
	);
}

function Sample({ children, label }: { children: ReactNode; label: string }) {
	return (
		<div className="design-audit-decisions-sample">
			<StateLabel>{label}</StateLabel>
			{children}
		</div>
	);
}

export function DecisionsPlate() {
	return (
		<AuditPlate
			description="The Decisions pane with an open deck, one open decision, resolved history, relation notes and no decisions; settled cards with two questions; then collapsed: every card at once (open, answered, discarded and expired, each opening and collapsing again on its own), each kind of card on its own, showing only its questions and the answer chosen, and a link opening a card or saying a cancelled one is gone."
			item="decisions"
			title="Decisions"
		>
			<div className="design-audit-decisions-grid">
				<Pane label="Two open decisions" store={DECK} />
				<Pane label="One open decision with history" store={SINGLE} />
				<Pane label="Resolved only" store={RESOLVED} />
				<EmptyPane />
				<CollapsedPane />
				<Sample label="Collapsed cards: answered, two questions, unanswered, discarded, expired">
					{/* Each collapsed card as Decisions draws it, opened again by a press. */}
					<div className="plan-decisions">
						<div className="design-audit-decisions-stack">
							<DecisionSummaryCard
								onExpand={() => {}}
								status="decided"
								value={{ ...DENSITY_DECIDED, id: "audit-summary-decided" }}
							/>
							<DecisionSummaryCard
								onExpand={() => {}}
								status="decided"
								value={{ ...SPACING_DECIDED, id: "audit-summary-two" }}
							/>
							<DecisionSummaryCard
								onExpand={() => {}}
								status="open"
								value={{ ...ROLLOUT, id: "audit-summary-open" }}
							/>
							<DecisionSummaryCard
								onExpand={() => {}}
								status="discarded"
								value={{ ...TONE, id: "audit-summary-discarded" }}
							/>
							<DecisionSummaryCard
								onExpand={() => {}}
								status="expired"
								value={{ ...DENSITY, id: "audit-summary-expired", status: "expired" }}
							/>
						</div>
					</div>
				</Sample>
				<Sample label="Resolved, related text removed and no related text">
					{/* Each card as Decisions lists it, with the relation its store would report. */}
					<div className="plan-decisions">
						<div className="design-audit-decisions-stack">
							<QuestionnaireCard
								presentation="list"
								relations={{ q: "orphaned" }}
								value={{ ...DECIDED, id: "audit-orphaned" }}
							/>
							<QuestionnaireCard
								presentation="list"
								relations={{ q: "empty" }}
								value={{ ...DENSITY_DECIDED, id: "audit-empty" }}
							/>
						</div>
					</div>
				</Sample>
				<Sample label="Accepted comment in the prose (legacy record)">
					<DecisionCard
						value={{
							at: "2026-08-28T10:00:00.000Z",
							by: "maggieappleton",
							id: "audit-decision",
							notes: [{
								by: "maggieappleton",
								text: "Use compact rows, with comfortable section spacing.",
							}],
							quote: "Navigation density",
						}}
					/>
				</Sample>
				<Pane
					label="Settled cards, each collapsing from its corner"
					self="design-audit-settled"
					store={SETTLED_TWO}
				/>
			</div>
		</AuditPlate>
	);
}
