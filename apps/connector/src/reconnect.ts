import { classifyConnectorError } from "./machine";
import type { Classify, ErrorClass } from "./machine";
import { later } from "./background";

/** The first retry waits up to a second; each later one doubles that ceiling. */
export const BASE_MS = 1000;
/** No retry waits longer than five minutes. */
export const CAP_MS = 300_000;

/** A full-jitter delay for a retry: uniform below `min(cap, base * 2^attempt)`. */
export function backoff(attempt: number, random = Math.random) {
	let ceiling = Math.min(CAP_MS, BASE_MS * 2 ** Math.min(attempt, 30));
	return Math.floor(random() * ceiling);
}

/** The longest a timer waits: longer ones fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * How long until a credential is renewed on schedule: `ms`, brought up to a tenth sooner so the
 * renewals of runs started together spread out, and never under `floorMs`, so one that arrived
 * expired or about to, as when clocks disagree, is not asked for again at once.
 */
export function renewalDelay(ms: number, floorMs: number, random = Math.random) {
	return Math.min(Math.max(ms - Math.max(ms, 0) * 0.1 * random(), floorMs), LONGEST_TIMER_MS);
}

/**
 * How long until a failed renewal is tried again: `ms`, stretched by up to a quarter so runs that
 * failed together don't all ask again together.
 */
export function retryDelay(ms: number, random = Math.random) {
	return Math.min(Math.max(ms, 0) * (1 + 0.25 * random()), LONGEST_TIMER_MS);
}

/** How long only `forgotten` refusals may last before the connector stops trying. */
export const FORGET_MS = 120_000;

/** Whether a failure of this class may pass, so the connector keeps trying for now. */
export function transient(kind: ErrorClass) {
	return kind === "retry" || kind === "forgotten";
}

/**
 * Whether a call's own caller gave it up, as a run ending abandons its heartbeat: that says
 * nothing about Chopin. A call that ran out of time did not hear from Chopin, so it is no such call.
 */
export function cancelled(signal?: AbortSignal) {
	return !!signal?.aborted
		&& (signal.reason as { name?: unknown } | undefined)?.name !== "TimeoutError";
}

/** How long one attempt to connect or register may go unanswered before it counts as failed. */
export const CONNECT_TIMEOUT_MS = 15_000;

/** A connection up this long has recovered; its next failure starts the backoff over. */
export const HEALTHY_MS = 60_000;
/** The longest a connector waits on Chopin's `Retry-After` before connecting again. */
export const RETRY_AFTER_MOST_MS = 10 * 60_000;
/**
 * Chopin's refusals of a connection for now, because this machine's connections, or the pool's, are
 * at their limit: tried again with the backoff, waits capped at `LIMITED_CAP_MS`, or as long as the
 * refusal's `Retry-After` says.
 */
export const LIMITED_CODES = new Set([
	"connection-limit",
	"connection-rate-limited",
	"pool-connections-full",
]);
/** The longest a connector's own backoff waits after a refusal for a connection limit. */
export const LIMITED_CAP_MS = 60_000;

/**
 * When a connector may connect again, after Chopin asked it to wait: `hold` sets a wait every way
 * of connecting waits out, as long as any set before it; `waited` resolves once every wait set,
 * including one set while it waited, is over.
 */
export function connectHold(sleep: (ms: number) => Promise<void>) {
	let held: Promise<void> | undefined;
	return {
		hold(ms: number) {
			let until = sleep(ms);
			let before = held;
			held = before ? Promise.all([before, until]).then(() => {}) : until;
			return held;
		},
		async waited() {
			for (let current = held; current; current = held === current ? undefined : held) {
				await current;
			}
		},
	};
}

/** Wait `ms`, or less when `signal` aborts first. */
export function delay(ms: number, signal: AbortSignal) {
	return new Promise<void>(resolve => {
		let finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		let timer = later("end a wait", ms, finish);
		signal.addEventListener("abort", finish, { once: true });
		if (signal.aborted) finish();
	});
}

/** How long a run keeps going without reaching Chopin before the connector stops its agent. */
export const RUN_GRACE_MS = 600_000;
/** Reports a run may hold back while Chopin is out of reach. */
export const MAX_PENDING_REPORTS = 16;
/** How long a run's last report may take, so Ctrl-C or a run ending is never held up by it. */
export const FINAL_REPORT_MS = 5000;

