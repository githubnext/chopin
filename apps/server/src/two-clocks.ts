/**
 * A moment read on a wall clock and on the monotonic clock (`performance.now()`) at once, so a time
 * limit counted from it holds on both: setting the wall clock back doesn't stretch it, and time this
 * process spent suspended, which the monotonic clock doesn't count, doesn't stretch it either.
 *
 * The wall clock is read first when the moment is taken and last when time left is asked, so a
 * suspend between the two readings, which the monotonic clock never counts, is counted by the wall
 * clock either way.
 */
export class TwoClockMoment {
	/** When it was, by the monotonic clock. */
	readonly steady: number;
	/**
	 * When it was, by the wall clock: what a deadline reckoned on the wall clock is counted from, so
	 * that the two are one reading.
	 */
	readonly wall: number;
	readonly #clock: () => number;
	readonly #monotonic: () => number;

	/**
	 * Now, by `clock` and by `monotonic`, this process's monotonic clock in milliseconds:
	 * `performance.now()` unless a test gives another.
	 */
	constructor(clock: () => number = Date.now, monotonic: () => number = () => performance.now()) {
		this.#clock = clock;
		this.#monotonic = monotonic;
		this.wall = clock();
		this.steady = monotonic();
	}

	/** How much of `ms` from this moment is left, by whichever clock has less: zero or less once past. */
	left(ms: number): number {
		let steady = this.steady + ms - this.#monotonic();
		return Math.min(this.wall + ms - this.#clock(), steady);
	}
}
