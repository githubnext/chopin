/**
 * A document's comment threads as rows of `channel_threads` (migration 117), one per thread, and the
 * sidecar's `revision` and `documentSeq` beside them in `channel_state`, so typing writes only the
 * threads it moved and those two, not the whole sidecar.
 *
 * Every write of a whole sidecar here also brings the rows to its threads, writing only the threads
 * that changed or moved, and sets `channel_state.threads_revision` to the revision they and the two
 * counters are true at. A commit of anchors (`CommitChannel.anchors`) writes the threads it names
 * and the counters, and moves that revision with the document's, only where they were true at the
 * revision before it. Where the rows hold a sidecar's threads, the sidecar keeps none of its own: it
 * is stored with an empty list for them, last of its fields (`threadless`), so a release with 117
 * reads every thread from the rows, and rolling back past 117 puts them back in its place
 * (`docs/storage.md`). A sidecar whose threads the rows can't hold keeps them itself. A document an
 * earlier release saved keeps its threads in its sidecar, its rows behind, until its next save here.
 *
 * A record is text, as the sidecar is kept: a `jsonb` object refuses a NUL or a lone surrogate.
 */

import type { TransactionSQL } from "bun";
import type { JsonValue } from "../model";

type Row = { id: string; ord: number; digest: string; record: string };

/** A sidecar's threads, `revision` and `documentSeq`, as the rows and columns keep them. */
export type ThreadRows = { rows: Row[]; revision: number; documentSeq: number };

function digest(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function row(value: JsonValue, ord: number): Row | undefined {
	let id = (value as { id?: unknown } | null)?.id;
	if (typeof id !== "string") return undefined;
	let record = JSON.stringify(value);
	return { id, ord, digest: digest(record), record };
}

/**
 * A sidecar's threads and counters, where the rows and columns can hold them: nothing where it has
 * no threads to keep, threads not each told apart by an id, or counters that are not whole numbers,
 * which only the sidecar then keeps.
 */
export function threadRows(sidecar: unknown): ThreadRows | undefined {
	if (!sidecar || typeof sidecar !== "object" || Array.isArray(sidecar)) return undefined;
	let { threads, revision, documentSeq } = sidecar as Record<string, unknown>;
	if (
		!Array.isArray(threads) || !Number.isSafeInteger(revision) || !Number.isSafeInteger(documentSeq)
	) {
		return undefined;
	}
	let rows: Row[] = [];
	for (let [ord, value] of threads.entries()) {
		let made = row(value as JsonValue, ord);
		if (!made) return undefined;
		rows.push(made);
	}
	if (new Set(rows.map(item => item.id)).size !== rows.length) return undefined;
	return { rows, revision: revision as number, documentSeq: documentSeq as number };
}

/**
 * The sidecar as `channel_state` keeps it where the rows hold its threads (`threads`): with none of
 * its own, an empty list last of its fields (`"threads":[]}` ends it), which rolling back past 117
 * replaces with the rows. As given where they don't.
 */
export function threadless(sidecar: JsonValue, threads: ThreadRows | undefined): JsonValue {
	if (!threads) return sidecar;
	let { threads: _threads, ...rest } = sidecar as Record<string, JsonValue>;
	return { ...rest, threads: [] };
}

/**
 * Brings a document's rows and counters to `threads`, writing only the threads that changed or moved
 * and taking out those it no longer holds, true at `revision`. Where the sidecar has none the rows
 * can hold, the rows are emptied and their revision left out, so nothing reads them as current.
 */
export async function writeThreads(
	transaction: TransactionSQL,
	channelId: string,
	threads: ThreadRows | undefined,
	revision: number,
): Promise<void> {
	await transaction`
		UPDATE channel_state
		SET
			threads_revision = ${threads ? revision : null},
			plan_revision = ${threads?.revision ?? null},
			document_seq = ${threads?.documentSeq ?? null}
		WHERE channel_id = ${channelId}
	`;
	let stored = await transaction<{ id: string; ord: number; digest: string }[]>`
		SELECT id, ord, digest FROM channel_threads WHERE channel_id = ${channelId}
	`;
	let held = new Map(stored.map(item => [item.id, item]));
	let rows = threads?.rows ?? [];
	let changed = rows.filter(item => {
		let before = held.get(item.id);
		return !before || before.ord !== item.ord || before.digest !== item.digest;
	});
	let kept = new Set(rows.map(item => item.id));
	let gone = stored.filter(item => !kept.has(item.id)).map(item => item.id);
	if (gone.length) {
		await transaction`
			DELETE FROM channel_threads
			WHERE channel_id = ${channelId}
				AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(gone)}::text::jsonb))
		`;
	}
	if (changed.length) await upsert(transaction, channelId, changed);
}

async function upsert(transaction: TransactionSQL, channelId: string, rows: Row[]): Promise<void> {
	await transaction`
		INSERT INTO channel_threads (channel_id, id, ord, digest, record)
		SELECT ${channelId}, row.id, row.ord, row.digest, row.record
		FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
			AS row(id text, ord integer, digest text, record text)
		ON CONFLICT (channel_id, id) DO UPDATE SET
			ord = EXCLUDED.ord,
			digest = EXCLUDED.digest,
			record = EXCLUDED.record
	`;
}

/**
 * Writes `anchors`' threads in place of the rows of the same id, and the counters, true at
 * `revision`: only where the rows and counters were true at `current`, the revision before, and hold
 * every thread named. Anything else is refused, writing nothing, for the caller to write whole.
 */
export async function writeAnchors(
	transaction: TransactionSQL,
	channelId: string,
	anchors: { threads: JsonValue[]; revision: number; documentSeq: number },
	current: number,
	revision: number,
): Promise<boolean> {
	let [marked] = await transaction<{ id: string }[]>`
		UPDATE channel_state
		SET
			threads_revision = ${revision},
			plan_revision = ${anchors.revision},
			document_seq = ${anchors.documentSeq}
		WHERE channel_id = ${channelId} AND threads_revision = ${current}
		RETURNING channel_id AS id
	`;
	if (!marked || anchors.threads.length === 0) return !!marked;
	let stored = await transaction<{ id: string; ord: number }[]>`
		SELECT id, ord FROM channel_threads
		WHERE channel_id = ${channelId}
			AND id IN (SELECT jsonb_array_elements_text(${
		JSON.stringify(anchors.threads.map(value => (value as { id?: unknown } | null)?.id))
	}::text::jsonb))
	`;
	let ords = new Map(stored.map(item => [item.id, item.ord]));
	let rows: Row[] = [];
	for (let value of anchors.threads) {
		let id = (value as { id?: unknown } | null)?.id;
		let ord = typeof id === "string" ? ords.get(id) : undefined;
		let made = ord === undefined ? undefined : row(value, ord);
		if (!made) return false;
		rows.push(made);
	}
	await upsert(transaction, channelId, rows);
	return true;
}

/** A document's threads from its rows, in order, and its counters. */
export async function readThreads(
	transaction: TransactionSQL,
	channelId: string,
): Promise<JsonValue[]> {
	let rows = await transaction<{ record: string }[]>`
		SELECT record FROM channel_threads WHERE channel_id = ${channelId} ORDER BY ord
	`;
	return rows.map(item => JSON.parse(item.record) as JsonValue);
}
