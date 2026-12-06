import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import { TwoClockMoment } from "./two-clocks";

describe("TwoClockMoment", () => {
	let steady = 5_000;
	let monotonic: ReturnType<typeof spyOn>;
	beforeEach(() => {
		steady = 5_000;
		monotonic = spyOn(performance, "now").mockImplementation(() => steady);
	});
	afterEach(() => monotonic.mockRestore());

	it("has all of a time limit left when neither clock has moved", () => {
		let wall = 1_000_000;
		let moment = new TwoClockMoment(() => wall);
		expect(moment.left(60_000)).toBe(60_000);
	});

	it("counts a limit down by the monotonic clock when the wall clock is set back", () => {
		let wall = 1_000_000;
		let moment = new TwoClockMoment(() => wall);
		// The wall clock is set back an hour, as a time sync can, and ten minutes pass.
		wall -= 3_600_000;
		steady += 600_000;
		expect(moment.left(600_000)).toBe(0);
		expect(moment.left(600_001)).toBe(1);
	});

	it("counts a limit down by the wall clock across a suspend the monotonic clock doesn't count", () => {
		let wall = 1_000_000;
		let moment = new TwoClockMoment(() => wall);
		// Suspended for a minute: the wall clock moved on, the monotonic clock didn't.
		wall += 60_000;
		expect(moment.left(60_000)).toBe(0);
		expect(moment.left(90_000)).toBe(30_000);
	});

	it("counts a suspend between its two readings as time passed, not missed by both", () => {
		let wall = 1_000_000;
		// Suspended for a minute after the wall clock is read and before the monotonic clock is.
		monotonic.mockImplementationOnce(() => {
			wall += 60_000;
			return steady;
		});
		let moment = new TwoClockMoment(() => wall);
		expect(moment.left(90_000)).toBe(30_000);
	});

	it("counts a suspend while time left is read as time passed", () => {
		let wall = 1_000_000;
		let moment = new TwoClockMoment(() => wall);
		// Suspended for a minute between the two readings of a check: the wall clock moves on, the
		// monotonic clock doesn't.
		monotonic.mockImplementationOnce(() => {
			wall += 60_000;
			return steady;
		});
		expect(moment.left(90_000)).toBe(30_000);
	});

	it("keeps when it was by the monotonic clock", () => {
		expect(new TwoClockMoment(() => 0).steady).toBe(steady);
	});
});
