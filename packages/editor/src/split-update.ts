/**
 * One local update as updates the server takes.
 *
 * The server refuses for good an update larger than `MAX_UPDATE_BYTES`. What an edit inserts is
 * held below it before the shared document has it (`registerSync`), but what it deletes is
 * recorded by clock range, so its size follows the document's history rather than the edit: text
 * typed a character at a time in scattered places, deleted in one stroke, is a range for nearly every
 * character. An update is its inserts followed by its deletions, and the server applies deletions in
 * any order and any number of times, so an update too large goes as its inserts and then its
 * deletions in parts, each a whole update of its own.
 */

import * as Y from "yjs";

/** Append `n` in the variable-length form Yjs's updates use. */
function varUint(out: number[], n: number): void {
	while (n > 0x7f) {
		out.push(0x80 | (n & 0x7f));
		n = Math.floor(n / 0x80);
	}
	out.push(n);
}

/** The most bytes one range of a deletion takes: a clock and a length, each up to 5 bytes. */
const RANGE_BYTES = 10;

/** An update of no inserts that deletes `ranges`, by client. */
function deletion(
	ranges: Array<[client: number, Array<[clock: number, len: number]>]>,
): Uint8Array {
	let out: number[] = [0];
	varUint(out, ranges.length);
	for (let [client, items] of ranges) {
		varUint(out, client);
		varUint(out, items.length);
		for (let [clock, len] of items) {
			varUint(out, clock);
			varUint(out, len);
		}
	}
	return Uint8Array.from(out);
}

/**
 * `update` as updates of at most `limit` bytes, which together do what it does: itself when it fits,
 * else its inserts and then its deletions in parts. An update whose deletions can't be told apart
 * from its inserts is left whole.
 */
export function splitUpdate(update: Uint8Array, limit: number): Uint8Array[] {
	if (update.byteLength <= limit) return [update];
	// The same deletions with no inserts: a zero for no inserts, then the deletions as the update
	// ends with them. Diffed against a state past every insert it makes, which leaves none.
	let { structs, ds } = Y.decodeUpdate(update);
	let past = new Map<number, number>();
	for (let struct of structs) {
		past.set(
			struct.id.client,
			Math.max(past.get(struct.id.client) ?? 0, struct.id.clock + struct.length),
		);
	}
	let deletes = Y.diffUpdate(update, Y.encodeStateVector(past));
	let section = deletes.subarray(1);
	let at = update.byteLength - section.byteLength;
	if (deletes[0] !== 0 || at < 0 || !section.every((byte, i) => update[at + i] === byte)) {
		return [update];
	}

	let inserts = new Uint8Array(at + 1);
	inserts.set(update.subarray(0, at));
	// No deletions.
	inserts[at] = 0;
	let parts: Uint8Array[] = [inserts];

	let clients =
		(ds as unknown as { clients: Map<number, Array<{ clock: number; len: number }>> }).clients;
	let ranges: Array<[number, Array<[number, number]>]> = [];
	let bytes = 2;
	for (let [client, items] of clients) {
		let mine: Array<[number, number]> = [];
		ranges.push([client, mine]);
		bytes += RANGE_BYTES;
		for (let item of items) {
			if (bytes + RANGE_BYTES > limit) {
				parts.push(deletion(ranges));
				mine = [];
				ranges = [[client, mine]];
				bytes = 2 + RANGE_BYTES;
			}
			mine.push([item.clock, item.len]);
			bytes += RANGE_BYTES;
		}
	}
	parts.push(deletion(ranges));
	return parts;
}
