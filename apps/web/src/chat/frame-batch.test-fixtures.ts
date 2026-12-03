import type { FrameClock } from "./frame-batch";

/** Runs, and forgets, every callback that is due. */
function fire(pending: Map<number, () => void>) {
	let due = [...pending.values()];
	pending.clear();
	for (let run of due) run();
}

/** A clock a test moves by hand: the next animation frame and the timer run only when told. */
export function manualClock() {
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

/** Numbers from 0 to 1, the same ones for the same seed. */
export function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}
