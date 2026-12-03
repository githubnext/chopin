import { useLayoutEffect, useMemo, useReducer, useRef } from "react";

import type { WorkPhase } from "./model";

/**
 * chopin's working row says what its turn is doing, and a turn reports a new thing at every step:
 * in a burst of quick tool calls a call runs, ends and the next one runs every few milliseconds.
 * Drawn as reported, the row's words changed at every call, each change fading the new words in
 * again, so the row flashed for as long as the burst lasted. What the row says is settled here
 * instead, and the scribble beside it with it, since the scribble is drawn for every phase but a
 * wait on a person:
 *
 * - A turn's first phase is said at once, a turn following another directly included.
 * - Words once said stay for `WORK_DWELL_MS`, so they change at a rate a person can read.
 * - Saying that nothing runs (`Reviewing the next step`) waits until the turn has sat between
 *   steps for `WORK_HOLD_MS`: the gaps inside a burst are shorter, so a burst reads as one stretch
 *   of work.
 * - A wait on a person is said at once, as is work starting again after it: the person has
 *   something to do, and the scribble is drawn exactly while the turn is busy. A wait blocks on a
 *   person, so it does not come and go inside a burst.
 * - The turn ending, failing, being stopped or losing its connection says nothing more at once.
 *
 * Only what is drawn waits; what the turn did is never held back from the list of its calls.
 */

/** How long the turn must have sat between steps before the row says it is reviewing. */
export const WORK_HOLD_MS = 600;
/** How long the row's words stay once said before others take their place. */
export const WORK_DWELL_MS = 1_200;

/** The one phase that draws no scribble: the turn waits on a person's answer. */
function spinning(phase: WorkPhase): boolean {
	return phase !== "Waiting for an answer";
}

/** What the active turn reports: which turn, and what it is doing. */
export type WorkReport = { turn: string; phase: WorkPhase };

/**
 * What the row has said of `turn` and what the turn last reported: `shown` since `shownAt`, and
 * `latest` reported continuously since `latestAt`. Times are any one monotonic clock, in ms.
 */
export type SteadyWork = {
	turn: string;
	shown: WorkPhase;
	shownAt: number;
	latest: WorkPhase;
	latestAt: number;
};

/**
 * The row once the active turn reports `report` at `now`: `undefined` while no turn is active.
 * `wake` is when it should be asked again, with whatever the turn reports then, for words still
 * waiting to be said; it is always later than `now`.
 */
export function settleWork(
	state: SteadyWork | undefined,
	report: WorkReport | undefined,
	now: number,
): { state: SteadyWork | undefined; wake?: number } {
	if (report === undefined) return { state: undefined };
	let { phase, turn } = report;
	if (state?.turn !== turn) {
		return { state: { turn, shown: phase, shownAt: now, latest: phase, latestAt: now } };
	}
	let latestAt = phase === state.latest ? state.latestAt : now;
	let kept = phase === state.latest ? state : { ...state, latest: phase, latestAt };
	if (phase === state.shown) return { state: kept };
	let due = spinning(state.shown) !== spinning(phase)
		? now
		: Math.max(
			state.shownAt + WORK_DWELL_MS,
			phase === "Reviewing the next step" ? latestAt + WORK_HOLD_MS : now,
		);
	if (now >= due) return { state: { turn, shown: phase, shownAt: now, latest: phase, latestAt } };
	return { state: kept, wake: due };
}

/** What the row says, and whether it was said in this very render rather than earlier. */
export type ShownWork = { phase: WorkPhase; fresh: boolean };

/**
 * `report` as the row says it (see `settleWork`), asked again by itself when words wait to be
 * said. `fresh` lets words said earlier be drawn again without being brought in again, as when the
 * turn's row moves from its placeholder to the message holding its first call. What it settled is
 * kept as it is committed, so a render React throws away changes nothing.
 */
export function useSteadyWork(report: WorkReport | undefined): ShownWork | undefined {
	let kept = useRef<SteadyWork | undefined>(undefined);
	let [, ask] = useReducer((count: number) => count + 1, 0);
	let now = performance.now();
	let { state, wake } = settleWork(kept.current, report, now);
	useLayoutEffect(() => {
		kept.current = state;
		if (wake === undefined) return;
		let timer = setTimeout(ask, Math.max(0, wake - performance.now()));
		return () => clearTimeout(timer);
	});
	let shown = state?.shown;
	let fresh = state?.shownAt === now;
	return useMemo(() => shown && { phase: shown, fresh }, [shown, fresh]);
}

/**
 * Since when each of `running` (calls' ids) has been seen running, kept by whatever stays drawn
 * while the calls' own lines come and go, as the list of them is folded and opened again.
 */
export function useCallStarts(running: readonly string[]): ReadonlyMap<string, number> {
	let kept = useRef<ReadonlyMap<string, number>>(new Map());
	let now = performance.now();
	let starts = new Map(running.map(id => [id, kept.current.get(id) ?? now]));
	useLayoutEffect(() => {
		kept.current = starts;
	});
	return starts;
}

/**
 * Whether a call's own line draws it running: only once it has run for `WORK_HOLD_MS` since
 * `since`, so a quick call is drawn straight as what it came to. `wake` is when that changes.
 */
export function runningDrawn(
	since: number | undefined,
	now: number,
): { drawn: boolean; wake?: number } {
	if (since === undefined) return { drawn: false };
	let due = since + WORK_HOLD_MS;
	return now >= due ? { drawn: true } : { drawn: false, wake: due };
}

/** Whether a call seen running since `since` (see `useCallStarts`) is drawn running. */
export function useRunningDrawn(since: number | undefined): boolean {
	let [, ask] = useReducer((count: number) => count + 1, 0);
	let { drawn, wake } = runningDrawn(since, performance.now());
	useLayoutEffect(() => {
		if (wake === undefined) return;
		let timer = setTimeout(ask, Math.max(0, wake - performance.now()));
		return () => clearTimeout(timer);
	});
	return drawn;
}
