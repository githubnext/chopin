/**
 * One open card as the Decisions inbox renders it: its projection in the document, its definition,
 * its shared draft and its meta, read from a live room under its exclusive queue or from storage.
 * Reading joins nothing and changes nothing.
 */

import * as Question from "@chopin/question";

import * as room from "../plan/room";
import * as Store from "./store";
import { meta } from "./card-notifications";
import { isCardDraftUntouched } from "./read-decisions";
import { recordUnanswered } from "./unanswered";

import type { DecisionCardValue } from "@chopin/protocol/decision-inbox";
import type { Question as Wire } from "@chopin/protocol";
import type { Plan } from "../plan/service";
import type { MetaSource } from "./card-notifications";
import type { Record } from "./records";

export type InboxCardSource = MetaSource & Pick<Plan, "records" | "document">;

export type InboxCardState = {
	value: DecisionCardValue;
	definition: Question.Definition;
	model: number[];
	revision: number;
	draft: boolean;
	meta: Wire.CardMeta;
};

/** The card as the document asked it, for a record whose projection is missing. */
function asked(record: Record): DecisionCardValue {
	return {
		id: record.id,
		...(record.threadId ? { thread: record.threadId } : {}),
		status: record.status === "reopened" ? "reopened" : "open",
		questions: record.definition.questions.map(question => ({
			id: question.id,
			header: question.header,
			prompt: question.question,
			...(question.description === undefined ? {} : { description: question.description }),
			...(question.response ? { response: question.response } : {}),
			multiple: question.multiple,
			options: question.options.map(option => ({
				id: option.id,
				label: option.label,
				...(option.description ? { description: option.description } : {}),
				...(option.preview ? { preview: option.preview } : {}),
			})),
			...(question.criteria
				? { criteria: question.criteria.map(({ id, label }) => ({ id, label })) }
				: {}),
		})),
	};
}

/** The card while it waits on an answer (`recordUnanswered`), else nothing. */
export function readInboxCard(source: InboxCardSource, cardId: string): InboxCardState | undefined {
	let record = source.records.get(cardId);
	if (!record || recordUnanswered(record) === 0) return undefined;
	let entry = Store.get(source.questions, cardId);
	if (!entry) return undefined;
	let draft = false;
	try {
		draft = !isCardDraftUntouched(entry.definition, Question.read(entry.model, entry.definition));
	} catch {
		draft = false;
	}
	let projected = room.questionnaireProjections(source.document).find(value => value.id === cardId);
	return {
		value: projected ?? asked(record),
		definition: entry.definition,
		model: [...entry.model.toBinary()],
		revision: entry.revision,
		draft,
		meta: meta(source, record),
	};
}
