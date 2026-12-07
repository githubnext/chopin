/**
 * A document's Chat transcript as rows of `chat_entries` (migration 062), one per entry, beside the
 * sidecar less its transcript (`channel_state.sidecar_core`), so a document opens without reading
 * its whole Chat and a message is written as the entries that changed.
 *
 * Every write of a sidecar here writes them, in its transaction, and the sidecar itself without its
 * transcript, and sets `channel_state.transcript_revision` to the revision they are true at; a commit
 * that leaves the sidecar as it was keeps them and moves that revision with the document's, and so
 * does one that keeps the Chat storage holds (`CommitChannel.transcriptKept`, a document edit's)
 * where they are current, writing the sidecar less its transcript alone; where they are behind, it
 * writes them from the Chat already saved, unchanged. A document no release since 062 has written
 * keeps its transcript in its sidecar, and its rows are behind its revision: it is read from its
 * sidecar until its next write here. A sidecar whose transcript the rows can't hold keeps it itself,
 * with no core and no revision, so it is read whole.
 *
 * The core is kept as the sidecar is, JSON text in a `jsonb` string: a `jsonb` object refuses a NUL
 * or a lone surrogate, which a sidecar's strings may hold (`docs/storage.md`). An entry is text.
 */

import type { TransactionSQL } from "bun";
import type { JsonValue, TranscriptDelta, TranscriptEntryMeta, TranscriptEntryRow } from "../model";

type Row = { id: string; ord: number; digest: string; entry: string };

/** What a sidecar's transcript is stored as: the sidecar less it, and a row per entry. */
export type TranscriptRows = { core: string; rows: Row[] };

/**
 * A sidecar's transcript, each entry's id, and the sidecar without it, where the rows can hold it:
 * nothing where the sidecar has no transcript to keep (none saved yet), or one whose entries are not
 * each told apart by an id, which only the sidecar then keeps: storage takes a sidecar as it is given.
 */
function held(
	sidecar: unknown,
): { transcript: unknown[]; ids: string[]; core: string } | undefined {
	if (!sidecar || typeof sidecar !== "object" || Array.isArray(sidecar)) return undefined;
	let { transcript, ...core } = sidecar as Record<string, unknown>;
	if (!Array.isArray(transcript)) return undefined;
	let ids = transcript.map(value => (value as { id?: unknown } | null)?.id);
	if (!ids.every(id => typeof id === "string") || new Set(ids).size !== ids.length) {
		return undefined;
	}
	return { transcript, ids: ids as string[], core: JSON.stringify(core) };
}

/** The sidecar less its transcript, as `channel_state.sidecar_core` keeps it, where rows hold it. */
export function transcriptCore(sidecar: unknown): string | undefined {
	return held(sidecar)?.core;
}

/**
 * The rows of a sidecar's transcript, each entry as JSON with a digest that changes when it does,
 * in the transcript's order, and the sidecar without it (`held`).
 */
export function transcriptRows(sidecar: unknown): TranscriptRows | undefined {
	let kept = held(sidecar);
	if (!kept) return undefined;
	return {
		core: kept.core,
		rows: kept.transcript.map((value, ord) => {
			let entry = JSON.stringify(value);
			return {
				id: kept.ids[ord]!,
				ord,
				// A row is rewritten only where this changes, so it must change with every edit.
				digest: new Bun.CryptoHasher("sha256").update(entry).digest("hex"),
				entry,
			};
		}),
	};
}

/** The sidecar as `channel_state.sidecar` keeps it: less its transcript where its rows hold it. */
export function storedSidecar(sidecar: unknown, transcript: TranscriptRows | undefined): string {
	return transcript ? transcript.core : JSON.stringify(sidecar);
}

/**
 * Brings a document's rows to `transcript`, writing only the entries that changed or moved and
 * taking out those it no longer holds, with the sidecar less its transcript, true at `revision`.
 * Where the sidecar has no transcript the rows can hold, the rows are emptied, and the core and its
 * revision left out, so nothing reads them as current.
 */
