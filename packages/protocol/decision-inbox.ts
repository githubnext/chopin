/**
 * The Decisions inbox: every open decision card a person can answer, across the documents of the
 * projects in their sidebar, read and answered over HTTP without opening a document.
 *
 * A card is listed while it is open or reopened and still waits on an answer: an open card with an
 * unanswered question, or a reopened one. Its document must be readable now (GitHub read access to
 * a repository whose id matches), not archived, and a child only while its parent is a top-level,
 * unarchived document of the same repository. The list counts cards, never questions; the
 * sidebar's per-project counts (`Sidebar.Decisions`) stay per question.
 *
 * - `GET /api/decisions[?cursor=…]` answers a `DecisionInboxPage`. Follow `next` for the rest.
 * - `GET /api/decisions?channel=<id>` answers a `DecisionInboxDocument`: one document's cards,
 *   read again after `Sidebar.Cards` names it. It answers 503 while GitHub cannot be asked about
 *   the document's repository: keep its cards and ask again.
 * - `GET /api/decisions/<channelId>/<cardId>` answers a `DecisionInboxDetail`, or 404 once the
 *   card is no longer open or readable.
 * - `POST /api/decisions/<channelId>/<cardId>/answer` takes a `DecisionInboxAnswer` and answers a
 *   `DecisionInboxAnswered`, or a `DecisionInboxRefusal` (400 or 409).
 * - `POST /api/decisions/seen` takes a `DecisionInboxSeen` and answers 204.
 * - `GET /api/decisions/history[?q=…][&cursor=…]` answers a `DecisionHistoryPage`: the settled
 *   decisions (answered, discarded, cancelled, expired) of the same documents, newest asked first,
 *   a page at a time; with `q`, only those whose title, first prompt, answer, project or document
 *   holds every word of it. `q` holds at most `DECISION_SEARCH_LIMIT` characters and
 *   `DECISION_SEARCH_WORDS` words; a longer one, or one with no words, is refused (400).
 * - `GET /api/decisions/history/<channelId>/<cardId>` answers a `DecisionHistoryDetail`: one
 *   settled decision of those documents, to read, or 404 once it is open again or not readable.
 *   Nothing answers it: the answer route refuses a settled card (`already-settled`).
 *
 * Reading or answering a card joins no document and starts no Planner. A saved answer reaches the
 * document's Planner as a Save in the document does.
 */

import type { Question } from "./question";

/** Cards one page holds at most, and by default. */
export const DECISION_INBOX_PAGE = 500;

/** Seen marks one request may carry at most. */
export const DECISION_INBOX_SEEN_LIMIT = 100;

/** Settled decisions one page of a search holds at most. */
export const DECISION_HISTORY_PAGE = 25;

/** Characters, and words, one search may hold. */
export const DECISION_SEARCH_LIMIT = 200;
export const DECISION_SEARCH_WORDS = 10;

/** One open decision card, as the inbox lists it. */
export type DecisionInboxCard = {
	/** The card's id, as the document's Decisions tab knows it. */
	id: string;
	/** Rises each time the card is reopened; a seen mark holds for one generation. */
	generation: number;
	channelId: string;
	/** The document's storage revision this card was read at, as `Sidebar.Cards.revision`. */
	channelRevision: number;
	documentTitle: string;
	/** The document's path in the app, a child's under its parent's. */
	path: string;
	/** A child document's top-level parent. */
	parent?: { channelId: string; title: string };
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	/** The project's position in the person's sidebar. */
	projectPosition: number;
	/** The first question's header, else its prompt. */
	title: string;
	/** The first question's prompt. */
	prompt: string;
	/** Questions on the card. */
	questions: number;
	/** Questions still waiting on an answer: every one of a reopened card. */
	unanswered: number;
	status: "open" | "reopened";
	/** When the card was asked, as an ISO 8601 time. Cards asked before Chopin kept it have none. */
	askedAt?: string;
	origin: "planner" | "conversation" | "human";
	/** The person who asked, for a card a person asked. */
	askedBy?: string;
	/**
	 * Someone has an unsaved answer on the card in its document. An answer from the inbox is
	 * refused (`draft-in-progress`) until that one is saved or cleared.
	 */
	draft: boolean;
	/** The person may answer it: they can push to the repository. */
	canAnswer: boolean;
	/** The person has seen this generation of the card. */
	seen: boolean;
};

/**
 * Open cards, newest asked first; cards with no `askedAt` come last. Ties go by card id, then
 * document id, both descending.
 */
export type DecisionInboxPage = {
	cards: DecisionInboxCard[];
	/** Open cards in every page, counted in the same read as this one. */
	total: number;
	/** Pass as `cursor` for the next page; absent on the last. */
	next?: string;
	/** Sidebar repositories GitHub could not be asked about just now; their cards are left out. */
	unavailable: string[];
	/** Sidebar repositories GitHub refused to show the person just now; their cards are left out. */
	refused: string[];
};

