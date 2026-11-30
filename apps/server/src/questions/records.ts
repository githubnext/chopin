/** Durable decision-card fields and legacy questionnaire defaults. */

import { limits as dialectLimits } from "@chopin/dialect";
import { invalid, object, STATUSES, text, unix } from "./record-fields";
import {
	answers,
	choices,
	editors,
	findings,
	followUp,
	history,
	marks,
	optionOrigins,
	options,
	prose,
	why,
} from "./record-validation";
import type { Record } from "./record-types";

export { matchesQuestionSource, questionMentionsOption } from "./record-provenance";
export type { DecisionEntry, OptionOrigin, Record } from "./record-types";

export function isOpenStatus(status: Record["status"]): boolean {
	return status === "open" || status === "reopened";
}

/**
 * Whether a card still holds the question it was made for: it waits on a person or carries their
 * answer. A discarded, cancelled or expired card no longer does, so repeating its key opens
 * nothing a person will see.
 */
export function holdsQuestion(status: Record["status"]): boolean {
	return isOpenStatus(status) || status === "answered";
}

/** Fill only fields that did not exist on stored Planner questionnaires. */
export function normalizeRecord(raw: unknown): Record {
	let value = object(raw);
	text(value.id);
	if (!STATUSES.has(value.status as string)) invalid();
	let pending = value.origin === "conversation" && typeof value.threadId === "string"
		&& !!value.threadId.trim()
		&& (value.status === "open" || value.status === "reopened" || value.status === "discarded");
	let known = options(value.definition, pending);
	if (Object.hasOwn(value, "resolver")) text(value.resolver);
	if (Object.hasOwn(value, "at")) unix(value.at);
	if (
		Object.hasOwn(value, "origin") && value.origin !== "planner"
		&& value.origin !== "conversation" && value.origin !== "human"
	) invalid();
	if (Object.hasOwn(value, "threadId")) text(value.threadId, dialectLimits.MAX_ID);
	if (Object.hasOwn(value, "askedAt")) unix(value.askedAt);
	if (Object.hasOwn(value, "askedBy")) text(value.askedBy);
	if (Object.hasOwn(value, "owner")) text(value.owner);
	if (Object.hasOwn(value, "decidedAt")) unix(value.decidedAt);
	if (Object.hasOwn(value, "choices")) choices(value.choices, known);
	if (Object.hasOwn(value, "answers")) answers(value.answers, known);
	if (Object.hasOwn(value, "marks")) marks(value.marks, known);
	if (value.status === "answered") {
		for (let [id, question] of known.questions) {
			if (question.response === "text" && !Object.hasOwn(object(value.answers), id)) invalid();
		}
	}
	if (Object.hasOwn(value, "history")) history(value.history, known);
	if (Object.hasOwn(value, "prose")) prose(value.prose);
	if (Object.hasOwn(value, "followUp")) followUp(value.followUp);
	if (Object.hasOwn(value, "optionOrigins")) {
		optionOrigins(
			value.optionOrigins,
			new Set(known.options.keys()),
			value.origin === "conversation" && typeof value.threadId === "string",
		);
	}
	if (Object.hasOwn(value, "editors")) editors(value.editors);
	if (Object.hasOwn(value, "findings")) findings(value.findings);
	if (Object.hasOwn(value, "childId")) text(value.childId, 128);
	if (Object.hasOwn(value, "why")) why(value.why);
	if (Object.hasOwn(value, "whyBy")) text(value.whyBy);
	if (
		Object.hasOwn(value, "lastRevision")
		&& (!Number.isSafeInteger(value.lastRevision) || (value.lastRevision as number) < 0)
	) invalid();
	if (Object.hasOwn(value, "appended")) {
		let appended = object(value.appended);
		let seen = new Set<string>();
		if (Object.keys(appended).length > known.options.size + known.criteria.size) invalid();
		for (let [key, id] of Object.entries(appended)) {
			if (
				!/^[A-Za-z0-9_-]{8,64}$/.test(key) || typeof id !== "string"
				|| !(known.options.has(id) || known.criteria.has(id)) || seen.has(id)
			) invalid();
			seen.add(id);
		}
	}
	let record = value as Record;
	return {
		...record,
		origin: Object.hasOwn(value, "origin") ? record.origin : "planner",
		history: Object.hasOwn(value, "history") ? record.history : [],
		optionOrigins: Object.hasOwn(value, "optionOrigins") ? record.optionOrigins : {},
		editors: Object.hasOwn(value, "editors") ? record.editors : [],
		...(!Object.hasOwn(value, "owner") && record.resolver !== undefined
			? { owner: record.resolver }
			: {}),
		...(record.status === "answered" && !Object.hasOwn(value, "decidedAt")
				&& record.at !== undefined
			? { decidedAt: record.at }
			: {}),
	};
}
