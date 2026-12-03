/**
 * Chat history in pages.
 *
 * A browser that asks for pages (`chatPages=1` on its room socket) is greeted with the newest
 * entries alone, and asks for older ones as its reader scrolls up or follows a link to one. Each
 * page is the run of entries right before the oldest one the browser holds, in the transcript's
 * order, so what it holds is always the transcript's newest entries with none missing between
 * them. The transcript keeps its entries in the order they are read (`chronology.ts`): by time,
 * then sequence, and an entry saved before sequences keeps its place in the list.
 */

import type { Chat as Wire } from "@chopin/protocol";

/** Entries a greeting holds: several screens of a busy Chat, a small part of a long one. */
export const HISTORY_PAGE = 200;
/** The most a page holds, whatever it asks, so one answer never holds the server for long. */
export const MAX_PAGE = 500;
/**
 * Entries a page that reaches back to a message (`until`) brings from before it: about a screenful,
 * so the message is shown with what led to it, in the middle of the pane, and not as the first thing
 * held, at the very top, where the browser keeps no reader's place as more is put above it.
 */
export const UNTIL_CONTEXT = 40;

export type Slice = { entries: Wire.Entry[]; more: boolean };

/** The newest `size` entries, and whether older ones are left out. */
export function newestPage(entries: readonly Wire.Entry[], size = HISTORY_PAGE): Slice {
	let start = Math.max(0, entries.length - size);
	return { entries: entries.slice(start), more: start > 0 };
}

type Place = { ts: number; seq?: number };

function readsAfter(entry: Place, other: Place): boolean {
	if (entry.ts !== other.ts) return entry.ts > other.ts;
	return entry.seq !== undefined && other.seq !== undefined && entry.seq > other.seq;
}

/**
 * Where the place a browser has read back to stands: the index of the first entry read after its
 * time and sequence. The place is the cursor, not the entry that was there, which may since have
 * been taken out or moved to the end (a message whose turn started). Entries of that second with no
 * sequence, whose order against it is unknown, are taken in, which the browser may already hold and
 * drops, rather than leave one out; the entry that was there, where it still is, is where they end.
 */
function boundary(entries: readonly Wire.Entry[], ask: Wire.PageAsk): number {
	let place = { ts: ask.time, ...(ask.seq === undefined ? {} : { seq: ask.seq }) };
	let end = entries.findIndex(entry =>
		readsAfter(entry, place)
		|| entry.id === ask.before && entry.ts === ask.time && entry.seq === ask.seq
	);
	return end < 0 ? entries.length : end;
}

/** The entries read right before the place a browser has read back to, as `PageAsk` describes. */
export function pageBefore(entries: readonly Wire.Entry[], ask: Wire.PageAsk): Slice {
	let end = boundary(entries, ask);
	let limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(ask.limit ?? HISTORY_PAGE)));
	let start = Math.max(0, end - limit);
	if (ask.until !== undefined) {
		let until = entries.findIndex(entry => entry.id === ask.until);
		if (until >= 0 && until < start + UNTIL_CONTEXT) {
			start = Math.max(0, Math.min(start, until - UNTIL_CONTEXT), end - MAX_PAGE);
		}
	}
	return { entries: entries.slice(start, end), more: start > 0 };
}

/** Whether a frame is a well-formed `PageAsk`. */
export function pageAsk(frame: Record<string, unknown>): frame is Wire.PageAsk {
	return typeof frame.before === "string" && typeof frame.time === "number"
		&& Number.isFinite(frame.time)
		&& (frame.seq === undefined || typeof frame.seq === "number" && Number.isFinite(frame.seq))
		&& (frame.limit === undefined
			|| typeof frame.limit === "number" && Number.isFinite(frame.limit))
		&& (frame.until === undefined || typeof frame.until === "string");
}