export async function writeTranscript(
	transaction: TransactionSQL,
	channelId: string,
	transcript: TranscriptRows | undefined,
	revision: number,
): Promise<void> {
	await transaction`
		UPDATE channel_state
		SET
			sidecar_core = ${transcript ? transcript.core : null}::jsonb,
			transcript_revision = ${transcript ? revision : null}
		WHERE channel_id = ${channelId}
	`;
	let stored = await transaction<{ id: string; ord: number; digest: string }[]>`
		SELECT id, ord, digest FROM chat_entries WHERE channel_id = ${channelId}
	`;
	let held = new Map(stored.map(row => [row.id, row]));
	let rows = transcript?.rows ?? [];
	let changed = rows.filter(row => {
		let before = held.get(row.id);
		return !before || before.ord !== row.ord || before.digest !== row.digest;
	});
	let kept = new Set(rows.map(row => row.id));
	let gone = stored.filter(row => !kept.has(row.id)).map(row => row.id);
	if (gone.length) {
		await transaction`
			DELETE FROM chat_entries
			WHERE channel_id = ${channelId}
				AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(gone)}::text::jsonb))
		`;
	}
	if (changed.length) {
		await transaction`
			INSERT INTO chat_entries (channel_id, id, ord, digest, entry)
			SELECT ${channelId}, row.id, row.ord, row.digest, row.entry
			FROM jsonb_to_recordset(${JSON.stringify(changed)}::text::jsonb)
				AS row(id text, ord integer, digest text, entry text)
			ON CONFLICT (channel_id, id) DO UPDATE SET
				ord = EXCLUDED.ord,
				digest = EXCLUDED.digest,
				entry = EXCLUDED.entry
		`;
	}
}

/** A document's transcript from its rows, in order. */
export async function readTranscript(
	transaction: TransactionSQL,
	channelId: string,
): Promise<JsonValue[]> {
	let rows = await transaction<{ entry: string }[]>`
		SELECT entry FROM chat_entries WHERE channel_id = ${channelId} ORDER BY ord
	`;
	return rows.map(row => JSON.parse(row.entry) as JsonValue);
}

/** A document's transcript rows with their IDs, order, and SHA-256 digests. */
export async function readTranscriptEntries(
	transaction: TransactionSQL,
	channelId: string,
): Promise<TranscriptEntryRow[]> {
	let rows = await transaction<{ id: string; ord: number; digest: string; entry: string }[]>`
		SELECT id, ord, digest, entry FROM chat_entries WHERE channel_id = ${channelId} ORDER BY ord
	`;
	return rows.map(row => ({
		id: row.id,
		ord: Number(row.ord),
		digest: row.digest,
		entry: JSON.parse(row.entry) as JsonValue,
	}));
}

/**
 * Only the transcript rows whose content digest changed or were added since `previous`, alongside
 * the current ordered entry IDs so unchanged entries need not transfer their JSON text again.
 */
export async function readTranscriptDelta(
	transaction: TransactionSQL,
	channelId: string,
	previous: ReadonlyMap<string, TranscriptEntryMeta>,
): Promise<TranscriptDelta> {
	let meta = await transaction<{ id: string; ord: number; digest: string }[]>`
		SELECT id, ord, digest FROM chat_entries WHERE channel_id = ${channelId} ORDER BY ord
	`;
	let orderedIds = meta.map(row => row.id);
	let changedIds = meta
		.filter(row => previous.get(row.id)?.digest !== row.digest)
		.map(row => row.id);
	if (changedIds.length === 0) return { orderedIds, changed: [] };
	let rows = await transaction<{ id: string; ord: number; digest: string; entry: string }[]>`
		SELECT id, ord, digest, entry
		FROM chat_entries
		WHERE channel_id = ${channelId}
			AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(changedIds)}::text::jsonb))
		ORDER BY ord
	`;
	return {
		orderedIds,
		changed: rows.map(row => ({
			id: row.id,
			ord: Number(row.ord),
			digest: row.digest,
			entry: JSON.parse(row.entry) as JsonValue,
		})),
	};
}
