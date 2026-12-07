import { randomInt } from "node:crypto";

/** Short opaque identifiers for things that only need to be distinct in memory. */

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function uid(length = 12): string {
	if (!Number.isInteger(length) || length < 0) {
		throw new RangeError("length must be a non-negative integer");
	}
	let out = "";
	for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
	return out;
}
