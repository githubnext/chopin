import { POOL_RUNNER_START_DEADLINE_MS } from "./runner-machine";

/**
 * The pool's start breaker, as one pure state machine: `step(state, event, now)`. A failure every VM
 * shares (one image, one bad setting) can't be fixed by a fresh VM, only made more of, so once
 * Planners keep failing to start on fresh runners, the pool stops giving Planners runners for a
 * while and then tries one. The routes feed it what happens and read `leasable` and `view`.
 */

/**
 * How many runners in a row Planners must fail to start on, with none attaching anywhere between,
 * before the breaker opens: each a runner of its own, for at least
 * `POOL_START_BREAKER_DOCUMENTS` documents.
 */
export const POOL_START_BREAKER_MISSES = 3;
/**
 * How many documents those misses must span: one document failing alone, however often, is its own
 * fault, which its 2-miss stall bounds, and never holds anyone else back.
 */
export const POOL_START_BREAKER_DOCUMENTS = 2;
/** How long the breaker first waits, once open, before it tries one Planner again. */
export const POOL_START_BREAKER_BACKOFF_MS = 5 * 60_000;
/** The longest it waits between tries, the wait doubling after each try that fails too. */
export const POOL_START_BREAKER_MAX_BACKOFF_MS = 60 * 60_000;
/**
 * How long a try may take before it is given up: past its runner's own start deadline, by when a
 * try that neither attached nor missed has ended some other way.
 */
export const POOL_START_BREAKER_TRY_MS = POOL_RUNNER_START_DEADLINE_MS + 60_000;

export type StartBreaker =
	| {
		/** Planners start on the pool: a Planner may take a runner. */
		phase: "closed";
		/**
		 * The documents and runners of the Planners that failed in a row since one last attached,
		 * each held only up to the count that opens the breaker.
		 */
		documents: readonly string[];
		machines: readonly string[];
	}
	| {
		/** No Planner takes a runner until `retryAt`; then one tries (`half-open`). */
		phase: "open" | "half-open";
		openedAt: number;
		retryAt: number;
		/** How long it waited this time, which a try that fails doubles. */
		backoffMs: number;
		/** The document whose Planner is the half-open breaker's one try, once one took a runner. */
		probe?: string;
		/** When that try took its runner. */
		probeAt?: number;
	};

export type StartBreakerEvent =
	/** A Planner didn't start on its runner: its deadline passed, or its backend exited first. */
	| { type: "miss"; document: string; machine: string }
	/** A Planner attached on the pool. */
	| { type: "attach" }
	/**
	 * The clock, read: an open breaker whose wait is up turns half-open, and a try that has taken
	 * longer than `POOL_START_BREAKER_TRY_MS` is given up (`probe-ended`).
	 */
	| { type: "probe-due" }
	/** A Planner took a runner while the breaker is half-open: it is the breaker's one try. */
	| { type: "try"; document: string }
	/**
	 * A document's Planner left its runner without attaching or missing (its runner was lost, its
	 * document closed or moved to another OS): if it was the try, the try is given up and the
	 * breaker waits again, as long as last time, before the next.
	 */
	| { type: "probe-ended"; document: string }
	/**
	 * The try's Planner waits for its person to sign in to Chopin again, which says nothing of the
	 * pool's machines: it is no longer the try, and the next Planner to take a runner is, the breaker
	 * still half-open.
	 */
	| { type: "probe-refused"; document: string }
	/** An operator closes it. */
	| { type: "reset" };

/**
 * What a step did that the routes tell: the breaker opened, opened again as its try failed
 * (`reopened`) or was given up (`rearmed`), closed, turned half-open (one Planner may try), or
 * took its try (the rest stay held back).
 */
export type StartBreakerChange =
	| "opened"
	| "reopened"
	| "rearmed"
	| "closed"
	| "half-open"
	| "trying";

export const CLOSED: StartBreaker = { phase: "closed", documents: [], machines: [] };

