/**
 * Migration 058 only adds columns and a table, which takes the `channel_state` lock for a moment
 * however many documents there are. The open-card summaries of documents saved before it, or by a
 * release before it serving beside this one, are filled afterwards: by the writer lease's holder in
 * batches, and by any read that meets one first (`decisionInbox`). This is the summary they are
 * filled with, kept here as it was written so a later change to `sidecarOpenCards` changes no
 * migration; a test holds the two equal while they are meant to be.
 */

import * as Question from "@chopin/question";

type JsonObject = { [key: string]: unknown };

export type MigratedOpenCard = {
	id: string;
	generation: number;
	status: "open" | "reopened";
	title: string;
	prompt: string;
	questions: number;
	unanswered: number;
	askedAt?: number;
	origin: "planner" | "conversation" | "human";
	askedBy?: string;
	draft: boolean;
};

const ORIGINS = new Set(["planner", "conversation", "human"]);

function object(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as JsonObject
		: undefined;
}

function parsed(sidecar: unknown): unknown {
	if (typeof sidecar !== "string") return sidecar;
	try {
		return JSON.parse(sidecar);
	} catch {
		return undefined;
	}
}

function questionId(question: unknown): string {
	let id = object(question)?.id;
	return typeof id === "string" ? id : "";
}

function unanswered(record: JsonObject, questions: unknown[]): number {
	if (record.status === "reopened") return questions.length;
	if (record.status !== "open") return 0;
	let answers = object(record.answers);
	return questions.filter(question => !answers || !Object.hasOwn(answers, questionId(question)))
		.length;
}

function clean(value: string): string {
	return value.toWellFormed().replaceAll("\0", "\uFFFD");
}

function words(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? clean(value.trim()) : undefined;
}

function seconds(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function untouched(question: Question.Item, draft: Question.Draft | undefined): boolean {
	if (!draft) return true;
	if (question.response === "text" || !!question.verbatim && question.options.length === 0) {
		return draft.mode === "custom" && draft.custom.length === 0 && draft.choice === null
			&& !Object.values(draft.options).some(Boolean);
	}
	return draft.mode === "choices" && draft.choice === null && draft.custom.length === 0
		&& !Object.values(draft.options).some(Boolean)
		&& Object.keys(Question.marked(draft)).length === 0;
}

function drafted(entry: JsonObject | undefined): boolean {
	let revision = entry?.revision;
	if (
		!entry || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0
		|| !Array.isArray(entry.model)
	) return false;
	try {
		let definition = Question.identified(entry.definition as Question.Definition);
		let model = Question.restore(entry.model as number[], definition);
		Question.upgrade(model, definition);
		let drafts = Question.read(model, definition);
		return !definition.questions.every(question => untouched(question, drafts[question.id]));
	} catch {
		return false;
	}
}

/** The open cards of a stored sidecar (as JSON or its text), in record order. */
export function migratedOpenCards(sidecar: unknown): MigratedOpenCard[] {
	let state = object(parsed(sidecar));
	let records = state?.questions;
	if (!Array.isArray(records)) return [];
	let drafts = new Map<string, JsonObject>();
	if (Array.isArray(state?.openQuestions)) {
		for (let item of state.openQuestions) {
			let entry = object(item);
			if (typeof entry?.id === "string") drafts.set(entry.id, entry);
		}
	}
	let cards: MigratedOpenCard[] = [];
	for (let item of records) {
		let record = object(item);
		let questions = object(record?.definition)?.questions;
		if (!record || typeof record.id !== "string" || !record.id || !Array.isArray(questions)) {
			continue;
		}
		let waiting = unanswered(record, questions);
		if (waiting === 0) continue;
		let first = object(questions[0]);
		let prompt = words(first?.question) ?? "";
		let askedAt = seconds(record.askedAt);
		let askedBy = words(record.askedBy);
		cards.push({
			id: clean(record.id),
			generation: (Array.isArray(record.history) ? record.history.length : 0) + 1,
			status: record.status === "reopened" ? "reopened" : "open",
			title: words(first?.header) ?? prompt,
			prompt,
			questions: questions.length,
			unanswered: waiting,
			...(askedAt !== undefined ? { askedAt } : {}),
			origin: ORIGINS.has(record.origin as string)
				? record.origin as MigratedOpenCard["origin"]
				: "planner",
			...(askedBy ? { askedBy } : {}),
			draft: drafted(drafts.get(record.id)),
		});
	}
	return cards;
}
