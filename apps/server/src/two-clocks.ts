/**
 * A moment read on a wall clock and on the monotonic clock (`performance.now()`) at once, so a time
 * limit counted from it holds on both: setting the wall clock back doesn't stretch it, and time this
 * process spent suspended, which the monotonic clock doesn't count, doesn't stretch it either.
 */
export class TwoClockMoment {
	/** When it was, by the monotonic clock. */
	readonly steady: number;
	readonly #wall: number;
	readonly #clock: () => number;

	/** Now, by `clock` and by the monotonic clock. */
	constructor(clock: () => number = Date.now) {
		this.#clock = clock;
		this.#wall = clock();
		this.steady = performance.now();
	}

	/** How much of `ms` from this moment is left, by whichever clock has less: zero or less once past. */
	left(ms: number): number {
		return Math.min(this.#wall + ms - this.#clock(), this.steady + ms - performance.now());
	}
}
