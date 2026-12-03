import { describe, expect, it } from "bun:test";

import { evicted, MAX_DOCUMENTS, MAX_TOTAL, place } from "./document-cache";

const MB = 1024 * 1024;

describe("which kept documents go", () => {
	it("keeps everything within the limits", () => {
		let entries = [{ bytes: MB, usedAt: 1 }, { bytes: MB, usedAt: 2 }];
		expect(evicted(entries)).toEqual([]);
	});

	it("lets the documents opened least recently go once the total is past its limit", () => {
		let newest = { bytes: MAX_TOTAL / 2, usedAt: 30 };
		let middle = { bytes: MAX_TOTAL / 2, usedAt: 20 };
		let oldest = { bytes: MB, usedAt: 10 };
		expect(evicted([oldest, newest, middle])).toEqual([oldest]);
	});

	it("lets a document go that would take the total past its limit, even when an older one fits", () => {
		let newest = { bytes: MAX_TOTAL - MB, usedAt: 30 };
		let large = { bytes: 2 * MB, usedAt: 20 };
		let small = { bytes: 1, usedAt: 10 };
		// Everything from the first that does not fit goes, so the oldest never outlives a newer one.
		expect(evicted([small, large, newest])).toEqual([large, small]);
	});

	it("keeps at most so many documents, the most recently opened", () => {
		let entries = Array.from({ length: MAX_DOCUMENTS + 2 }, (_, index) => ({
			bytes: 1,
			usedAt: index,
		}));
		expect(evicted(entries)).toEqual([entries[1], entries[0]]);
	});
});

describe("the address a copy is kept at", () => {
	it("is the same however the owner and repository are written, with or without a trailing slash", () => {
		expect(place("/documents/OCTO-Org/Score/plan-one/")).toBe("/documents/octo-org/score/plan-one");
		expect(place("/documents/octo-org/score/plan-one")).toBe("/documents/octo-org/score/plan-one");
	});

	it("keeps the document's own slug as it is", () => {
		expect(place("/documents/octo-org/score/Plan/children/Child")).toBe(
			"/documents/octo-org/score/Plan/children/Child",
		);
	});
});
