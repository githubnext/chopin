import { errorCode, NoAiAccount, type RunAiLaunch, UNANSWERED } from "./machine";
import { renewalDelay, retryDelay } from "./reconnect";
import { ACCESS_ENDED, NO_AI_ACCOUNT, type Told, withdrawn } from "./told-chopin";
import { background, later } from "./background";

/**
 * The most a run's AI launch is renewed before its deadline: Chopin hands a run a launch for some
 * hours, and the run asks for the next one this long before the one it holds ends.
 */
export const AI_RENEW_BEFORE_MS = 30 * 60_000;
/**
 * How soon a renewal that failed for a reason that may pass is tried again, at first, and the
 * soonest any renewal is asked after the last one was answered.
 */
export const AI_RETRY_MS = 30_000;
/** The longest a run waits between renewals that keep failing for a reason that may pass. */
export const AI_RETRY_MAX_MS = 5 * 60_000;
/**
 * How long a launch a renewal replaced stays live: requests the agent sent with it may still be on
 * their way, and the relay sends everything after the swap with the new one.
 */
export const AI_REPLACED_MS = 2 * 60_000;
/**
 * How long the end of a run's AI launch may take before it is left to its deadline, and how long a
 * renewal on its way as the run stops is still waited for, to end the launch it brings back.
 */
export const AI_END_MS = 10_000;

/** Chopin's refusals of a run's launch that no later asking can change: the run itself is over. */
const FINAL = new Set(["launch-ended", "run-unknown", "credential-invalid"]);

export type KeptAiLaunch = {
	/** The launch the run holds now. */
	current(): RunAiLaunch;
	/** Every launch credential and stand-in handed out so far, to mask wherever one is printed. */
	secrets(): string[];
	/**
	 * Stops renewing, then ends every launch still held, and one a renewal on its way brings back
	 * within `AI_END_MS` after, which nothing waits for. Nothing is renewed after it.
	 */
	stop(): Promise<void>;
};

/**
 * Keeps a run's AI launch for as long as the run lasts, however long that is: before each launch's
 * deadline it asks Chopin for the next one with the run's credential (`renew`), hands it to the relay
 * (`replaced`) and ends the one it replaced once requests sent with it have had time to finish. One
 * renewal is asked at a time. A renewal that fails for a reason that may pass is tried again, more
 * slowly each time, past the old deadline too, and never ends the run; so is one Chopin answers
 * with no launch at all, which only the run's first asking takes as Chopin handing out none. One
 * Chopin refuses for good (the run's person has no AI account any more, or the run or its document
 * is over) calls `lost` once with the words the run's end says. Nothing is asked once `stop` was
 * called, and no renewal is asked sooner than `retryMs` after the last was answered, however soon
 * the launch it gave expires.
 *
 * A launch that no longer gives every provider the agent started with is never swapped in, as the
 * agent would lose a provider it relies on: it is ended at once and asked for again. Unless Chopin
 * says it withheld that provider only because it couldn't finish checking the account, the
 * provider is taken as gone (its account withheld or removed): it is still asked for again slowly,
 * as the person may connect it again, and `lost` is called if the launch held now expires first.
 */
