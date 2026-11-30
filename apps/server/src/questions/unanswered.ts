type JsonObject = { [key: string]: unknown };

export function object(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as JsonObject
		: undefined;
}

function questionId(question: unknown): string {
	let id = object(question)?.id;
	return typeof id === "string" ? id : "";
}

/**
 * Unanswered questions on one stored decision record: every question of a reopened card, the
 * unanswered ones of an open card, none of a settled one. A card waits on an answer while this is
 * above zero, which is what the Decisions inbox lists.
 */
export function recordUnanswered(entry: unknown): number {
	let record = object(entry);
	let questions = object(record?.definition)?.questions;
	if (!record || !Array.isArray(questions)) return 0;
	if (record.status === "reopened") return questions.length;
	if (record.status !== "open") return 0;
	let answers = object(record.answers);
	return questions.filter(question => !answers || !Object.hasOwn(answers, questionId(question)))
		.length;
}

/** Unanswered questions across stored decision records, matching the Decisions tab. */
export function unansweredDecisions(records: unknown): number {
	if (!Array.isArray(records)) return 0;
	let total = 0;
	for (let entry of records) total += recordUnanswered(entry);
	return total;
}

export function sidecarUnansweredDecisions(sidecar: unknown): number {
	return unansweredDecisions(object(sidecar)?.questions);
}
