/**
 * The open decision cards of one stored document, as the Decisions inbox lists them.
 *
 * Storage keeps this summary beside the unanswered count (`channel_state.open_cards`), written
 * from the same sidecar in the same statement, so the inbox reads every document's open cards
 * without loading a sidecar or its transcript. A card is listed while `recordUnanswered` is above
 * zero, the rule the unanswered count sums, so the inbox and the counts agree on what is open.
 */

import { decisionGeneration } from "./card-actions";
import { storedDraftInProgress } from "./read-decisions";
import { object, recordUnanswered } from "./unanswered";

import type { Definition } from "@chopin/question";
import type { DecisionEntry } from "./records";

export type OpenCard = {
	id: string;
	/** Rises each time the card is reopened (`decisionGeneration`). */
	generation: number;
	status: "open" | "reopened";
	/** The first question's header, else its prompt. */
	title: string;
	/** The first question's prompt. */
	prompt: string;
	questions: number;
	unanswered: number;
	/** Unix seconds. */
	askedAt?: number;
	origin: "planner" | "conversation" | "human";
	askedBy?: string;
	/** The shared draft's revision, which an answer must name. */
	revision: number;
	/** The shared draft holds an unsaved answer. */
	draft: boolean;
};

const ORIGINS = new Set(["planner", "conversation", "human"]);

/**
 * PostgreSQL's jsonb holds no NUL and no lone surrogate, which a stored question may; each reads
 * as a replacement character.
 */
function clean(value: string): string {
	return value.toWellFormed().replaceAll("\0", "\uFFFD");
}

function words(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? clean(value.trim()) : undefined;
}

function seconds(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function draftOf(
	entry: { [key: string]: unknown } | undefined,
): { revision: number; draft: boolean } {
	let revision = entry?.revision;
	if (!entry || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
		return { revision: 0, draft: false };
	}
	// A draft nobody has edited is still at revision 0, and needs no reading.
	if (revision === 0 || !Array.isArray(entry.model)) return { revision, draft: false };
	return {
		revision,
		draft: storedDraftInProgress({
			definition: entry.definition as Definition,
			model: entry.model as number[],
		}),
	};
}

/** The sidecar's open cards, in record order. */
export function sidecarOpenCards(sidecar: unknown): OpenCard[] {
	let state = object(sidecar);
	let records = state?.questions;
	if (!Array.isArray(records)) return [];
	let drafts = new Map<string, { [key: string]: unknown }>();
	if (Array.isArray(state?.openQuestions)) {
		for (let item of state.openQuestions) {
			let entry = object(item);
			if (typeof entry?.id === "string") drafts.set(entry.id, entry);
		}
	}
	let cards: OpenCard[] = [];
	for (let item of records) {
		let unanswered = recordUnanswered(item);
		let record = object(item);
		let questions = object(record?.definition)?.questions;
		if (
			unanswered === 0 || !record || typeof record.id !== "string" || !record.id
			|| !Array.isArray(questions)
		) continue;
		let first = object(questions[0]);
		let prompt = words(first?.question) ?? "";
		let askedAt = seconds(record.askedAt);
		let askedBy = words(record.askedBy);
		let history = Array.isArray(record.history) ? record.history as DecisionEntry[] : [];
		cards.push({
			id: clean(record.id),
			generation: decisionGeneration({ history }),
			status: record.status === "reopened" ? "reopened" : "open",
			title: words(first?.header) ?? prompt,
			prompt,
			questions: questions.length,
			unanswered,
			...(askedAt !== undefined ? { askedAt } : {}),
			origin: ORIGINS.has(record.origin as string)
				? record.origin as OpenCard["origin"]
				: "planner",
			...(askedBy ? { askedBy } : {}),
			...draftOf(drafts.get(record.id)),
		});
	}
	return cards;
}
