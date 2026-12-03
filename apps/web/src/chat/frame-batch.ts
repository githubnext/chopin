/**
 * Live Chat frames gathered into one update per animation frame. A Planner can send a streamed
 * token or a tool call's report many times between two paints, and each, applied as it came, drew
 * Chat again. A frame is queued (`later`) and the queue is applied in order at the next animation
 * frame, so the screen gets one update per paint however fast frames come.
 *
 * Anything that is not queued is applied with `now`, which applies the queue first, so every
 * reducer takes its frames in the order they arrived. A hidden tab runs no animation frame, so a
 * timer applies the queue too (a browser runs it about once a second there), and a queue that
 * reaches its limit is applied at once.
 */

export type FrameClock = {
	/** Runs `run` before the next paint; returns what cancels it. */
	frame(run: () => void): () => void;
	/** Runs `run` after `ms`, also in a hidden tab; returns what cancels it. */
	after(run: () => void, ms: number): () => void;
};

/** The most frames a batch holds: one more is applied with them at once. */
export const BATCH_LIMIT = 256;

/** How long a batch waits when no animation frame comes, as in a hidden tab. */
export const BATCH_WAIT_MS = 100;

let browserClock: FrameClock = {
	frame: run => {
		let id = requestAnimationFrame(run);
		return () => cancelAnimationFrame(id);
	},
	after: (run, ms) => {
		let id = setTimeout(run, ms);
		return () => clearTimeout(id);
	},
};

export class FrameBatch {
	#clock: FrameClock;
	#limit: number;
	#queue: (() => void)[] = [];
	#cancel: (() => void)[] = [];

	constructor(clock: FrameClock = browserClock, limit = BATCH_LIMIT) {
		this.#clock = clock;
		this.#limit = limit;
	}

	/** Applies `apply` with the next batch. */
	later(apply: () => void): void {
		this.#queue.push(apply);
		if (this.#queue.length >= this.#limit) {
			this.flush();
		} else if (this.#queue.length === 1) {
			let flush = () => this.flush();
			this.#cancel = [this.#clock.frame(flush), this.#clock.after(flush, BATCH_WAIT_MS)];
		}
	}

	/** Applies what waits, then `apply`. */
	now(apply: () => void): void {
		this.flush();
		apply();
	}

	/** Applies what waits. */
	flush(): void {
		for (let cancel of this.#cancel) cancel();
		this.#cancel = [];
		let queue = this.#queue;
		this.#queue = [];
		for (let apply of queue) apply();
	}
}
