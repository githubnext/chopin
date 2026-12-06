import { describe, expect, spyOn, test } from "bun:test";

import {
	FOCUS_FRESH_MS,
	FOCUS_TAKEN_MS,
	focusReport,
	focusTaken,
	inView,
	TYPING_WAKE_MS,
	TypingWakes,
	typingWakes,
	viewNow,
} from "./view-activity";

describe("a page's focus and typing, as they bear on a runner", () => {
	test("a socket's focus report is taken once a while, and a clock that stepped back doesn't silence it", () => {
		expect([FOCUS_TAKEN_MS, FOCUS_FRESH_MS, TYPING_WAKE_MS]).toEqual([20_000, 150_000, 15_000]);
		expect(focusTaken(undefined, 1_000)).toBe(true);
		expect(focusTaken(1_000, 1_000 + 19_999)).toBe(false);
		expect(focusTaken(1_000, 1_000 + 20_000)).toBe(true);
		expect(focusTaken(100_000, 50_000)).toBe(true);
		// A report at the same instant as the last one taken isn't taken again.
		expect(focusTaken(1_000, 1_000)).toBe(false);
	});

	test("reports every ten seconds keep the runner awake every twenty, paced from the last one taken", () => {
		let socket: { focusedAt?: number; focusTakenAt?: number } = {};
		let taken: number[] = [];
		for (let at = 0; at <= 60_000; at += 10_000) {
			if (focusReport(socket, at)) taken.push(at);
		}
		expect(taken).toEqual([0, 20_000, 40_000, 60_000]);
		expect(socket.focusedAt).toBe(60_000);
	});

	test("a document is in view for two and a half minutes after its page's last focus report", () => {
		expect(inView(undefined, 1_000)).toBe(false);
		expect(inView(1_000, 1_000)).toBe(true);
		expect(inView(1_000, 1_000 + 149_999)).toBe(true);
		expect(inView(1_000, 1_000 + 150_000)).toBe(false);
		// A report from ahead of the clock doesn't count.
		expect(inView(5_000, 1_000)).toBe(false);
	});

	test("only someone who may write, in a live document whose Planner isn't attached or on its way back, wakes it by typing", () => {
		let woken: string[] = [];
		for (let canEdit of [false, true]) {
			for (let archived of [false, true]) {
				for (let attached of [false, true]) {
					for (let reconnecting of [false, true]) {
						if (typingWakes({ canEdit, archived }, { attached, reconnecting })) {
							woken.push(JSON.stringify({ canEdit, archived, attached, reconnecting }));
						}
					}
				}
			}
		}
		expect(woken).toEqual([
			JSON.stringify({ canEdit: true, archived: false, attached: false, reconnecting: false }),
		]);
	});

	test("a document's Planner is asked to wake for typing at most once each 15 seconds, each document on its own", () => {
		let wakes = new TypingWakes();
		expect(wakes.take("a", 0)).toBe(true);
		expect(wakes.take("a", 14_999)).toBe(false);
		expect(wakes.take("b", 14_999)).toBe(true);
		expect(wakes.take("a", 15_000)).toBe(true);
		// A clock that stepped back asks again rather than never.
		expect(wakes.take("b", 1_000)).toBe(true);
		// Paced from when it was last asked, whenever that was.
		expect(wakes.take("c", 100_000)).toBe(true);
		expect(wakes.take("c", 100_000 + 14_999)).toBe(false);
		expect(wakes.take("c", 100_000 + 15_000)).toBe(true);
	});

	test("a focus report counts on the monotonic clock: a wall clock stepped back doesn't stretch it", () => {
		let socket: { focusedAt?: number; focusTakenAt?: number } = {};
		// The monotonic clock as a server's that has run a few minutes reads it: 200000.002 ms at the report, at which
		// `reported + FOCUS_FRESH_MS - reported` is 149999.99999999997, then on as it runs.
		let real = performance.now.bind(performance);
		let started = real();
		let reads = 0;
		let monotonic = spyOn(performance, "now").mockImplementation(() =>
			reads++ === 0 ? 200_000.002 : 200_000.002 + (real() - started)
		);
		let reported = viewNow();
		focusReport(socket, reported);
		// The wall clock steps two hours back after the report.
		let wall = Date.now() - 2 * 60 * 60_000;
		let stepped = spyOn(Date, "now").mockImplementation(() => wall);
		try {
			let now = viewNow();
			expect(now).toBeGreaterThanOrEqual(reported);
			expect(inView(socket.focusedAt, now)).toBe(true);
			// It counts until FOCUS_FRESH_MS has passed on the clock the report is timed on, and not after: checked a
			// millisecond either side, as at such a reading the sum's rounding moves the exact boundary, which the test
			// above checks on whole milliseconds.
			expect(inView(socket.focusedAt, reported + FOCUS_FRESH_MS - 1)).toBe(true);
			expect(inView(socket.focusedAt, reported + FOCUS_FRESH_MS + 1)).toBe(false);
		} finally {
			stepped.mockRestore();
			monotonic.mockRestore();
		}
	});
});
