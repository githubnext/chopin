import { errorCode, NoAiAccount, type RunAiLaunch, UNANSWERED } from "./machine";

/**
 * The most a run's AI launch is renewed before its deadline: Chopin hands a run a launch for some
 * hours, and the run asks for the next one this long before the one it holds ends.
 */
export const AI_RENEW_BEFORE_MS = 30 * 60_000;
/** How soon a renewal that failed for a reason that may pass is tried again, at first. */
export const AI_RETRY_MS = 30_000;
/** The longest a run waits between renewals that keep failing for a reason that may pass. */
export const AI_RETRY_MAX_MS = 5 * 60_000;
/**
 * How long a launch a renewal replaced stays live: requests the agent sent with it may still be on
 * their way, and the relay sends everything after the swap with the new one.
 */
export const AI_REPLACED_MS = 2 * 60_000;

/** Chopin's refusals of a run's launch that no later asking can change: the run itself is over. */
const FINAL = new Set(["launch-ended", "run-unknown", "credential-invalid"]);

/** Said when Chopin stopped giving a run a provider its agent started with. */
function withdrawn(providers: string[]) {
	return `Chopin no longer gives this run ${
		providers.join(" and ")
	}, which its agent started with, `
		+ "so it stopped. Connect the account again, then start it again.";
}

export type KeptAiLaunch = {
	/** The launch the run holds now. */
	current(): RunAiLaunch;
	/** Every launch credential and stand-in handed out so far, to mask wherever one is printed. */
	secrets(): string[];
	/** Stops renewing, then ends every launch still held. Nothing is renewed after it. */
	stop(): Promise<void>;
};

/**
 * Keeps a run's AI launch for as long as the run lasts, however long that is: before each launch's
 * deadline it asks Chopin for the next one with the run's credential (`renew`), hands it to the relay
 * (`replaced`) and ends the one it replaced once requests sent with it have had time to finish. One
 * renewal is asked at a time. A renewal that fails for a reason that may pass is tried again, more
 * slowly each time, past the old deadline too, and never ends the run; one Chopin refuses for good
 * (the run's person has no AI account any more, or the run or its document is over) calls `lost`
 * once with the words the run's end says. Nothing is asked once `stop` was called.
 *
 * A launch that no longer gives every provider the agent started with is never swapped in, as the
 * agent would lose a provider it relies on: it is ended at once and asked for again. When Chopin
 * withheld that provider, or every account, for good, it is still asked for again slowly, as the
 * person may connect it again, and `lost` is called if the launch held now expires first.
 */
export function keepAiLaunch(options: {
	first: RunAiLaunch;
	renew: (signal: AbortSignal) => Promise<RunAiLaunch | undefined>;
	end: (launch: string) => Promise<void>;
	replaced: (next: RunAiLaunch) => void;
	lost: (reason: string) => void;
	now?: () => number;
	renewBeforeMs?: number;
	retryMs?: number;
	retryMaxMs?: number;
	replacedMs?: number;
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
	let asking = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let renewing: Promise<void> | undefined;
	/** Launches a renewal replaced, each ended once its requests have had time to finish. */
	let retiring = new Map<string, ReturnType<typeof setTimeout>>();
	let failures = 0;
	let end = (launch: string) => options.end(launch).catch(() => {});
	let retire = (launch: string) => {
		let at = setTimeout(() => {
			retiring.delete(launch);
			void end(launch);
		}, replacedMs);
		at.unref?.();
		retiring.set(launch, at);
	};
	let wait = (ms: number) => {
		if (stopped) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			renewing ??= renew().finally(() => renewing = undefined);
		}, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
		timer.unref?.();
	};
	/** When the launch held now is asked to be replaced: before its deadline, by at most half its life left. */
	let due = () => {
		let left = held.expiresAt - now();
		return left - Math.min(renewBefore, left / 2);
	};
	/** Why the run can't go on past the launch it holds, while every renewal since says so. */
	let doomed: string | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let again = () => wait(Math.min(retryMs * 2 ** failures++, retryMax));
	/**
	 * Chopin said, for good, that the run no longer has what its agent started with: it keeps asking
	 * slowly, as the person may connect the account again, and the run ends once the launch it holds
	 * expires unless a renewal gave everything back by then.
	 */
	let loseAtDeadline = (reason: string) => {
		doomed = reason;
		if (!deadline) {
			deadline = setTimeout(() => {
				if (doomed !== undefined && !stopped) {
					stopped = true;
					clearTimeout(timer);
					options.lost(doomed);
				}
			}, Math.min(Math.max(held.expiresAt - now(), 0), 2 ** 31 - 1));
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
				else loseAtDeadline(error.message);
				return;
			}
			let code = errorCode(error);
			if (code && FINAL.has(code)) {
				stopped = true;
				options.lost("Chopin ended this run's access to its AI models.");
				return;
			}
			again();
			return;
		}
		if (stopped) {
			if (next) void end(next.launch);
			return;
		}
		// A Chopin that hands out no launch now has nothing to renew: the run goes on with the one it holds.
		if (!next) return;
		let missing = spawned.filter(provider =>
			!next.providers.some(grant => grant.provider === provider)
		);
		if (missing.length) {
			void end(next.launch);
			let gone = missing.filter(provider =>
				next.withheld.some(item => item.provider === provider && !UNANSWERED.has(item.reason))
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
		wait(due());
	};
	wait(due());
	return {
		current: () => held,
		secrets: () => [...seen],
		async stop() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(deadline);
			asking.abort();
			await renewing;
			for (let [launch, at] of retiring) {
				clearTimeout(at);
				void end(launch);
			}
			retiring.clear();
			await end(held.launch);
		},
	};
}
