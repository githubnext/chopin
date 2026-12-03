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
 * - The phase the turn starts in is said at once.
 * - Words once said stay for `WORK_DWELL_MS`, so they change at a rate a person can read and a
 *   scribble once drawn is drawn for at least that long.
 * - Saying that nothing runs (`Reviewing the next step`) or that the turn waits on a person (the
 *   scribble giving way to a decision) waits until the turn has done so for `WORK_HOLD_MS`: the gaps
 *   inside a burst are shorter, so a burst reads as one stretch of work.
 * - Work starting again after a wait on a person is said at once: the scribble returns as soon as
 *   the turn is busy again.
 * - The turn ending, failing, being stopped or losing its connection says nothing more at once.
 *
 * Only what is drawn waits; what the turn did is never held back from the list of its calls.
 */

/** How long the turn must have had nothing running, or waited on a person, before the row says so. */
export const WORK_HOLD_MS = 600;
/** How long the row's words, and its scribble, stay once said before others take their place. */
export const WORK_DWELL_MS = 1_200;

/** The one phase that draws no scribble: the turn waits on a person's answer. */
function spinning(phase: WorkPhase): boolean {
	return phase !== "Waiting for an answer";
}

/** Phases that say the turn's work has paused: they are said only once the pause has lasted. */
function paused(phase: WorkPhase): boolean {
	return phase === "Reviewing the next step" || !spinning(phase);
}

/**
 * What the row has said and what the turn last reported: `shown` since `shownAt`, and `latest`
 * reported continuously since `latestAt`. Times are any one monotonic clock, in milliseconds.
 */
export type SteadyWork = {
	shown: WorkPhase;
	shownAt: number;
	latest: WorkPhase;
	latestAt: number;
};

/**
 * The row once the turn reports `phase` at `now`: `undefined` while no turn is active. `wake` is
 * when it should be asked again, with whatever the turn reports then, for words still waiting to be
 * said; it is always later than `now`.
 */
export function settleWork(
	state: SteadyWork | undefined,
	phase: WorkPhase | undefined,
	now: number,
): { state: SteadyWork | undefined; wake?: number } {
	if (phase === undefined) return { state: undefined };
	if (state === undefined) {
		return { state: { shown: phase, shownAt: now, latest: phase, latestAt: now } };
	}
	let latestAt = phase === state.latest ? state.latestAt : now;
	let kept = phase === state.latest
		? state
		: { shown: state.shown, shownAt: state.shownAt, latest: phase, latestAt };
	if (phase === state.shown) return { state: kept };
	let due = !spinning(state.shown) && spinning(phase)
		? now
		: Math.max(state.shownAt + WORK_DWELL_MS, paused(phase) ? latestAt + WORK_HOLD_MS : now);
	if (now >= due) return { state: { shown: phase, shownAt: now, latest: phase, latestAt } };
	return { state: kept, wake: due };
}

/** What the row says, and whether it was said in this very render rather than earlier. */
export type ShownWork = { phase: WorkPhase; fresh: boolean };

/**
 * `phase` as the row says it (see `settleWork`), asked again by itself when words wait to be said.
 * `fresh` lets words said earlier be drawn again without being brought in again, as when the turn's
 * row moves from its placeholder to the message holding its first call. What it settled is kept as
 * it is committed, so a render React throws away changes nothing.
 */
export function useSteadyWork(phase: WorkPhase | undefined): ShownWork | undefined {
	let kept = useRef<SteadyWork | undefined>(undefined);
	let [, ask] = useReducer((count: number) => count + 1, 0);
	let now = performance.now();
	let { state, wake } = settleWork(kept.current, phase, now);
	useLayoutEffect(() => {
		kept.current = state;
		if (wake === undefined) return;
		let timer = setTimeout(ask, wake - now);
		return () => clearTimeout(timer);
	});
	let shown = state?.shown;
	let fresh = state?.shownAt === now;
	return useMemo(() => shown && { phase: shown, fresh }, [shown, fresh]);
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

/** `running` as a call's line draws it (see `runningDrawn`). */
export function useRunningDrawn(running: boolean): boolean {
	let since = useRef<number | undefined>(undefined);
	let [, ask] = useReducer((count: number) => count + 1, 0);
	let now = performance.now();
	let started = running ? since.current ?? now : undefined;
	let { drawn, wake } = runningDrawn(started, now);
	useLayoutEffect(() => {
		since.current = started;
		if (wake === undefined) return;
		let timer = setTimeout(ask, wake - now);
		return () => clearTimeout(timer);
	});
	return drawn;
}
