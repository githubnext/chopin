/** How far the runner a document's next launch will use has come (§23 "The runner's phase"); "none" when absent. */
export type RunnerPhase = "none" | "waiting" | "starting" | "connecting" | "ready";

/**
 * The phase runnerStatus reports, from what it reads:
 * - `open`: the document has an OPEN runner (leased to it, not spent, not closing);
 * - `started`: a launch of the document has started there (its Planner attached, or a run started);
 * - `connected`: that runner's connector is connected;
 * - `place`: the document's 0-based place among the documents waiting for a runner of its OS, or -1 when it doesn't wait;
 * - `coming`: the VMs of its OS coming for the line: paired and not yet connected, plus connected fresh spares not
 *   yet leased.
 */
export function runnerPhase(
	open: boolean,
	started: boolean,
	connected: boolean,
	place: number,
	coming: number,
): RunnerPhase {
	if (open) {
		if (started) return "ready";
		if (connected) return "connecting";
		return "starting";
	}
	if (place < 0) return "none";
	if (place < coming) return "starting";
	return "waiting";
}

/** The position runnerStatus reports beside `waiting`: the document's place in its OS's line, from 1. */
export function runnerPosition(phase: RunnerPhase, place: number): number {
	if (phase === "waiting") return place + 1;
	return 0;
}
