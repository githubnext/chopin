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
	useEffect(() => {
		if (at === undefined) return;
		let left = at - Date.now();
		if (left < 0) return;
		let timer = setTimeout(tick, Math.min(left + 1, LONGEST_MS));
		return () => clearTimeout(timer);
	}, [at, now]);
	return now;
}
