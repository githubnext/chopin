/**
 * The settled decision cards of one stored document, as a search of the Decisions inbox finds
 * them: answered, discarded, cancelled and expired cards, the history the inbox's open list leaves
 * out. PostgreSQL keeps one row per card (`decision_history`), written with the sidecar it comes
 * from, so a search reads no sidecar.
 */

import { object } from "./unanswered";

export type SettledStatus = "answered" | "discarded" | "cancelled" | "expired";

export type SettledCard = {
	id: string;
	status: SettledStatus;
	/** The first question's header, else its prompt. */
	title: string;
	/** The first question's prompt. */
	prompt: string;
	questions: number;
	/** The first question's chosen answer, for an answered card. */
	answer?: string;
	/** Unix seconds. */
	askedAt?: number;
	origin: "planner" | "conversation" | "human";
	askedBy?: string;
};

const SETTLED = new Set<string>(["answered", "discarded", "cancelled", "expired"]);
const ORIGINS = new Set(["planner", "conversation", "human"]);

/** PostgreSQL's text and jsonb hold no NUL and no lone surrogate; each reads as a replacement. */
function clean(value: string): string {
	return value.toWellFormed().replaceAll("\0", "\uFFFD");
}

function words(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? clean(value.trim()) : undefined;
}

function seconds(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The sidecar's settled cards, in record order; a card id held twice is kept once, the first. */
export function sidecarSettledCards(sidecar: unknown): SettledCard[] {
	let records = object(sidecar)?.questions;
	if (!Array.isArray(records)) return [];
	let cards: SettledCard[] = [];
	let kept = new Set<string>();
	for (let item of records) {
		let record = object(item);
		let questions = object(record?.definition)?.questions;
		if (
			!record || typeof record.id !== "string" || !record.id || !Array.isArray(questions)
			|| !SETTLED.has(record.status as string)
		) continue;
		let id = clean(record.id);
		if (kept.has(id)) continue;
		kept.add(id);
		let first = object(questions[0]);
		let prompt = words(first?.question) ?? "";
		let firstId = typeof first?.id === "string" ? first.id : undefined;
		let answer = record.status === "answered" && firstId !== undefined
			? words(object(record.answers)?.[firstId])
			: undefined;
		let askedAt = seconds(record.askedAt);
		let askedBy = words(record.askedBy);
		cards.push({
			id,
			status: record.status as SettledStatus,
			title: words(first?.header) ?? prompt,
			prompt,
			questions: questions.length,
			...(answer !== undefined ? { answer } : {}),
			...(askedAt !== undefined ? { askedAt } : {}),
			origin: ORIGINS.has(record.origin as string)
				? record.origin as SettledCard["origin"]
				: "planner",
			...(askedBy ? { askedBy } : {}),
		});
	}
	return cards;
}
