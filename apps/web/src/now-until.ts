import { useEffect, useReducer } from "react";

/** The longest a timer waits, as browsers count it: a later time is reached in steps. */
const LONGEST_MS = 2 ** 31 - 1;

/**
 * The time now, in milliseconds since the epoch, read again as `at` comes: what waits on that time
 * (a Retry held until a provider's wait ends) shows as it does then without anything else changing.
 */
export function useNowUntil(at: number | undefined): number {
	let [, tick] = useReducer((count: number) => count + 1, 0);
	let now = Date.now();
	let waiting = at !== undefined && now < at;
	useEffect(() => {
		if (!waiting || at === undefined) return;
		return wake(at, tick);
	}, [at, waiting]);
	return now;
}

/**
 * Calls `tick` once `at` has come, by `clock`: at once when it already has, as when it came between
 * a render and its effect, else when a timer reaches it, in steps no longer than a timer waits.
 * Returns what stops the wait.
 */
export function wake(at: number, tick: () => void, clock: () => number = Date.now): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let check = () => {
		let left = at - clock();
		if (left <= 0) tick();
		else timer = setTimeout(check, Math.min(left + 1, LONGEST_MS));
	};
	check();
	return () => clearTimeout(timer);
}