export function keepAiLaunch(options: {
	first: RunAiLaunch;
	renew: (signal: AbortSignal) => Promise<RunAiLaunch | undefined>;
	end: (launch: string) => Promise<void>;
	replaced: (next: RunAiLaunch) => void;
	lost: (reason: Told) => void;
	now?: () => number;
	renewBeforeMs?: number;
	retryMs?: number;
	retryMaxMs?: number;
	replacedMs?: number;
	/** The soonest a launch is asked for after a renewal was answered; `retryMs` by default. */
	floorMs?: number;
}): KeptAiLaunch {
	let now = options.now ?? Date.now;
	let renewBefore = options.renewBeforeMs ?? AI_RENEW_BEFORE_MS;
	let retryMs = options.retryMs ?? AI_RETRY_MS;
	let retryMax = options.retryMaxMs ?? AI_RETRY_MAX_MS;
	let replacedMs = options.replacedMs ?? AI_REPLACED_MS;
	let held = options.first;
	/** The providers the agent started with, which every launch swapped in must give again. */
	let spawned = options.first.providers.map(grant => grant.provider);
	let seen = [held.launch, ...held.providers.map(grant => grant.placeholder)];
	let stopped = false;
	/**
	 * Aborted `AI_END_MS` after `stop`: a renewal on its way when the run ends may already have had
	 * Chopin hand out a launch, so its answer is waited for that long and the launch in it ended.
	 */
	let asking = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let renewing: Promise<void> | undefined;
	/** Launches a renewal replaced, each ended once its requests have had time to finish. */
	let retiring = new Map<string, ReturnType<typeof setTimeout>>();
	let failures = 0;
	let end = (launch: string) => options.end(launch).catch(() => {});
	let retire = (launch: string) => {
		let at = later("end a replaced AI launch", replacedMs, () => {
			retiring.delete(launch);
			return end(launch);
		});
		at.unref?.();
		retiring.set(launch, at);
	};
	let wait = (ms: number) => {
		if (stopped) return;
		clearTimeout(timer);
		timer = later("renew a run's AI launch", ms, () => {
			if (renewing) return;
			renewing = (async () => {
				try {
					await renew();
				} finally {
					renewing = undefined;
				}
			})();
			return renewing;
		});
		timer.unref?.();
	};
	/**
	 * Asks for the next launch before the deadline of the one held now, by at most half its life
	 * left, and after a renewal no sooner than `retryMs`.
	 */
	let scheduled = (floor = options.floorMs ?? retryMs) => {
		let left = held.expiresAt - now();
		wait(renewalDelay(left - Math.min(renewBefore, left / 2), floor));
	};
	/** Why the run can't go on past the launch it holds, while every renewal since says so. */
	let doomed: Told | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let again = () => wait(retryDelay(Math.min(retryMs * 2 ** failures++, retryMax)));
	/**
	 * Chopin said, for good, that the run no longer has what its agent started with: it keeps asking
	 * slowly, as the person may connect the account again, and the run ends once the launch it holds
	 * expires unless a renewal gave everything back by then.
	 */
	let loseAtDeadline = (reason: Told) => {
		doomed = reason;
		if (!deadline) {
			deadline = later(
				"end a run whose AI launch lapsed",
				Math.min(Math.max(held.expiresAt - now(), 0), 2 ** 31 - 1),
				() => {
					if (doomed !== undefined && !stopped) {
						stopped = true;
						clearTimeout(timer);
						options.lost(doomed);
					}
				},
			);
			deadline.unref?.();
		}
		again();
	};
	let renew = async () => {
		let next: RunAiLaunch | undefined;
		try {
			next = await options.renew(asking.signal);
		} catch (error) {
			if (stopped) return;
			if (error instanceof NoAiAccount) {
				// Chopin couldn't finish checking the accounts: that passes, so it is asked again.
				if (error.unchecked) again();
				else loseAtDeadline(NO_AI_ACCOUNT);
				return;
			}
			let code = errorCode(error);
			if (code && FINAL.has(code)) {
				stopped = true;
				options.lost(ACCESS_ENDED);
				return;
			}
			again();
			return;
		}
		if (stopped) {
			if (next) background("end an AI launch", end(next.launch));
			return;
		}
		// A Chopin that handed this run a launch and now says it hands out none, as one rolled back
		// mid-run, may hand one out again.
		if (!next) {
			again();
			return;
		}
		let missing = spawned.filter(provider =>
			!next.providers.some(grant => grant.provider === provider)
		);
		if (missing.length) {
			background("end an AI launch", end(next.launch));
			let gone = missing.filter(provider =>
				!next.withheld.some(item => item.provider === provider && UNANSWERED.has(item.reason))
			);
			if (gone.length) {
				loseAtDeadline(withdrawn(gone));
				return;
			}
			again();
			return;
		}
		failures = 0;
		doomed = undefined;
		clearTimeout(deadline);
		deadline = undefined;
		let previous = held;
		held = next;
		seen.push(next.launch, ...next.providers.map(grant => grant.placeholder));
		options.replaced(next);
		retire(previous.launch);
		scheduled();
	};
	scheduled(0);
	return {
		current: () => held,
		secrets: () => [...seen],
		async stop() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(deadline);
			// A renewal answered from now on ends its launch rather than holding it, and one answered
			// before is held already; nothing here waits for it.
			later("stop asking for an AI launch", AI_END_MS, () => asking.abort()).unref?.();
			for (let [launch, at] of retiring) {
				clearTimeout(at);
				background("end an AI launch", end(launch));
			}
			retiring.clear();
			await end(held.launch);
		},
	};
}