/**
 * One document's open cards. A document that is archived, or a child whose parent is, has none. A
 * document that is gone, unreadable or outside the person's sidebar has none and no revision.
 */
export type DecisionInboxDocument = {
	channelId: string;
	/**
	 * The document's storage revision the cards were read at. It orders reads of one document's
	 * cards, not its visibility: archiving, restoring and access changes leave it as it was, so
	 * also keep only the answer to the latest request.
	 */
	channelRevision?: number;
	cards: DecisionInboxCard[];
};

/** A card's projection in its document: `@chopin/dialect`'s `Questionnaire`. */
export type DecisionCardValue = {
	id: string;
	questions: Array<{
		id: string;
		header: string;
		prompt: string;
		description?: string;
		multiple: boolean;
		response?: "text";
		options: Array<{ id: string; label: string; description?: string; preview?: string }>;
		criteria?: Array<{ id: string; label: string }>;
		marks?: { [cell: string]: "yes" | "partly" | "no" };
		answer?: string;
		choices?: string[];
		previous?: { choices: string[]; value?: string; by: string; at: string };
	}>;
	thread?: string;
	status?: "open" | "decided" | "reopened" | "discarded" | "expired";
	by?: string;
	at?: string;
};

/** Everything the Decision card renders, read from the document without joining it. */
export type DecisionInboxDetail = {
	/**
	 * `revision` is the card's answer revision, which an answer names. Lists leave it out: it moves
	 * with every edit to the card's shared draft.
	 */
	card: DecisionInboxCard & { revision: number };
	value: DecisionCardValue;
	definition: Question.Definition;
	/** The shared draft, as `question:open` gives it. */
	model: number[];
	meta: Question.CardMeta;
};

export type DecisionInboxAnswerValue = { optionIds?: string[]; text?: string };

/** An answer for every question of the card, at the revision the inbox showed. */
export type DecisionInboxAnswer = {
	revision: number;
	answers: { [questionId: string]: DecisionInboxAnswerValue };
};

export type DecisionInboxAnswered = {
	ok: true;
	id: string;
	resolver: string;
	answers: { [questionId: string]: string };
	/**
	 * The document's storage revision once the answer was saved: the answer's commit or a later
	 * one. Cards read at this revision or later already reflect the answer.
	 */
	channelRevision: number;
};

/**
 * Why an answer was not saved. `stale`: the card changed since `revision`, so read it again.
 * `draft-in-progress`: someone has an unsaved answer on it in the document. `already-settled`:
 * someone else answered or closed it first. `document-unavailable`: the document, or a child's
 * parent, is archived, or being archived or deleted.
 */
export type DecisionInboxRefusal =
	| { ok: false; code: "stale"; currentRevision: number }
	| { ok: false; code: "draft-in-progress"; currentRevision: number }
	| {
		ok: false;
		code: "already-settled";
		status: "open" | "answered" | "reopened" | "discarded" | "cancelled" | "expired";
		resolver?: string;
	}
	| { ok: false; code: "paused" }
	| { ok: false; code: "implementation-active" }
	| { ok: false; code: "unknown-decision" }
	| { ok: false; code: "document-unavailable" }
	| { ok: false; code: "invalid-answer"; message: string };

/** A settled decision, listed under the open ones and opened read-only in the inbox. */
export type DecisionHistoryCard = {
	id: string;
	channelId: string;
	documentTitle: string;
	/** The document's path in the app, a child's under its parent's. */
	path: string;
	parent?: { channelId: string; title: string };
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	/** The first question's header, else its prompt. */
	title: string;
	/** The first question's prompt. */
	prompt: string;
	questions: number;
	status: "answered" | "discarded" | "cancelled" | "expired";
	/** The first question's chosen answer, for an answered decision. */
	answer?: string;
	/** When it was asked, as an ISO 8601 time. Decisions asked before Chopin kept it have none. */
	askedAt?: string;
	origin: "planner" | "conversation" | "human";
	askedBy?: string;
};

/**
 * Settled decisions, or those a search found, in the open list's order: newest asked first, those
 * with no `askedAt` last, ties by decision id, then document id, both descending.
 */
export type DecisionHistoryPage = {
	cards: DecisionHistoryCard[];
	/** Pass as `cursor`, with the same `q` or none, for the next page; absent on the last. */
	next?: string;
	/** Sidebar repositories GitHub could not be asked about just now; their decisions are left out. */
	unavailable: string[];
	/** Sidebar repositories GitHub refused to show the person just now; their decisions are left out. */
	refused: string[];
};

/**
 * One settled decision as its document shows it, to read: the card with its answers, and its
 * meta, which says who settled it and when.
 */
export type DecisionHistoryDetail = {
	card: DecisionHistoryCard;
	/** The card's projection; a cancelled card, which its document no longer holds, has no status. */
	value: DecisionCardValue;
	meta: Question.CardMeta;
};

/** Cards the person has seen, each at the generation shown. */
export type DecisionInboxSeen = {
	cards: Array<{ channelId: string; id: string; generation: number }>;
};
