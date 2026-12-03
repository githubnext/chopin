/**
 * The inbox's own address: `/decisions`, `/decisions/<document>/<card>` for one open card, and
 * `/decisions/past/<document>/<card>` for one settled card, to read.
 */

export type DecisionRoute = { channelId?: string; cardId?: string; past?: true };

export const DECISIONS_PATH = "/decisions";

/** A card's address: card ids are unique within their document only. */
export function cardKey(card: { channelId: string; id: string }): string {
	return `${card.channelId}/${card.id}`;
}

export function decisionPath(card: { channelId: string; id: string }): string {
	return `${DECISIONS_PATH}/${encodeURIComponent(card.channelId)}/${encodeURIComponent(card.id)}`;
}

/** A settled card's address, where the inbox shows it to read. */
export function pastDecisionPath(card: { channelId: string; id: string }): string {
	return `${DECISIONS_PATH}/past/${encodeURIComponent(card.channelId)}/${
		encodeURIComponent(card.id)
	}`;
}

export function parseDecisionPath(pathname: string): DecisionRoute | undefined {
	if (/^\/decisions\/?$/.test(pathname)) return {};
	let match = /^\/decisions\/(past\/)?([^/]+)\/([^/]+)\/?$/.exec(pathname);
	if (!match) return undefined;
	try {
		let channelId = decodeURIComponent(match[2]!);
		let cardId = decodeURIComponent(match[3]!);
		if (!channelId || !cardId) return undefined;
		return match[1] ? { channelId, cardId, past: true } : { channelId, cardId };
	} catch {
		return undefined;
	}
}

/** The card's document, opened at the card in its Decisions view. */
export function decisionInDocumentPath(card: { id: string; path: string }): string {
	let url = new URL(card.path, "https://chopin.invalid");
	url.searchParams.set("decision", card.id);
	return `${url.pathname}${url.search}`;
}
