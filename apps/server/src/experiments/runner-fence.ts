import type { EarlierRunner } from "../storage/model";

/** How soon a waking runner asks again while an earlier runner of its key is still live. */
export const LIVE_RUNNER_RETRY_MS = 5_000;
/** How soon a waking runner asks again while an earlier runner's App tokens aren't known ended. */
export const TOKENS_RETRY_MS = 5_000;

/** Whether a waking runner may give its guest the network, and if not, what it waits for. */
export type RunnerFence =
	| { open: true }
	| {
		open: false;
		/**
		 * `earlier-runner-live`: an earlier runner of the same key isn't spent yet, so what it was handed
		 * may still be live. `earlier-runner-tokens`: an earlier runner may still hold a GitHub App token
		 * that no writer has recorded ended; when no writer that knows its tokens is left, it never will
		 * be, and the waking runner boots its disk instead of resuming memory.
		 */
		waiting: "earlier-runner-live" | "earlier-runner-tokens";
		/** The earlier runner it waits for. */
		runner: string;
		/** When to ask again. */
		retryAfterMs: number;
	};

/**
 * Whether a waking runner's guest, which may hold credentials of earlier runners of its key in its
 * restored memory, may have the network. Only when every earlier runner is spent (so every
 * credential Chopin's issuers handed it has ended, and a use of one is refused) and, for the GitHub
 * App tokens GitHub itself honours, either a writer recorded them ended (`tokensEnded`, which only
 * the writer that leased the runner writes), or this writer leased that runner (`fencing` equals the
 * one it was leased under: an identifier, never a time comparison) and has every token it handed it
 * confirmed revoked or past its lifetime by elapsed time (`settled`). No clock decides.
 */
export function runnerFence(
	earlier: readonly EarlierRunner[],
	writer: { fencing: number; settled(machineId: string): boolean },
): RunnerFence {
	for (let runner of earlier) {
		if (!runner.spent) {
			return {
				open: false,
				waiting: "earlier-runner-live",
				runner: runner.id,
				retryAfterMs: LIVE_RUNNER_RETRY_MS,
			};
		}
	}
	for (let runner of earlier) {
		if (runner.tokensEnded) continue;
		if (runner.leaseFencing === writer.fencing && writer.settled(runner.id)) continue;
		return {
			open: false,
			waiting: "earlier-runner-tokens",
			runner: runner.id,
			retryAfterMs: TOKENS_RETRY_MS,
		};
	}
	return { open: true };
}
