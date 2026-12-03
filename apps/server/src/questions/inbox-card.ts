/**
 * One card as the Decisions inbox renders it, read from a live room under its exclusive queue or
 * from storage: an open one with its projection in the document, its definition, its shared draft
 * and its meta, or a settled one with its projection and meta, to read. Reading joins nothing and
 * changes nothing.
 */

import * as Question from "@chopin/question";

import * as room from "../plan/room";
import * as Service from "../plan/service";
import * as Store from "./store";
import { meta } from "./card-notifications";
import { isCardDraftUntouched } from "./read-decisions";
import { sidecarSettledCards } from "./settled-cards";
import { recordUnanswered } from "./unanswered";

import type { DecisionCardValue } from "@chopin/protocol/decision-inbox";
import type { Question as Wire } from "@chopin/protocol";
import type { Plan } from "../plan/service";
import type { StoredChannel } from "../storage/model";
import type { MetaSource } from "./card-notifications";
import type { Record } from "./records";
import type { SettledCard } from "./settled-cards";

export type InboxCardSource = MetaSource & Pick<Plan, "records" | "document">;

export type InboxCardState = {
	value: DecisionCardValue;
	definition: Question.Definition;
	model: number[];
	revision: number;
	draft: boolean;
	meta: Wire.CardMeta;
};

export type PastCardState = {
	/** What the list shows of it, as a search reads it. */
	card: SettledCard;
	value: DecisionCardValue;
	meta: Wire.CardMeta;
};

/** The card's questions as the document asked them. */
function questions(record: Record): DecisionCardValue["questions"] {
	return record.definition.questions.map(question => ({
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
	}));
}

/** The card as the document asked it, for a record whose projection is missing. */
function asked(record: Record): DecisionCardValue {
	return {
		id: record.id,
		...(record.threadId ? { thread: record.threadId } : {}),
		status: record.status === "reopened" ? "reopened" : "open",
		questions: questions(record),
	};
}

const SETTLED = { answered: "decided", discarded: "discarded", expired: "expired" } as const;

/**
 * The card as its record has it settled, for a record whose projection is gone or says otherwise:
 * always a cancelled one, which its document no longer holds and which has no `status` of the
 * document's to show.
 */
function settled(record: Record, status: DecisionCardValue["status"]): DecisionCardValue {
	let chosen = new Set(record.choices ?? []);
	return {
		id: record.id,
		...(record.threadId ? { thread: record.threadId } : {}),
		...(status ? { status } : {}),
		...(record.resolver ? { by: record.resolver } : {}),
		...(record.at !== undefined ? { at: new Date(record.at * 1_000).toISOString() } : {}),
		questions: questions(record).map(question => {
			let answer = record.status === "answered" ? record.answers?.[question.id] : undefined;
			if (answer === undefined) return question;
			let choices = question.options.flatMap(option => chosen.has(option.id) ? [option.id] : []);
			return { ...question, answer, ...(choices.length > 0 ? { choices } : {}) };
		}),
	};
}

