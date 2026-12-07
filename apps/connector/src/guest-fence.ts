import { delay } from "./reconnect";
import type { PlannerFence } from "./machine";
import { ConnectorError } from "./mcp";

export type { PlannerFence } from "./machine";

/** The shortest and longest wait before Chopin is asked again, whatever it said. */
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/**
 * Waits until Chopin says a fenced Planner guest may have the network (`ask`, as
 * `askPlannerFence`): asked again after each wait Chopin names, never sooner than 1 s nor later than
 * 60 s, until `until` on `now`'s clock. Still closed then, or a refusal, and it throws: the guest stays
 * fenced, and its machine is its caller's to stop. `waiting` hears what each "not yet" waits on.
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
		let answer = await options.ask(options.signal);
		if (answer.open) return;
		options.waiting?.(answer.waiting);
		let wait = Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, answer.retryAfterMs));
		options.signal.throwIfAborted();
		if (now() + wait > options.until) {
			throw new ConnectorError(
				"planner-fence-timeout",
				"Chopin didn't let the Planner's machine reach the network in time, as earlier runners of its document haven't ended.",
			);
		}
		await sleep(wait, options.signal);
	}
}
