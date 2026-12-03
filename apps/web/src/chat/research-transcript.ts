import type { ConversationPlan } from "@chopin/protocol";
import type { Group, Message } from "./model";

/** `continued` marks the part of a speaker's group that resumes after an offer card. */
export type ResearchTranscriptItem = (Group & { continued?: boolean }) | {
	kind: "research";
	offer: ConversationPlan.ResearchOffer;
};

/**
 * Keep offer keys at one React parent while positioning them after their latest source, at the row
 * that message is drawn at (`rowsOf`): a message's, a notice's, or the top when none comes before it.
 */
export function researchTranscript(
	groups: Group[],
	offers: readonly ConversationPlan.ResearchOffer[],
	rows?: ReadonlyMap<string, string | null>,
): ResearchTranscriptItem[] {
	let byMessage = new Map<string, ConversationPlan.ResearchOffer[]>();
	let items: ResearchTranscriptItem[] = [];
	for (let offer of offers) {
		if (offer.workflow && !offer.workflow.published) continue;
		let placed = offer.workflow?.placementMessageId ?? offer.source.messageId;
		let id = rows?.has(placed) ? rows.get(placed) ?? null : placed;
		if (id === null) items.push({ kind: "research", offer });
		else byMessage.set(id, [...byMessage.get(id) ?? [], offer]);
	}
	for (let group of groups) {
		if (group.kind !== "messages") {
			items.push(group);
			for (let offer of byMessage.get(group.id) ?? []) items.push({ kind: "research", offer });
			continue;
		}
		let messages: Message[] = [];
		let continued = false;
		// A group no offer splits is itself, so its memoized row is not drawn again for nothing.
		let part = () =>
			continued
				? { ...group, messages, continued }
				: messages.length === group.messages.length
				? group
				: { ...group, messages };
		for (let message of group.messages) {
			messages.push(message);
			let following = byMessage.get(message.id);
			if (!following) continue;
			items.push(part());
			messages = [];
			continued = true;
			for (let offer of following) items.push({ kind: "research", offer });
		}
		if (messages.length) items.push(part());
	}
	return items;
}
