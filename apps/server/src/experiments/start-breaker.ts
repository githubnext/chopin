/**
 * The pool's start breaker, as one pure state machine: `step(state, event, now)`. A failure every VM
 * shares (one image, one bad setting) can't be fixed by a fresh VM, only made more of, so once
 * Planners keep failing to start on fresh runners, the pool stops giving Planners runners for a
 * while and then tries one. The routes feed it what happens and read `leasable` and `view`.
 */

/**
 * How many Planners in a row must fail to start, each on a runner of its own for a document of its
 * own, with none attaching anywhere between, before the breaker opens.
 */
export const POOL_START_BREAKER_MISSES = 3;
/** How long the breaker first waits, once open, before it tries one Planner again. */
export const POOL_START_BREAKER_BACKOFF_MS = 5 * 60_000;
/** The longest it waits between tries, the wait doubling after each try that fails too. */
export const POOL_START_BREAKER_MAX_BACKOFF_MS = 60 * 60_000;

export type StartBreaker =
	| {
		/** Planners start on the pool: a Planner may take a runner. */
		phase: "closed";
		/** The documents and runners of the Planners that failed in a row since one last attached. */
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
	};

export type StartBreakerEvent =
	/** A Planner didn't start on its runner: its deadline passed, or its backend exited first. */
	| { type: "miss"; document: string; machine: string }
	/** A Planner attached on the pool. */
	| { type: "attach" }
	/** The clock, read: an open breaker whose wait is up turns half-open. */
	| { type: "probe-due" }
	/** A Planner took a runner while the breaker is half-open: it is the breaker's one try. */
	| { type: "try"; document: string }
	/** An operator closes it. */
	| { type: "reset" };

/** What a step did that the routes tell: the breaker opened (again), or closed. */
export type StartBreakerChange = "opened" | "reopened" | "closed" | "half-open";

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
			if (state.phase !== "open" || now < state.retryAt) return { state };
			return { state: { ...state, phase: "half-open" }, change: "half-open" };
		case "try":
			if (state.phase !== "half-open" || state.probe !== undefined) return { state };
			return { state: { ...state, probe: event.document } };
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
			let documents = [...new Set([...state.documents, event.document])];
			let machines = [...new Set([...state.machines, event.machine])];
			if (
				documents.length < POOL_START_BREAKER_MISSES || machines.length < POOL_START_BREAKER_MISSES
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

/**
 * Whether a document's Planner may take a runner now: always while closed; never while open;
 * once half-open, only the one Planner that is its try (the first to take a runner then).
 */
export function leasable(state: StartBreaker, document: string): boolean {
	if (state.phase === "closed") return true;
	if (state.phase === "open") return false;
	return state.probe === undefined || state.probe === document;
}

/** The breaker as the pool's demand and the Machines page tell it. */
export function view(state: StartBreaker) {
	if (state.phase === "closed") return { state: "closed" as const };
	return {
		state: state.phase,
		openedAt: new Date(state.openedAt).toISOString(),
		retryAt: new Date(state.retryAt).toISOString(),
		...(state.probe ? { probing: true as const } : {}),
	};
}
