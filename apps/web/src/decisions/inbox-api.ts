/**
 * The Decisions inbox's HTTP routes (`@chopin/protocol/decision-inbox`). Reading or answering a
 * card here joins no document and starts no Planner.
 */

import { ApiError, response } from "../api";

import type {
	DecisionHistoryDetail,
	DecisionHistoryPage,
	DecisionInboxAnswer,
	DecisionInboxAnswered,
	DecisionInboxCard,
	DecisionInboxDetail,
	DecisionInboxDocument,
	DecisionInboxPage,
	DecisionInboxRefusal,
	DecisionInboxSeen,
} from "@chopin/protocol/decision-inbox";

function cardPath(channelId: string, cardId: string): string {
	return `/api/decisions/${encodeURIComponent(channelId)}/${encodeURIComponent(cardId)}`;
}

/** Every open card, following the server's pages to the end. */
export async function inboxCards(
	signal?: AbortSignal,
): Promise<{ cards: DecisionInboxCard[]; refused: string[]; unavailable: string[] }> {
	let cards: DecisionInboxCard[] = [];
	let unavailable = new Set<string>();
	let refused = new Set<string>();
	let seen = new Set<string>();
	let cursor: string | undefined;
	do {
		let page = await response<DecisionInboxPage>(
			cursor ? `/api/decisions?cursor=${encodeURIComponent(cursor)}` : "/api/decisions",
			{ signal },
		);
		for (let card of page.cards) {
			let key = `${card.channelId}/${card.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			cards.push(card);
		}
		for (let repository of page.unavailable) unavailable.add(repository);
		for (let repository of page.refused ?? []) refused.add(repository);
		cursor = page.next;
	} while (cursor);
	return { cards, refused: [...refused], unavailable: [...unavailable] };
}

/**
 * A page of the settled decisions, after `cursor` if given: every one for an empty query, else
 * those holding every word of it.
 */
export function historyPage(
	query: string,
	cursor?: string,
	signal?: AbortSignal,
): Promise<DecisionHistoryPage> {
	let params = new URLSearchParams();
	if (query) params.set("q", query);
	if (cursor) params.set("cursor", cursor);
	let search = params.toString();
	return response(`/api/decisions/history${search ? `?${search}` : ""}`, { signal });
}

/** A settled card to read, or undefined once it is open again or not readable. */
export async function pastDetail(
	channelId: string,
	cardId: string,
	signal?: AbortSignal,
): Promise<DecisionHistoryDetail | undefined> {
	try {
		return await response<DecisionHistoryDetail>(
			`/api/decisions/history/${encodeURIComponent(channelId)}/${encodeURIComponent(cardId)}`,
			{ signal },
		);
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return undefined;
		throw error;
	}
}

/** One document's open cards, read again after the sidebar socket says they changed. */
export function documentCards(
	channelId: string,
	signal?: AbortSignal,
): Promise<DecisionInboxDocument> {
	return response(`/api/decisions?channel=${encodeURIComponent(channelId)}`, { signal });
}

/** Everything a card renders, or undefined once it is no longer open or readable. */
export async function cardDetail(
	channelId: string,
	cardId: string,
	signal?: AbortSignal,
): Promise<DecisionInboxDetail | undefined> {
	try {
		return await response<DecisionInboxDetail>(cardPath(channelId, cardId), { signal });
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return undefined;
		throw error;
	}
}

/** Answer a card at the revision shown; a refusal says why, as the document's Save would. */
export async function answerCard(
	channelId: string,
	cardId: string,
	answer: DecisionInboxAnswer,
): Promise<DecisionInboxAnswered | DecisionInboxRefusal> {
	let result = await fetch(`${cardPath(channelId, cardId)}/answer`, {
		body: JSON.stringify(answer),
		headers: { "content-type": "application/json" },
		method: "POST",
	});
	let value: unknown;
	try {
		value = await result.json();
	} catch {
		value = undefined;
	}
	if (value && typeof value === "object" && "ok" in value) {
		return value as DecisionInboxAnswered | DecisionInboxRefusal;
	}
	if (result.status === 401) location.reload();
	let message = value && typeof value === "object" && "error" in value
			&& typeof value.error === "string"
		? value.error
		: `request failed (${result.status})`;
	throw new ApiError(message, result.status);
}

/** Tell the server these cards were shown, so their dots go on every browser. */
export async function markSeen(cards: DecisionInboxSeen["cards"]): Promise<void> {
	let result = await fetch("/api/decisions/seen", {
		body: JSON.stringify({ cards } satisfies DecisionInboxSeen),
		headers: { "content-type": "application/json" },
		method: "POST",
	});
	if (!result.ok) throw new ApiError(`request failed (${result.status})`, result.status);
}
