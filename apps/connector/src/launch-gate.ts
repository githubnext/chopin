import { availableParallelism } from "node:os";

/**
 * How many Planners boot at once on this machine. A boot holds a slot from the moment its launch
 * begins (its disk made, its sandbox started, its repository cloned) until its workload starts, or
 * it fails. A launch that finds every slot held waits, in the order they asked. A slot that frees is
 * handed on at once, so no launch waits while one is free, and none is refused.
 */
export type LaunchGate = {
	/**
	 * Waits for a slot; resolves with its release, which may be called more than once. Rejects
	 * with the signal's reason if it ends first, and holds nothing then.
	 */
	acquire(signal?: AbortSignal): Promise<() => void>;
	/** Slots held, and launches waiting. */
	counts(): { held: number; waiting: number };
};

/** Half the machine's processors, at least 2 and at most 8: one boot keeps a processor busy. */
export function startCap(processors = availableParallelism()) {
	return Math.min(8, Math.max(2, Math.floor(processors / 2)));
}

export function launchGate(cap = startCap()): LaunchGate {
	type Waiter = { grant(release: () => void): void };
	let held = 0;
	let waiting: Waiter[] = [];
	let slot = () => {
		held++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			held--;
			hand();
		};
	};
	let hand = () => {
		while (held < cap) {
			let next = waiting.shift();
			if (!next) return;
			next.grant(slot());
		}
	};
	return {
		acquire(signal) {
			if (signal?.aborted) return Promise.reject(signal.reason);
			// Nobody waits while a slot is free.
			if (held < cap) return Promise.resolve(slot());
			return new Promise((resolve, reject) => {
				let waiter: Waiter = {
					grant(release) {
						signal?.removeEventListener("abort", abort);
						resolve(release);
					},
				};
				let abort = () => {
					let at = waiting.indexOf(waiter);
					if (at >= 0) waiting.splice(at, 1);
					reject(signal!.reason);
				};
				signal?.addEventListener("abort", abort, { once: true });
				waiting.push(waiter);
			});
		},
		counts: () => ({ held, waiting: waiting.length }),
	};
}
