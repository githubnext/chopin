/**
 * A document's settled decision cards as rows of `decision_history` (migration 061), one per card,
 * so a search of the Decisions inbox reads them without a sidecar. Every write of a sidecar writes
 * them in its transaction, and `channel_state.history_revision` says the revision they are true
 * at: rows behind the document's revision, left by a release before 061 or written before it, are
 * filled again by the writer lease's holder (`backfillHistory`).
 */

import { cardText } from "../../questions/decision-search";
import { sidecarSettledCards } from "../../questions/settled-cards";

import type { TransactionSQL } from "bun";

export type HistoryRows = { rows: string; digest: string };

/** The rows of a sidecar's settled cards, as JSON, and a digest that changes when they do. */
export function historyRows(sidecar: unknown): HistoryRows {
	let rows = JSON.stringify(
		sidecarSettledCards(sidecar).map(card => ({
			card,
			search: cardText(card),
			asked: card.askedAt ?? -1,
		})),
	);
	return { rows, digest: new Bun.CryptoHasher("sha256").update(rows).digest("hex") };
}

/**
 * Replaces the document's rows, in the transaction that writes its sidecar and its
 * `history_revision`, only when they differ from those written before.
 */
export async function writeHistory(
	transaction: TransactionSQL,
	channelId: string,
	history: HistoryRows,
): Promise<void> {
	let changed = await transaction`
		UPDATE channel_state SET history_digest = ${history.digest}
		WHERE channel_id = ${channelId} AND history_digest IS DISTINCT FROM ${history.digest}
		RETURNING channel_id
	`;
	if (changed.length === 0) return;
	await transaction`DELETE FROM decision_history WHERE channel_id = ${channelId}`;
	await transaction`
		INSERT INTO decision_history (channel_id, card_id, card, search, asked_key)
		SELECT ${channelId}, row.card->>'id', row.card, row.search, row.asked
		FROM jsonb_to_recordset(${history.rows}::text::jsonb) AS row(card jsonb, search text, asked bigint)
	`;
}
