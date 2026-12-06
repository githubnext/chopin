import { TOKEN_CLOCK_MARGIN_MS } from "./issued-tokens";

import type { EarlierRunner } from "../storage/model";

/**
 * How long after an earlier runner's spend every GitHub App token it was handed has surely
 * expired, on the database's clock: GitHub's hour, and a margin for GitHub's clock running ahead.
 */
export const RUNNER_TOKEN_WAIT_MS = 60 * 60_000 + TOKEN_CLOCK_MARGIN_MS;
/** How soon a waking runner asks again while an earlier runner of its key is still live. */
export const LIVE_RUNNER_RETRY_MS = 5_000;

/** Whether a waking runner may give its guest the network, and if not, what it waits for. */
export type RunnerFence =
	| { open: true }
	| {
		open: false;
		/**
		 * `earlier-runner-live`: an earlier runner of the same key isn't spent yet, so what it was handed
		 * may still be live. `earlier-runner-tokens`: an earlier runner may still hold a GitHub App token
		 * this process can't vouch for (another process minted it, or its revocation isn't confirmed)
		 * until `waitMs` has passed.
		 */
		waiting: "earlier-runner-live" | "earlier-runner-tokens";
		/** The earlier runner it waits for. */
		runner: string;
		/** How long the wait has left, when it is known: until the earlier runner's tokens expire. */
		waitMs?: number;
		/** When to ask again. */
		retryAfterMs: number;
	};

/**
 * Whether a waking runner's guest, which may hold credentials of earlier runners of its key in its
 * restored memory, may have the network: only when every earlier runner is spent (so every
 * credential Chopin's issuers handed it has ended, and a use of one is refused) and, for the GitHub
 * App tokens GitHub itself honours, either this writer process leased that runner (`fencing` equals
 * the one it was leased under, never a time comparison) and has confirmed or seen expired each token
 * it handed it (`settled`), or `RUNNER_TOKEN_WAIT_MS` has passed since its spend on the database's
 * clock. The longest wait is reported.
 */
export function runnerFence(
	earlier: readonly EarlierRunner[],
	writer: { fencing: number; settled(machineId: string): boolean },
): RunnerFence {
	let longest: Extract<RunnerFence, { open: false }> | undefined;
	for (let runner of earlier) {
		if (!runner.spent) {
			return {
				open: false,
				waiting: "earlier-runner-live",
				runner: runner.id,
				retryAfterMs: LIVE_RUNNER_RETRY_MS,
			};
		}
		if (runner.leaseFencing === writer.fencing && writer.settled(runner.id)) continue;
		let waitMs = runner.waitLeftMs ?? RUNNER_TOKEN_WAIT_MS;
		if (waitMs <= 0) continue;
		if (!longest || waitMs > (longest.waitMs ?? 0)) {
			longest = {
				open: false,
				waiting: "earlier-runner-tokens",
				runner: runner.id,
				waitMs,
				retryAfterMs: Math.min(waitMs, 30_000),
			};
		}
	}
	return longest ?? { open: true };
}
