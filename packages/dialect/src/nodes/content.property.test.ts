/**
 * The Wrap lines flag over many generated info strings, read against an independent scanner of
 * the info string's words: quotes of both kinds, the flag words and their letters, spaces, tabs
 * and `=`, which are what the reading of a fence's words turns on.
 */

import { describe, expect, it } from "bun:test";

import { codeScrolls, withCodeScroll } from "./content";

/** A small seeded generator, so a failure names the string that broke it. */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	"nowrap",
	"wrap",
	"nowrapped",
	"title=",
	'"',
	"'",
	" ",
	" ",
	"  ",
	"\t",
	"a",
	"ts",
	"{1,3}",
	"x.ts",
	"it's",
	"=",
	'"a b"',
	"'c d'",
];

function infoString(next: () => number): string {
	let length = Math.floor(next() * 8);
	let out = "";
	for (let index = 0; index < length; index++) out += PIECES[Math.floor(next() * PIECES.length)];
	return out;
}

/**
 * The info string's words, read by hand rather than by a pattern: a word is a run of characters
 * outside whitespace, a quote opens a value only where the same quote closes it later, and a quote
 * left open belongs to no word.
 */
function words(text: string): string[] {
	let found: string[] = [];
	let current = "";
	let at = 0;
	while (at < text.length) {
		let character = text[at]!;
		if (character === '"' || character === "'") {
			let close = text.indexOf(character, at + 1);
			if (close >= 0) {
				current += text.slice(at, close + 1);
				at = close + 1;
				continue;
			}
		}
		if (character === '"' || character === "'" || /\s/.test(character)) {
			if (current) found.push(current);
			current = "";
			at++;
			continue;
		}
		current += character;
		at++;
	}
	if (current) found.push(current);
	return found;
}

const FLAGS = new Set(["nowrap", "wrap"]);
const RUNS = 20_000;

function others(list: string[]): string[] {
	return list.filter(word => !FLAGS.has(word));
}

describe("Wrap lines over generated info strings", () => {
	it("scrolls exactly where `nowrap` is a word of its own, outside a closed pair of quotes", () => {
		let next = random(1);
		for (let run = 0; run < RUNS; run++) {
			let meta = infoString(next);
			expect({ meta, scrolls: codeScrolls(meta) }).toEqual({
				meta,
				scrolls: words(meta).includes("nowrap"),
			});
		}
	});

	it("scrolls after the switch exactly as it was set", () => {
		let next = random(2);
		for (let run = 0; run < RUNS; run++) {
			let meta = infoString(next);
			for (let scroll of [true, false]) {
				expect({ meta, scroll, scrolls: codeScrolls(withCodeScroll(meta, scroll)) }).toEqual({
					meta,
					scroll,
					scrolls: scroll,
				});
			}
		}
	});

	it("leaves no `wrap`, at most one `nowrap`, and every other word in its order", () => {
		let next = random(3);
		for (let run = 0; run < RUNS; run++) {
			let meta = infoString(next);
			for (let scroll of [true, false]) {
				let after = words(withCodeScroll(meta, scroll));
				expect({
					meta,
					scroll,
					wrap: after.includes("wrap"),
					nowrap: after.filter(word => word === "nowrap").length,
					rest: others(after),
				}).toEqual({
					meta,
					scroll,
					wrap: false,
					nowrap: scroll ? 1 : 0,
					rest: others(words(meta)),
				});
			}
		}
	});

	it("changes nothing when set again the same way", () => {
		let next = random(4);
		for (let run = 0; run < RUNS; run++) {
			let meta = infoString(next);
			for (let scroll of [true, false]) {
				let once = withCodeScroll(meta, scroll);
				expect({ meta, scroll, twice: withCodeScroll(once, scroll) }).toEqual({
					meta,
					scroll,
					twice: once,
				});
			}
		}
	});

	it("writes only the flag, so turning it on and off again gives back every other character", () => {
		let next = random(6);
		for (let run = 0; run < RUNS; run++) {
			let meta = infoString(next);
			if (words(meta).some(word => FLAGS.has(word))) continue;
			let written = meta.trim();
			let on = withCodeScroll(meta, true);
			expect({ meta, on, off: withCodeScroll(on, false) }).toEqual({
				meta,
				on: written ? `${written} nowrap` : "nowrap",
				off: written,
			});
		}
	});
});
