import type { ConversationPlan, Plan as Wired, Question } from "@chopin/protocol";
import type { Definition } from "@chopin/question";

export type OptionOrigin = {
	origin: "chat" | "planner" | "human";
	rationale?: string;
	by?: string;
	source?: ConversationPlan.SourceRef;
};

export type DecisionEntry = {
	choices: string[];
	/** The matrix the saved answer carried, when the decision had criteria. */
	marks?: Question.Marks;
	/** Written answers, including legacy custom answers, keyed by question. */
	answers?: { [questionId: string]: string };
	owner: string;
	at: number;
	/** The settled decision's why, kept when it is reopened. */
	why?: string;
};

export type Record = {
	id: string;
	definition: Definition;
	/** "answered" is the stored status of a decided card. */
	status: "open" | "answered" | "reopened" | "discarded" | "cancelled" | "expired";
	answers?: { [question: string]: string };
	resolver?: string;
	at?: number;
	anchors?: Wired.WidgetAnchors;
	origin: "planner" | "conversation" | "human";
	threadId?: string;
	/** When the card was asked, in Unix seconds. Cards asked before it was kept have none. */
	askedAt?: number;
	/** The person who asked, for a card a person asked; `owner` changes once it is answered. */
	askedBy?: string;
	owner?: string;
	decidedAt?: number;
	choices?: string[];
	/** The settled answer's marks, a snapshot: the read-only table and write-up read this. */
	marks?: Question.Marks;
	history: DecisionEntry[];
	prose?: Wired.Anchor[];
	/** Anchored Planner captures continue only after an explicitly saved answer. */
	followUp?: { scope: string; target: Wired.Anchor[]; appliedGeneration?: number };
	optionOrigins: { [optionId: string]: OptionOrigin };
	editors: string[];
	/** Durable request keys for shared option appends, bounded by the option limit. */
	appended?: { [key: string]: string };
	findings?: Question.Finding[];
	/** The decision's own child document. */
	childId?: string;
	/** One plain sentence on why the decision went this way; only a settled decision has one. */
	why?: string;
	/**
	 * Who wrote `why`, or, with no `why`, who cleared it. Absent when Chopin drafted it, so a
	 * person's words, or their clearing, are never replaced by a later draft.
	 */
	whyBy?: string;
	/**
	 * Highest draft revision reached when this card was last closed or settled, kept so reopening
	 * continues monotonically even after a restart or tombstone expiry.
	 */
	lastRevision?: number;
};
