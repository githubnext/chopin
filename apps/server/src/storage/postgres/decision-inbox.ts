import { corrupt } from "../errors";
import { historyRows, writeHistory } from "./decision-history";
import { migratedOpenCards } from "./migrations/058_decision_inbox";

import type { SQL } from "bun";
import type { OpenCard } from "../../questions/open-cards";
import type { SettledCard } from "../../questions/settled-cards";
import type {
	DecisionHistoryQuery,
	DecisionHistoryRow,
	DecisionInboxQuery,
	DecisionInboxRow,
	DecisionSeen,
} from "../model";
import type { DecisionInboxStore } from "../port";

type Integer = bigint | number | string;

/** Stale summaries one inbox read fills at most; the writer lease's holder fills the rest. */
const REPAIR_LIMIT = 200;

type InboxRow = {
	channelId: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	parentChannelId: string | null;
	title: string;
	slug: string;
	revision: Integer;
	parentTitle: string | null;
	parentSlug: string | null;
	card: OpenCard | string;
	seen: boolean;
};

function integer(value: Integer, field: string): number {
	let parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw corrupt(`storage returned an invalid ${field}`);
	}
	return parsed;
}

function place(value: Omit<InboxRow, "card" | "seen">): Omit<DecisionInboxRow, "card" | "seen"> {
	return {
		channel: {
			id: value.channelId,
			repositoryId: value.repositoryId,
			repositoryOwner: value.repositoryOwner,
			repositoryName: value.repositoryName,
			...(value.parentChannelId ? { parentChannelId: value.parentChannelId } : {}),
			title: value.title,
			slug: value.slug,
			revision: integer(value.revision, "channel revision"),
		},
		...(value.parentChannelId && value.parentTitle !== null && value.parentSlug !== null
			? { parent: { id: value.parentChannelId, title: value.parentTitle, slug: value.parentSlug } }
			: {}),
	};
}

function row(value: InboxRow): DecisionInboxRow {
	let card = typeof value.card === "string" ? JSON.parse(value.card) as OpenCard : value.card;
	return { ...place(value), card, seen: value.seen };
}

