import { useEffect } from "react";

import type { RefObject } from "react";

/** While the tab is in view, a check runs this long after the last one started. */
export const RECHECK_MS = 60_000;

/**
 * Runs `check` now, then a minute after the last check started while the tab is in view, and at
 * once when the tab comes back into view a minute or more after it. A hidden tab doesn't check.
 * `check` records when it starts in `started`.
 */
export function useRecheck(check: () => void, started: RefObject<number>, active: boolean) {
	useEffect(() => {
		if (!active) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let due = () => {
			clearTimeout(timer);
			if (document.visibilityState !== "visible") return;
			let wait = started.current + RECHECK_MS - Date.now();
			if (wait <= 0) {
				check();
				wait = RECHECK_MS;
			}
			timer = setTimeout(due, wait);
		};
		check();
		timer = setTimeout(due, RECHECK_MS);
		document.addEventListener("visibilitychange", due);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", due);
		};
	}, [active, check, started]);
}
