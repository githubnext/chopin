import { delay } from "./reconnect";
import type { PlannerFence } from "./machine";
import { ConnectorError } from "./mcp";

export type { PlannerFence } from "./machine";

/** The shortest and longest wait before Chopin is asked again, whatever it said. */
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

function timedOut() {
	return new ConnectorError(
		"planner-fence-timeout",
		"Chopin didn't let the Planner's machine reach the network in time, as earlier runners of its document haven't ended.",
	);
}

/**
 * Waits until Chopin says a fenced Planner guest may have the network (`ask`, as
 * `askPlannerFence`): asked again after each wait Chopin names, never sooner than 1 s nor later than
 * 60 s, until `until` on `now`'s clock. Each ask has only what is left of that time, and its answer
 * counts only while that time and its caller last: an open that comes late, or once the caller gave
 * up, opens nothing. Still closed, a refusal, or a late answer throws: the guest stays fenced, and its
 * machine is its caller's to stop. `waiting` hears what each "not yet" waits on.
 */
export async function awaitPlannerFence(options: {
	ask: (signal: AbortSignal) => Promise<PlannerFence>;
	/** When to stop asking, on `now`'s clock. */
	until: number;
	signal: AbortSignal;
	waiting?: (code: string) => void;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}) {
	let now = options.now ?? (() => performance.now());
	let sleep = options.sleep ?? delay;
	for (;;) {
		options.signal.throwIfAborted();
		let left = options.until - now();
		if (left <= 0) throw timedOut();
		let deadline = AbortSignal.timeout(left);
		let answer: PlannerFence;
		try {
			answer = await options.ask(AbortSignal.any([options.signal, deadline]));
		} catch (error) {
			options.signal.throwIfAborted();
			if (deadline.aborted) throw timedOut();
			throw error;
		}
		// Only an answer while its caller and its time last counts.
		options.signal.throwIfAborted();
		if (deadline.aborted || now() > options.until) throw timedOut();
		if (answer.open) return;
		options.waiting?.(answer.waiting);
		// Its caller may give up as it hears: its reason, not the wait's end, says why it ended.
		options.signal.throwIfAborted();
		let wait = Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, answer.retryAfterMs));
		if (now() + wait > options.until) throw timedOut();
		await sleep(wait, options.signal);
	}
}