export class PostgresDecisionInboxStore implements DecisionInboxStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
	) {}

	/**
	 * Fills again the summaries a read is about to trust and storage cannot: one written before
	 * migration 058, or left behind by an earlier release committing beside this one. A summary is
	 * stale when the document has open decisions or a summary, and it was not written at the
	 * document's revision or disagrees with its unanswered count. Each is written only while the
	 * document is still at the revision it was read at. Answers the documents it looked at.
	 */
	async #repair(scope: SQL.Query<unknown>, limit: number, after = ""): Promise<string[]> {
		let rows = await this.sql<{ channelId: string; sidecar: unknown; revision: Integer }[]>`
			SELECT channel_state.channel_id AS "channelId", channel_state.sidecar, channels.revision
			FROM channel_state
			JOIN channels ON channels.id = channel_state.channel_id
			WHERE ${scope}
				AND channel_state.channel_id > ${after}
				AND (channel_state.unanswered_decisions > 0 OR channel_state.open_cards <> '[]'::jsonb)
				AND (
					channel_state.open_cards_revision IS DISTINCT FROM channels.revision
					OR channel_state.unanswered_decisions <> coalesce((
						SELECT sum((card->>'unanswered')::integer)
						FROM jsonb_array_elements(channel_state.open_cards) AS card
					), 0)
				)
			ORDER BY channel_state.channel_id
			LIMIT ${limit}
		`;
		for (let row of rows) {
			let revision = integer(row.revision, "channel revision");
			await this.sql`
				UPDATE channel_state
				SET
					open_cards = ${JSON.stringify(migratedOpenCards(row.sidecar))}::text::jsonb,
					open_cards_revision = ${revision}
				FROM channels
				WHERE channel_state.channel_id = ${row.channelId}
					AND channels.id = channel_state.channel_id
					AND channels.revision = ${revision}
			`;
		}
		return rows.map(row => row.channelId);
	}

	backfill(after: string | undefined, limit: number) {
		return this.run("fill open decision summaries", async () => {
			let done = await this.#repair(this.sql`true`, limit, after ?? "");
			return { repaired: done.length, ...(done.length === limit ? { next: done.at(-1)! } : {}) };
		});
	}

	/**
	 * Writes again, one document at a time under its row lock as a commit takes it, the settled
	 * cards of documents whose rows are not known true at their revision.
	 */
	backfillHistory(after: string | undefined, limit: number) {
		return this.run("fill decision history", async () => {
			let stale = await this.sql<{ channelId: string }[]>`
				SELECT channel_state.channel_id AS "channelId"
				FROM channel_state
				JOIN channels ON channels.id = channel_state.channel_id
				WHERE channel_state.channel_id > ${after ?? ""}
					AND channel_state.history_revision IS DISTINCT FROM channels.revision
				ORDER BY channel_state.channel_id
				LIMIT ${limit}
			`;
			for (let { channelId } of stale) {
				await this.sql.begin(async transaction => {
					// A sidecar may be stored as a JSON string holding the JSON; `#>>` reads either as text.
					let [state] = await transaction<{ sidecar: string | null; revision: Integer }[]>`
						SELECT channel_state.sidecar #>> '{}' AS sidecar, channels.revision
						FROM channels
						JOIN channel_state ON channel_state.channel_id = channels.id
						WHERE channels.id = ${channelId}
						FOR UPDATE OF channels
					`;
					if (!state) return;
					await transaction`
						UPDATE channel_state
						SET history_revision = ${integer(state.revision, "channel revision")}
						WHERE channel_id = ${channelId}
					`;
					let sidecar: unknown = state.sidecar === null ? null : JSON.parse(state.sidecar);
					await writeHistory(transaction, channelId, historyRows(sidecar));
				});
			}
			return {
				repaired: stale.length,
				...(stale.length === limit ? { next: stale.at(-1)!.channelId } : {}),
			};
		});
	}

	/**
	 * The listed documents come first, with the words their project, title and parent's title do
	 * not hold; then each document's rows, newest first by its own index, each holding the rest in
	 * its search text, at most a page from each; then the newest page of all of them. After a
	 * cursor, each document's rows start at the cursor's (asked, card) by a seek of that index.
	 */
	history(query: DecisionHistoryQuery) {
		if (query.repositoryIds.length === 0) return Promise.resolve([]);
		let after = query.after;
		return this.run("search decision history", async () => {
			let rows = await this.sql<
				(Omit<InboxRow, "card" | "seen"> & { card: SettledCard | string })[]
			>`
				WITH documents AS MATERIALIZED (
					SELECT
						channels.id AS "channelId",
						channels.repository_id AS "repositoryId",
						channels.repository_owner AS "repositoryOwner",
						channels.repository_name AS "repositoryName",
						channels.parent_channel_id AS "parentChannelId",
						channels.title,
						coalesce(slugs.slug, channels.id) AS slug,
						channels.revision,
						parent_channels.title AS "parentTitle",
						coalesce(parent_slugs.slug, parent_channels.id) AS "parentSlug",
						(
							SELECT coalesce(array_agg(word), '{}')
							FROM unnest(${query.words}::text[]) AS word
							WHERE strpos(
								concat_ws(
									chr(10),
									lower(channels.repository_owner),
									lower(channels.repository_name),
									lower(channels.title),
									lower(coalesce(parent_channels.title, ''))
								),
								word
							) = 0
						) AS unplaced
					FROM channels
					LEFT JOIN channel_slugs AS slugs
						ON slugs.channel_id = channels.id AND slugs.canonical
					LEFT JOIN channels AS parent_channels
						ON parent_channels.id = channels.parent_channel_id
					LEFT JOIN channel_slugs AS parent_slugs
						ON parent_slugs.channel_id = parent_channels.id AND parent_slugs.canonical
					WHERE channels.repository_id IN ${this.sql(query.repositoryIds)}
						AND channels.archived_at IS NULL
						AND (
							channels.parent_channel_id IS NULL
							OR (
								parent_channels.repository_id = channels.repository_id
								AND parent_channels.parent_channel_id IS NULL
								AND parent_channels.archived_at IS NULL
							)
						)
				)
				SELECT documents.*, found.card
				FROM documents
				CROSS JOIN LATERAL (
					SELECT history.card, history.asked_key, history.card_id
					FROM decision_history AS history
					WHERE history.channel_id = documents."channelId"
						AND NOT EXISTS (
							SELECT FROM unnest(documents.unplaced) AS word
							WHERE strpos(history.search, word) = 0
						)
						AND ${
				after
					? this.sql`
							(history.asked_key, history.card_id COLLATE "C") <= (${after.askedAt}, ${after.cardId})
							AND (
								(history.asked_key, history.card_id COLLATE "C") < (${after.askedAt}, ${after.cardId})
								OR documents."channelId" COLLATE "C" < ${after.channelId}
							)
						`
					: this.sql`true`
			}
					ORDER BY history.asked_key DESC, history.card_id COLLATE "C" DESC
					LIMIT ${query.limit}
				) AS found
				ORDER BY
					found.asked_key DESC,
					found.card_id COLLATE "C" DESC,
					documents."channelId" COLLATE "C" DESC
				LIMIT ${query.limit}
			`;
			return rows.map((value): DecisionHistoryRow => ({
				...place(value),
				card: typeof value.card === "string" ? JSON.parse(value.card) as SettledCard : value.card,
			}));
		});
	}

	/** Open cards of listed documents; `channel` narrows them to one document. */
	#listed(userId: string, repositoryIds: string[], channelId?: string) {
		return this.sql`
			SELECT
				channels.id AS "channelId",
				channels.repository_id AS "repositoryId",
				channels.repository_owner AS "repositoryOwner",
				channels.repository_name AS "repositoryName",
				channels.parent_channel_id AS "parentChannelId",
				channels.title,
				coalesce(slugs.slug, channels.id) AS slug,
				channels.revision,
				parent_channels.title AS "parentTitle",
				coalesce(parent_slugs.slug, parent_channels.id) AS "parentSlug",
				card.value AS card,
				card.ordinal,
				coalesce((card.value->>'askedAt')::bigint, -1) AS "askedKey",
				card.value->>'id' AS "cardId",
				coalesce(seen.generation >= (card.value->>'generation')::integer, false) AS seen
			FROM channel_state
			JOIN channels ON channels.id = channel_state.channel_id
			LEFT JOIN channel_slugs AS slugs
				ON slugs.channel_id = channels.id AND slugs.canonical
			LEFT JOIN channels AS parent_channels
				ON parent_channels.id = channels.parent_channel_id
			LEFT JOIN channel_slugs AS parent_slugs
				ON parent_slugs.channel_id = parent_channels.id AND parent_slugs.canonical
			CROSS JOIN LATERAL jsonb_array_elements(channel_state.open_cards)
				WITH ORDINALITY AS card(value, ordinal)
			LEFT JOIN decision_seen AS seen
				ON seen.user_id = ${userId}
				AND seen.channel_id = channels.id
				AND seen.card_id = card.value->>'id'
			WHERE channel_state.open_cards <> '[]'::jsonb
				AND channels.repository_id IN ${this.sql(repositoryIds)}
				AND (${channelId === undefined} OR channels.id = ${channelId ?? ""})
				AND channels.archived_at IS NULL
				AND (
					channels.parent_channel_id IS NULL
					OR (
						parent_channels.repository_id = channels.repository_id
						AND parent_channels.parent_channel_id IS NULL
						AND parent_channels.archived_at IS NULL
					)
				)
		`;
	}

	page(query: DecisionInboxQuery) {
		if (query.repositoryIds.length === 0) return Promise.resolve({ cards: [], total: 0 });
		let after = query.after;
		return this.run("read the decisions inbox", async () => {
			await this.#repair(
				this.sql`channels.repository_id IN ${this.sql(query.repositoryIds)}`,
				REPAIR_LIMIT,
			);
			let rows = await this.sql<
				(InboxRow & { total: Integer } | { total: Integer; channelId: null })[]
			>`
				WITH listed AS (${this.#listed(query.userId, query.repositoryIds)}),
				page AS (
					SELECT * FROM listed
					WHERE ${after === undefined}
						OR "askedKey" < ${after?.askedAt ?? 0}
						OR (
							"askedKey" = ${after?.askedAt ?? 0}
							AND (
								"cardId" COLLATE "C" < ${after?.cardId ?? ""}
								OR (
									"cardId" = ${after?.cardId ?? ""}
									AND "channelId" COLLATE "C" < ${after?.channelId ?? ""}
								)
							)
						)
					ORDER BY "askedKey" DESC, "cardId" COLLATE "C" DESC, "channelId" COLLATE "C" DESC
					LIMIT ${query.limit}
				)
				SELECT counted.total, page.*
				FROM (SELECT count(*)::bigint AS total FROM listed) AS counted
				LEFT JOIN page ON true
				ORDER BY
					page."askedKey" DESC,
					page."cardId" COLLATE "C" DESC,
					page."channelId" COLLATE "C" DESC
			`;
			let total = integer(rows[0]?.total ?? 0, "decision inbox total");
			let cards = rows.flatMap(value => value.channelId === null ? [] : [row(value as InboxRow)]);
			return { cards, total };
		});
	}

	document(userId: string, channelId: string, repositoryIds: string[]) {
		if (repositoryIds.length === 0) return Promise.resolve(undefined);
		return this.run("read a document's open decisions", async () => {
			await this.#repair(this.sql`channels.id = ${channelId}`, 1);
			let rows = await this.sql<
				(InboxRow & { documentRevision: Integer } | {
					documentRevision: Integer;
					channelId: null;
				})[]
			>`
				WITH listed AS (${this.#listed(userId, repositoryIds, channelId)}),
				document AS (
					SELECT channels.revision
					FROM channels
					LEFT JOIN channels AS parent_channels
						ON parent_channels.id = channels.parent_channel_id
					WHERE channels.id = ${channelId}
						AND channels.repository_id IN ${this.sql(repositoryIds)}
						AND channels.archived_at IS NULL
						AND (
							channels.parent_channel_id IS NULL
							OR (
								parent_channels.repository_id = channels.repository_id
								AND parent_channels.parent_channel_id IS NULL
								AND parent_channels.archived_at IS NULL
							)
						)
				)
				SELECT document.revision AS "documentRevision", listed.*
				FROM document
				LEFT JOIN listed ON true
				ORDER BY listed.ordinal
			`;
			if (rows.length === 0) return undefined;
			return {
				revision: integer(rows[0]!.documentRevision, "channel revision"),
				cards: rows.flatMap(value => value.channelId === null ? [] : [row(value as InboxRow)]),
			};
		});
	}

	markSeen(input: DecisionSeen) {
		if (input.cards.length === 0) return Promise.resolve();
		return this.run("mark decisions seen", async () => {
			await this.sql.begin(async transaction => {
				for (let card of input.cards) {
					await transaction`
						INSERT INTO decision_seen (user_id, channel_id, card_id, generation, seen_at)
						SELECT ${input.userId}, channels.id, ${card.cardId}, ${card.generation}, ${input.now}
						FROM channels
						WHERE channels.id = ${card.channelId}
						ON CONFLICT (user_id, channel_id, card_id) DO UPDATE SET
							generation = EXCLUDED.generation,
							seen_at = EXCLUDED.seen_at
						WHERE decision_seen.generation < EXCLUDED.generation
					`;
				}
			});
		});
	}
}
