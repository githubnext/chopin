import { cardText, found, placeText, searchable } from "../../questions/decision-search";
import { sidecarOpenCards } from "../../questions/open-cards";
import { sidecarSettledCards } from "../../questions/settled-cards";

import type { SearchedDocument } from "../../questions/decision-search";
import type {
	ChannelRecord,
	DecisionHistoryQuery,
	DecisionHistoryRow,
	DecisionInboxCursor,
	DecisionInboxQuery,
	DecisionInboxRow,
	DecisionSeen,
} from "../model";
import type { DecisionInboxStore } from "../port";

type Sources = {
	channels: () => Iterable<ChannelRecord>;
	channel: (id: string) => ChannelRecord | undefined;
	sidecar: (id: string) => unknown;
};

type Ordered = { channel: { id: string }; card: { id: string; askedAt?: number } };

function after(row: Ordered, cursor: DecisionInboxCursor): boolean {
	let asked = row.card.askedAt ?? -1;
	if (asked !== cursor.askedAt) return asked < cursor.askedAt;
	if (row.card.id !== cursor.cardId) return row.card.id < cursor.cardId;
	return row.channel.id < cursor.channelId;
}

function newestFirst(a: Ordered, b: Ordered): number {
	let asked = (b.card.askedAt ?? -1) - (a.card.askedAt ?? -1);
	if (asked !== 0) return asked;
	if (a.card.id !== b.card.id) return a.card.id < b.card.id ? 1 : -1;
	return a.channel.id < b.channel.id ? 1 : a.channel.id > b.channel.id ? -1 : 0;
}

export class MemoryDecisionInboxStore implements DecisionInboxStore {
	/** The generation each person saw each card at, by `user\0channel\0card`. */
	#seen = new Map<string, number>();
	constructor(private sources: Sources) {}

	#document(channel: ChannelRecord): SearchedDocument {
		let parent = channel.parentChannelId
			? this.sources.channel(channel.parentChannelId) ?? null
			: undefined;
		return {
			repositoryId: channel.repositoryId,
			archived: !!channel.archivedAt,
			...(parent === undefined ? {} : {
				parent: parent && {
					repositoryId: parent.repositoryId,
					archived: !!parent.archivedAt,
					child: !!parent.parentChannelId,
				},
			}),
		};
	}

	#listed(channel: ChannelRecord, repositoryIds: string[]): boolean {
		return searchable(this.#document(channel), repositoryIds);
	}

	#place(channel: ChannelRecord): Omit<DecisionInboxRow, "card" | "seen"> {
		let parent = channel.parentChannelId
			? this.sources.channel(channel.parentChannelId)
			: undefined;
		return {
			channel: {
				id: channel.id,
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				...(channel.parentChannelId ? { parentChannelId: channel.parentChannelId } : {}),
				title: channel.title,
				slug: channel.slug,
				revision: channel.revision,
			},
			...(parent ? { parent: { id: parent.id, title: parent.title, slug: parent.slug } } : {}),
		};
	}

	#rows(userId: string, channel: ChannelRecord): DecisionInboxRow[] {
		let place = this.#place(channel);
		return sidecarOpenCards(this.sources.sidecar(channel.id)).map(card => ({
			...place,
			card,
			seen: (this.#seen.get(`${userId}\0${channel.id}\0${card.id}`) ?? 0) >= card.generation,
		}));
	}

	async page(query: DecisionInboxQuery) {
		let listed = [...this.sources.channels()]
			.filter(channel => this.#listed(channel, query.repositoryIds))
			.flatMap(channel => this.#rows(query.userId, channel))
			.sort(newestFirst);
		let cursor = query.after;
		let rest = cursor ? listed.filter(row => after(row, cursor)) : listed;
		return { cards: rest.slice(0, query.limit), total: listed.length };
	}

	async document(userId: string, channelId: string, repositoryIds: string[]) {
		let channel = this.sources.channel(channelId);
		if (!channel || !this.#listed(channel, repositoryIds)) return undefined;
		return { revision: channel.revision, cards: this.#rows(userId, channel) };
	}

	async history(query: DecisionHistoryQuery) {
		let rows: DecisionHistoryRow[] = [];
		for (let channel of this.sources.channels()) {
			let document = this.#document(channel);
			let place = this.#place(channel);
			let where = placeText({ ...place.channel, parentTitle: place.parent?.title });
			for (let card of sidecarSettledCards(this.sources.sidecar(channel.id))) {
				let text = `${cardText(card)}\n${where}`;
				if (found(document, text, query.repositoryIds, query.words)) rows.push({ ...place, card });
			}
		}
		rows.sort(newestFirst);
		let cursor = query.after;
		return (cursor ? rows.filter(row => after(row, cursor)) : rows).slice(0, query.limit);
	}

	async markSeen(input: DecisionSeen) {
		for (let card of input.cards) {
			if (!this.sources.channel(card.channelId)) continue;
			let key = `${input.userId}\0${card.channelId}\0${card.cardId}`;
			if ((this.#seen.get(key) ?? 0) < card.generation) this.#seen.set(key, card.generation);
		}
	}

	async backfill() {
		return { repaired: 0 };
	}

	async backfillHistory() {
		return { repaired: 0 };
	}

	deleteChannel(id: string): void {
		for (let key of this.#seen.keys()) {
			if (key.split("\0")[1] === id) this.#seen.delete(key);
		}
	}
}