type Caller = {
	call(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
};

/**
 * A run's reports to Chopin, which outlive a dropped connection. `attempt` makes one call;
 * `deliver` queues a report that must not be lost and retries it in order, on the reconnect
 * backoff, until it lands, Chopin refuses it, `stop` aborts, or the grace period runs out.
 * The grace period is a timer from the first failure to reach Chopin, cleared when Chopin answers.
 * When it fires, `signal` aborts, which ends in-flight calls and retry waits, and `expired` runs.
 */
export function runReports(api: Caller, options: {
	stop: AbortSignal;
	graceMs?: number;
	/** How long only `forgotten` refusals may last; two minutes by default. */
	forgetMs?: number;
	random?: () => number;
	classify?: Classify;
	now?: () => number;
	/**
	 * Called once when Chopin stops answering, and once when it answers again, with how long it was
	 * out of reach.
	 */
	lost?: () => void;
	back?: (ms: number) => void;
	/**
	 * Called once when the run has been out of reach for its whole grace period, or when Chopin
	 * has refused only as a server that forgot the connection does for `forgetMs`.
	 */
	expired?: (reason: "grace" | "forgotten") => void;
}) {
	let classify = options.classify ?? classifyConnectorError;
	let now = options.now ?? Date.now;
	let graceMs = options.graceMs ?? RUN_GRACE_MS;
	let forgetMs = options.forgetMs ?? FORGET_MS;
	let lostAt: number | undefined;
	let forgottenAt: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let forgetting: ReturnType<typeof setTimeout> | undefined;
	let gone = new AbortController();
	let pending = 0;
	let queue: Promise<unknown> = Promise.resolve();
	let expire = (reason: "grace" | "forgotten") => {
		clearTimeout(timer);
		clearTimeout(forgetting);
		gone.abort();
		options.expired?.(reason);
	};
	let reports = {
		/** Aborts when the grace period or the forgotten window runs out. */
		signal: gone.signal,
		/** Out of contact for the whole grace period, or forgotten by Chopin. */
		expired: () => gone.signal.aborted,
		/** How long Chopin has been out of reach, while it is. */
		outage: () => lostAt === undefined ? undefined : now() - lostAt,
		/** Whether a failed call may succeed later, so the run should carry on. */
		retryable: (error: unknown) => transient(classify(error)) && !gone.signal.aborted,
		/** How long a retry may still wait: what is left of the grace period or forgotten window. */
		remaining: () =>
			Math.max(
				0,
				Math.min(
					lostAt === undefined ? graceMs : lostAt + graceMs - now(),
					forgottenAt === undefined ? forgetMs : forgottenAt + forgetMs - now(),
				),
			),
		/** One call, which `signal` or the grace period running out abandons. */
		async attempt(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
			try {
				let value = await api.call(name, args, signal);
				forgottenAt = undefined;
				clearTimeout(forgetting);
				if (lostAt !== undefined) {
					let outage = now() - lostAt;
					lostAt = undefined;
					clearTimeout(timer);
					options.back?.(outage);
				}
				return value;
			} catch (error) {
				if (cancelled(signal)) throw error;
				let kind = classify(error);
				if (transient(kind) && lostAt === undefined && !gone.signal.aborted) {
					lostAt = now();
					timer = later("end the grace period", graceMs, () => expire("grace"));
					options.lost?.();
				}
				// Any other failure, such as a network error, shows Chopin may only be out of reach.
				if (kind !== "forgotten") {
					forgottenAt = undefined;
					clearTimeout(forgetting);
				} else if (forgottenAt === undefined && !gone.signal.aborted) {
					forgottenAt = now();
					forgetting = later(
						"give up on a forgotten connection",
						forgetMs,
						() => expire("forgotten"),
					);
				}
				throw error;
			}
		},
		deliver(name: string, args: Record<string, unknown>) {
			if (pending >= MAX_PENDING_REPORTS) {
				return Promise.reject(new Error("Too many reports are waiting for Chopin."));
			}
			pending++;
			let waiting = AbortSignal.any([options.stop, gone.signal]);
			let result = queue.then(async () => {
				try {
					for (let retry = 0;; retry++) {
						try {
							return await reports.attempt(name, args, waiting);
						} catch (error) {
							if (!reports.retryable(error) || waiting.aborted) throw error;
							await delay(Math.min(backoff(retry, options.random), reports.remaining()), waiting);
						}
					}
				} finally {
					pending--;
				}
			});
			queue = result.catch(() => {});
			return result;
		},
		/**
		 * The run's last report, after those queued before it: one attempt bounded by
		 * `FINAL_REPORT_MS`, sent even after Ctrl-C or the grace period, so Chopin hears why.
		 */
		final(name: string, args: Record<string, unknown>) {
			let result = queue.then(() =>
				reports.attempt(name, args, AbortSignal.timeout(FINAL_REPORT_MS))
			);
			queue = result.catch(() => {});
			return result;
		},
		/** Stop the timers once the run is over. */
		close() {
			clearTimeout(timer);
			clearTimeout(forgetting);
		},
	};
	return reports;
}