/** The card once it is settled (answered, discarded, cancelled or expired), else nothing. */
export function readPastCard(source: InboxCardSource, cardId: string): PastCardState | undefined {
	let record = source.records.get(cardId);
	let card = record && sidecarSettledCards({ questions: [record] })[0];
	if (!record || !card) return undefined;
	let status = card.status === "cancelled" ? undefined : SETTLED[card.status];
	let projected = room.questionnaireProjections(source.document).find(value => value.id === cardId);
	return {
		card,
		value: status && projected?.status === status ? projected : settled(record, status),
		meta: meta(source, record),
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

/** How long a stored document restored for card reads is kept for the next read. */
export const STORED_CARD_MS = 30_000;
/** Stored documents kept restored for card reads at most. */
export const STORED_CARDS = 16;

type Restored = {
	revision: number;
	/** When it was restored, by the cache's clock. */
	at: number;
	state: Promise<{ state: Service.StoredDecisions; close(): void }>;
	closed: boolean;
	close(): void;
};

/**
 * Stored documents restored for card reads, each kept briefly at the storage revision it was
 * restored at, so reading the cards of one document in turn restores it once. A newer revision,
 * the time running out by `clock` or room for another lets one go.
 */
export class StoredCards {
	#kept = new Map<string, Restored>();
	constructor(
		readonly keepMs = STORED_CARD_MS,
		readonly max = STORED_CARDS,
		readonly clock: () => Date = () => new Date(),
	) {}

	#fresh(restored: Restored): boolean {
		return !restored.closed && this.clock().getTime() - restored.at < this.keepMs;
	}

	/** The document's restored state at `revision`, restoring it from `load` when not kept. */
	async read<T>(
		channelId: string,
		revision: number,
		load: () => Promise<StoredChannel | undefined>,
		read: (state: Service.StoredDecisions) => T,
	): Promise<T | undefined> {
		for (let restored of this.#kept.values()) {
			if (!this.#fresh(restored)) restored.close();
		}
		let kept = this.#kept.get(channelId);
		if (kept?.revision !== revision || !this.#fresh(kept)) {
			kept?.close();
			kept = this.#restore(channelId, revision, load);
		}
		let restored = await kept.state.catch(() => undefined);
		if (!restored) {
			kept.close();
			return undefined;
		}
		// Let go while this read waited: read a copy of its own.
		if (kept.closed) {
			let loaded = await load();
			return loaded ? Service.readStoredDecisions(loaded, read) : undefined;
		}
		return read(restored.state);
	}

	#restore(
		channelId: string,
		revision: number,
		load: () => Promise<StoredChannel | undefined>,
	): Restored {
		let restored: Restored = {
			revision,
			at: this.clock().getTime(),
			state: load().then(loaded => {
				if (!loaded) throw new Error("the document is gone");
				return Service.restoreStoredDecisions(loaded);
			}),
			closed: false,
			close: () => {
				if (restored.closed) return;
				restored.closed = true;
				clearTimeout(timer);
				if (this.#kept.get(channelId) === restored) this.#kept.delete(channelId);
				void restored.state.then(value => value.close(), () => {});
			},
		};
		// Lets an unread one go too, once its time is up by the clock reads go by.
		let expire = () => {
			if (this.#fresh(restored)) {
				timer = setTimeout(expire, this.keepMs);
				timer.unref?.();
			} else restored.close();
		};
		let timer = setTimeout(expire, this.keepMs);
		timer.unref?.();
		this.#kept.set(channelId, restored);
		for (let [id, oldest] of this.#kept) {
			if (this.#kept.size <= this.max) break;
			if (id !== channelId) oldest.close();
		}
		return restored;
	}
}

export type CardReading = {
	/** The document's live room, when it is open. */
	live: (channelId: string) => Plan | undefined;
	/** The document's storage revision, or nothing once it is gone. */
	revision: (channelId: string) => Promise<number | undefined>;
	load: (channelId: string) => Promise<StoredChannel | undefined>;
	stored: StoredCards;
};

/**
 * An open card for the Decisions inbox, from the document's live room under its queue, or else
 * from storage without opening it: reading joins nothing, starts nothing and writes nothing.
 */
export function readOpenCard(
	reading: CardReading,
	channelId: string,
	cardId: string,
): Promise<InboxCardState | undefined> {
	return readCard(reading, channelId, source => readInboxCard(source, cardId));
}

/** A settled card for the Decisions inbox to show, read as an open one is. */
export function readSettledCard(
	reading: CardReading,
	channelId: string,
	cardId: string,
): Promise<PastCardState | undefined> {
	return readCard(reading, channelId, source => readPastCard(source, cardId));
}

async function readCard<T>(
	reading: CardReading,
	channelId: string,
	read: (source: InboxCardSource) => T | undefined,
): Promise<T | undefined> {
	let live = reading.live(channelId);
	if (live) return Service.exclusive(live, async () => read(live));
	let revision = await reading.revision(channelId);
	if (revision === undefined) return undefined;
	return reading.stored.read(channelId, revision, () => reading.load(channelId), read);
}
