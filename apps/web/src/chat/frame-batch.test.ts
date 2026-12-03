import { describe, expect, test } from "bun:test";

import { FrameBatch } from "./frame-batch";

import type { FrameClock } from "./frame-batch";

/** Runs, and forgets, every callback that is due. */
function fire(pending: Map<number, () => void>) {
	let due = [...pending.values()];
	pending.clear();
	for (let run of due) run();
}

/** A clock the test moves by hand: the next animation frame and the timer run only when told. */
function manualClock() {
	let frames = new Map<number, () => void>();
	let timers = new Map<number, () => void>();
	let next = 0;
	let clock: FrameClock = {
		frame: run => {
			let id = ++next;
			frames.set(id, run);
			return () => frames.delete(id);
		},
		after: run => {
			let id = ++next;
			timers.set(id, run);
			return () => timers.delete(id);
		},
	};
	return {
		clock,
		frame: () => fire(frames),
		timer: () => fire(timers),
		pending: () => frames.size + timers.size,
	};
}

describe("FrameBatch", () => {
	test("frames that arrive between two animation frames are applied together, in order, at the next", () => {
		let time = manualClock();
		let batch = new FrameBatch(time.clock);
		let applied: string[] = [];
		batch.later(() => applied.push("a"));
		batch.later(() => applied.push("b"));
		batch.later(() => applied.push("c"));
		expect(applied).toEqual([]);
		time.frame();
		expect(applied).toEqual(["a", "b", "c"]);
		expect(time.pending()).toBe(0);
	});

	test("anything applied at once first applies what waits", () => {
		let time = manualClock();
		let batch = new FrameBatch(time.clock);
		let applied: string[] = [];
		batch.later(() => applied.push("delta 1"));
		batch.later(() => applied.push("delta 2"));
		batch.now(() => applied.push("history"));
		expect(applied).toEqual(["delta 1", "delta 2", "history"]);
		// Nothing is left for the frame or the timer to apply again.
		expect(time.pending()).toBe(0);
		batch.now(() => applied.push("turn end"));
		expect(applied).toEqual(["delta 1", "delta 2", "history", "turn end"]);
	});

	test("in a hidden tab, where animation frames never run, the timer applies what waits", () => {
		let time = manualClock();
		let batch = new FrameBatch(time.clock);
		let applied: string[] = [];
		batch.later(() => applied.push("a"));
		time.timer();
		expect(applied).toEqual(["a"]);
		expect(time.pending()).toBe(0);
		batch.later(() => applied.push("b"));
		time.timer();
		expect(applied).toEqual(["a", "b"]);
	});

	test("the batch never holds more than its limit", () => {
		let time = manualClock();
		let batch = new FrameBatch(time.clock, 3);
		let applied: number[] = [];
		batch.later(() => applied.push(1));
		batch.later(() => applied.push(2));
		expect(applied).toEqual([]);
		batch.later(() => applied.push(3));
		expect(applied).toEqual([1, 2, 3]);
		expect(time.pending()).toBe(0);
	});

	test("flushing applies what waits and leaves nothing scheduled", () => {
		let time = manualClock();
		let batch = new FrameBatch(time.clock);
		let applied: string[] = [];
		batch.later(() => applied.push("a"));
		batch.flush();
		expect(applied).toEqual(["a"]);
		expect(time.pending()).toBe(0);
		batch.flush();
		expect(applied).toEqual(["a"]);
	});

	test("over any interleaving, every frame is applied once, in arrival order, and the batch stays bounded", () => {
		let limit = 4;
		for (let seed = 1; seed <= 200; seed++) {
			let random = mulberry32(seed);
			let time = manualClock();
			let batch = new FrameBatch(time.clock, limit);
			let applied: number[] = [];
			let arrived = 0;
			let held = 0;
			for (let step = 0; step < 300; step++) {
				let roll = random();
				if (roll < 0.55) {
					let frame = ++arrived;
					batch.later(() => {
						applied.push(frame);
						held--;
					});
					held++;
				} else if (roll < 0.65) {
					let frame = ++arrived;
					batch.now(() => applied.push(frame));
				} else if (roll < 0.8) time.frame();
				else if (roll < 0.95) time.timer();
				else batch.flush();
				expect(held).toBeLessThan(limit);
				expect(applied).toEqual(Array.from({ length: applied.length }, (_, index) => index + 1));
			}
			// Whatever still waits is applied by the timer even if no animation frame ever runs.
			time.timer();
			expect(applied).toEqual(Array.from({ length: arrived }, (_, index) => index + 1));
			expect(time.pending()).toBe(0);
		}
	});
});

function mulberry32(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}
