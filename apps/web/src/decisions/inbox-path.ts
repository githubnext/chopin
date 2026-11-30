/** The inbox's own address: `/decisions`, and `/decisions/<document>/<card>` for one card. */

export type DecisionRoute = { channelId?: string; cardId?: string };

export const DECISIONS_PATH = "/decisions";

/** A card's address: card ids are unique within their document only. */
export function cardKey(card: { channelId: string; id: string }): string {
	return `${card.channelId}/${card.id}`;
}

export function decisionPath(card: { channelId: string; id: string }): string {
	return `${DECISIONS_PATH}/${encodeURIComponent(card.channelId)}/${encodeURIComponent(card.id)}`;
}

export function parseDecisionPath(pathname: string): DecisionRoute | undefined {
	if (/^\/decisions\/?$/.test(pathname)) return {};
	let match = /^\/decisions\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
	if (!match) return undefined;
	try {
		let channelId = decodeURIComponent(match[1]!);
		let cardId = decodeURIComponent(match[2]!);
		return channelId && cardId ? { channelId, cardId } : undefined;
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
