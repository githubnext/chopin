import { sidecarOpenCards } from "../../questions/open-cards";

import type { ChannelRecord, DecisionInboxQuery, DecisionInboxRow, DecisionSeen } from "../model";
import type { DecisionInboxStore } from "../port";

type Sources = {
	channels: () => Iterable<ChannelRecord>;
	channel: (id: string) => ChannelRecord | undefined;
	sidecar: (id: string) => unknown;
};

function after(row: DecisionInboxRow, cursor: NonNullable<DecisionInboxQuery["after"]>): boolean {
	let asked = row.card.askedAt ?? -1;
	if (asked !== cursor.askedAt) return asked < cursor.askedAt;
	if (row.card.id !== cursor.cardId) return row.card.id < cursor.cardId;
	return row.channel.id < cursor.channelId;
}

function newestFirst(a: DecisionInboxRow, b: DecisionInboxRow): number {
	let asked = (b.card.askedAt ?? -1) - (a.card.askedAt ?? -1);
	if (asked !== 0) return asked;
	if (a.card.id !== b.card.id) return a.card.id < b.card.id ? 1 : -1;
	return a.channel.id < b.channel.id ? 1 : a.channel.id > b.channel.id ? -1 : 0;
}

export class MemoryDecisionInboxStore implements DecisionInboxStore {
	/** The generation each person saw each card at, by `user\0channel\0card`. */
	#seen = new Map<string, number>();
	constructor(private sources: Sources) {}

	#listed(channel: ChannelRecord, repositoryIds: Set<string>): boolean {
		if (!repositoryIds.has(channel.repositoryId) || channel.archivedAt) return false;
		if (!channel.parentChannelId) return true;
		let parent = this.sources.channel(channel.parentChannelId);
		return parent?.repositoryId === channel.repositoryId && !parent.parentChannelId
			&& !parent.archivedAt;
	}

	#rows(userId: string, channel: ChannelRecord): DecisionInboxRow[] {
		let parent = channel.parentChannelId
			? this.sources.channel(channel.parentChannelId)
			: undefined;
		return sidecarOpenCards(this.sources.sidecar(channel.id)).map(card => ({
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
			card,
			seen: (this.#seen.get(`${userId}\0${channel.id}\0${card.id}`) ?? 0) >= card.generation,
		}));
	}

	async page(query: DecisionInboxQuery) {
		let repositories = new Set(query.repositoryIds);
		let listed = [...this.sources.channels()]
			.filter(channel => this.#listed(channel, repositories))
			.flatMap(channel => this.#rows(query.userId, channel))
			.sort(newestFirst);
		let cursor = query.after;
		let rest = cursor ? listed.filter(row => after(row, cursor)) : listed;
		return { cards: rest.slice(0, query.limit), total: listed.length };
	}

	async document(userId: string, channelId: string, repositoryIds: string[]) {
		let channel = this.sources.channel(channelId);
		if (!channel || !this.#listed(channel, new Set(repositoryIds))) return undefined;
		return { revision: channel.revision, cards: this.#rows(userId, channel) };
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

	deleteChannel(id: string): void {
		for (let key of this.#seen.keys()) {
			if (key.split("\0")[1] === id) this.#seen.delete(key);
		}
	}
}
