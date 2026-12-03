import { expect, test } from "bun:test";

import {
	arrivals,
	arrivedInBulk,
	earlierRows,
	FIRST_MESSAGES,
	lastHeld,
	newestRows,
	rowHolding,
} from "./newest-first";

test("the newest rows hold the first messages, whole rows only", () => {
	let sizes = Array.from({ length: 200 }, (_, index) => index % 2 ? 1 : 3);
	let from = newestRows(sizes, FIRST_MESSAGES);
	let held = sizes.slice(from).reduce((a, b) => a + b, 0);
	expect(held).toBeGreaterThanOrEqual(FIRST_MESSAGES);
	expect(held - sizes[from]!).toBeLessThan(FIRST_MESSAGES);
	expect(newestRows([2, 2], FIRST_MESSAGES)).toBe(0);
});

test("a 400-message history is mounted newest first, a step of whole rows at a time", () => {
	let sizes = Array.from({ length: 400 }, () => 1);
	let steps = [newestRows(sizes, FIRST_MESSAGES)];
	while (steps.at(-1)! > 0) steps.push(earlierRows(sizes, steps.at(-1)!));
	expect(steps.map(from => 400 - from)).toEqual([30, 90, 150, 210, 270, 330, 390, 400]);
});

test("a live message is not a bulk arrival; a history is", () => {
	expect(arrivedInBulk(1)).toBe(false);
	expect(arrivedInBulk(400)).toBe(true);
});

test("what is new is told apart by where it arrives: above what was held, or after it", () => {
	let held = new Set(["m5", "m6", "m7", "m8"]);
	let page = new Set(["m1", "m2", "m3", "m4"]);
	expect(arrivals(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"], held, page))
		.toEqual({ above: 4, after: 0 });
	// The first held was taken out while the connection was away, and the page reads past it.
	expect(arrivals(["m1", "m2", "m3", "m4", "m6", "m7", "m8"], held, page))
		.toEqual({ above: 4, after: 0 });
	// A page and a live message in one render: each counted where it arrived.
	expect(
		arrivals(
			["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"],
			held,
			new Set([...page, "m9"]),
		),
	)
		.toEqual({ above: 4, after: 1 });
	// A reconnect's history adds after what was held; a thread reply copied in between is neither.
	expect(arrivals(["m5", "m6", "m7", "m8", "m9", "m10"], held, new Set(["m9", "m10"])))
		.toEqual({ above: 0, after: 2 });
	expect(arrivals(["m5", "r", "m6", "m7", "m8"], held, new Set(["r"]))).toEqual({
		above: 0,
		after: 0,
	});
	// Another document's transcript holds nothing that was held: all of it is after.
	expect(arrivals(["x1", "x2"], held, new Set(["x1", "x2"]))).toEqual({ above: 0, after: 2 });
	expect(lastHeld(["m1", "m5", "m9"], held)).toBe(1);
	expect(lastHeld(["x"], held)).toBe(-1);
});

test("the first row mounted is found by the message it holds, wherever rows above it come", () => {
	let rows = [["m5", "m6"], ["m7"], ["m8"]];
	expect(rowHolding(rows, "m7", 0)).toBe(1);
	// A page put three rows above it, and its speaker's older messages joined the first.
	expect(rowHolding([["m1"], ["m2", "m3"], ["m4"], ...rows], "m7", 1)).toBe(4);
	expect(rowHolding([["m1"], ["m2", "m3", "m4", "m5", "m6"], ["m7"]], "m5", 0)).toBe(1);
	// Taken out: where it was, at most every row.
	expect(rowHolding(rows, "gone", 2)).toBe(2);
	expect(rowHolding(rows, "gone", 9)).toBe(3);
});