export function step(
	state: StartBreaker,
	event: StartBreakerEvent,
	now: number,
): { state: StartBreaker; change?: StartBreakerChange } {
	switch (event.type) {
		case "attach":
		case "reset":
			return state.phase === "closed" && !state.documents.length
				? { state }
				: { state: CLOSED, ...(state.phase === "closed" ? {} : { change: "closed" as const }) };
		case "probe-due":
			if (state.phase === "half-open" && state.probe !== undefined) {
				return now - state.probeAt! >= POOL_START_BREAKER_TRY_MS
					? { state: rearmed(state, now), change: "rearmed" }
					: { state };
			}
			if (state.phase !== "open" || now < state.retryAt) return { state };
			return { state: { ...state, phase: "half-open" }, change: "half-open" };
		case "try":
			if (state.phase !== "half-open" || state.probe !== undefined) return { state };
			return { state: { ...state, probe: event.document, probeAt: now }, change: "trying" };
		case "probe-ended":
			if (state.phase !== "half-open" || state.probe !== event.document) return { state };
			return { state: rearmed(state, now), change: "rearmed" };
		case "probe-refused": {
			if (state.phase !== "half-open" || state.probe !== event.document) return { state };
			let { probe: _probe, probeAt: _probeAt, ...waiting } = state;
			return { state: waiting };
		}
		case "miss": {
			if (state.phase !== "closed") {
				// Only the try failing counts while it is open: it opens again, waiting twice as long.
				if (state.phase !== "half-open" || state.probe !== event.document) return { state };
				let backoffMs = Math.min(state.backoffMs * 2, POOL_START_BREAKER_MAX_BACKOFF_MS);
				return {
					state: { phase: "open", openedAt: state.openedAt, retryAt: now + backoffMs, backoffMs },
					change: "reopened",
				};
			}
			// Each held only up to the count that opens it, so one document failing on runner after
			// runner adds nothing more.
			let documents = counted(state.documents, event.document, POOL_START_BREAKER_DOCUMENTS);
			let machines = counted(state.machines, event.machine, POOL_START_BREAKER_MISSES);
			if (
				documents.length < POOL_START_BREAKER_DOCUMENTS
				|| machines.length < POOL_START_BREAKER_MISSES
			) {
				return { state: { phase: "closed", documents, machines } };
			}
			return {
				state: {
					phase: "open",
					openedAt: now,
					retryAt: now + POOL_START_BREAKER_BACKOFF_MS,
					backoffMs: POOL_START_BREAKER_BACKOFF_MS,
				},
				change: "opened",
			};
		}
	}
}

/** `values` with `value`, if it isn't among them yet and they are fewer than `opens`. */
function counted(values: readonly string[], value: string, opens: number): readonly string[] {
	return values.includes(value) || values.length >= opens ? values : [...values, value];
}

/**
 * A breaker whose try was given up, neither started nor failed: open again, waiting as long as last
 * time, which nothing it learned doubles.
 */
function rearmed(state: StartBreaker & { phase: "open" | "half-open" }, now: number): StartBreaker {
	return {
		phase: "open",
		openedAt: state.openedAt,
		retryAt: now + state.backoffMs,
		backoffMs: state.backoffMs,
	};
}

/**
 * Whether a document's Planner may take a runner now: always while closed; never while open;
 * once half-open, only the one Planner that is its try (the first to take a runner then).
 */
export function leasable(state: StartBreaker, document: string): boolean {
	if (state.phase === "closed") return true;
	if (state.phase === "open") return false;
	return state.probe === undefined || state.probe === document;
}

/**
 * The breaker as the pool's demand and the Runners page tell it. `times` are when it opened and when
 * it tries again as the wall clock reads them, where it was stepped on another clock.
 */
export function view(state: StartBreaker, times?: { openedAt: number; retryAt: number }) {
	if (state.phase === "closed") return { state: "closed" as const };
	let { openedAt, retryAt } = times ?? state;
	return {
		state: state.phase,
		openedAt: new Date(openedAt).toISOString(),
		retryAt: new Date(retryAt).toISOString(),
		...(state.probe ? { probing: true as const } : {}),
	};
}
