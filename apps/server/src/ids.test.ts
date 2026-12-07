import { describe, expect, it } from "bun:test";

import { uid } from "./ids";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

describe("uid", () => {
	it("returns lowercase alphanumeric identifiers of the requested length", () => {
		let id = uid();
		expect(id).toHaveLength(12);
		expect(id).toMatch(/^[0-9a-z]{12}$/);
		expect(uid(0)).toBe("");
		expect(() => uid(-3)).toThrow(RangeError);
		expect(() => uid(Number.NaN)).toThrow(RangeError);
		expect(() => uid(Number.POSITIVE_INFINITY)).toThrow(RangeError);
		expect(uid(24)).toMatch(/^[0-9a-z]{24}$/);
	});

	it("draws each alphabet character uniformly without modulo bias", () => {
		let counts = new Uint32Array(ALPHABET.length);
		let draws = 15_000;
		let length = 12;
		for (let i = 0; i < draws; i++) {
			let id = uid(length);
			for (let j = 0; j < id.length; j++) {
				let index = ALPHABET.indexOf(id[j]!);
				expect(index).toBeGreaterThanOrEqual(0);
				counts[index]! += 1;
			}
		}
		let expected = (draws * length) / ALPHABET.length;
		let chiSquared = 0;
		for (let count of counts) {
			let diff = count - expected;
			chiSquared += (diff * diff) / expected;
		}
		// Modulo bias over 256 % 36 = 4 yields chiSquared ~ 386 here; uniform df=35 stays well below 100.
		expect(chiSquared).toBeLessThan(100);
	});
});
