import type { Lease } from "./model";
import type { LeaseStore } from "./port";

export type WriterLeaseTiming = {
	/** How long each acquisition or renewal keeps the lease. */
	ttlMs: number;
	/** How often the holder renews. */
	renewMs: number;
	/** How long before expiry the holder stops if no renewal has succeeded. */
	safetyMs: number;
	/** How soon a failed renewal is retried. */
	retryMs: number;
};

/**
 * Keeps this process's writer lease: renews it on an interval, retries failed renewals,
 * and calls `lost` when the lease is lost or its safety deadline passes.
 */
export class WriterLease {
	/** The lease this process holds, or undefined once it is lost. */
	held: Lease | undefined;
	readonly #store: LeaseStore;
	readonly #timing: WriterLeaseTiming;
	readonly #lost: () => void;
	#renewal: ReturnType<typeof setInterval> | undefined;
	#watchdog: ReturnType<typeof setTimeout> | undefined;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#renewing: Promise<void> | undefined;
	/**
	 * When the last renewal was sent, by the monotonic clock (`performance.now()`), so a step of the
	 * wall clock neither ends the lease early nor lets this process hold it past its deadline.
	 */
	#renewedAt = 0;
	/**
	 * When the last renewal was sent, by the wall clock. The deadline it sets is measured by the same
	 * clock, so how far this machine's clock is from the database's doesn't matter; a suspend, which
	 * the monotonic clock doesn't count, does move it.
	 */
	#renewedWall = 0;
	#renewalStartedAt: number | undefined;
	#renewalError: unknown;
	/** Set once the owner stops renewing to release the lease; a later `hold` takes it back. */
	#stopped = false;

	constructor(store: LeaseStore, timing: WriterLeaseTiming, lost: () => void) {
		this.#store = store;
		this.#timing = timing;
		this.#lost = lost;
	}

	/** Holds a newly acquired lease, measuring its deadline from now. */
	hold(lease: Lease): void {
		this.held = lease;
		this.#renewedAt = performance.now();
		this.#renewedWall = Date.now();
		this.#stopped = false;
	}

	/**
	 * Whether this process holds the lease now: held, not stopped on its way to being released, and
	 * before the deadline its safety margin sets, measured from when the last renewal was sent by
	 * each of two clocks, whether or not the watchdog has run yet. The monotonic clock doesn't move
	 * when the wall clock steps; the wall clock counts time this process spent suspended, which the
	 * monotonic clock doesn't. So neither alone keeps a lease past its deadline.
	 */
	holds(): boolean {
		let deadline = this.#timing.ttlMs - this.#timing.safetyMs;
		return this.held !== undefined
			&& !this.#stopped
			&& performance.now() < this.#renewedAt + deadline
			&& Date.now() < this.#renewedWall + deadline;
	}

	/** Arms the safety deadline and starts renewing. */
	start(): void {
		this.#armWatchdog(this.#renewedAt);
		this.#renewal = setInterval(() => this.#renew(), this.#timing.renewMs);
	}

	/** Stops renewing and waits for any renewal in flight. */
	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#renewal) clearInterval(this.#renewal);
		this.#renewal = undefined;
		if (this.#retry) clearTimeout(this.#retry);
		if (this.#watchdog) clearTimeout(this.#watchdog);
		await this.#renewing;
	}

	#renew(): void {
		if (!this.held || this.#renewing) return;
		if (this.#retry) clearTimeout(this.#retry);
		let started = performance.now();
		let startedWall = Date.now();
		this.#renewalStartedAt = started;
		this.#renewing = this.#store.renew(this.held, this.#timing.ttlMs).then(renewed => {
			if (renewed) {
				this.held = renewed;
				this.#renewalError = undefined;
				// Once stopped, the owner is shutting down and has cleared the deadline for good.
				if (this.#renewal) {
					this.#renewedWall = startedWall;
					this.#armWatchdog(started);
				}
			} else {
				console.error("chopin: lost the storage writer lease");
				this.held = undefined;
				this.#lost();
			}
		}, err => {
			// A failed attempt is retried until the watchdog's deadline. Storage still refuses
			// every fenced write once the lease itself has expired or been taken over.
			this.#renewalError = err;
			let retrying = this.held !== undefined && this.#renewal !== undefined;
			console.warn(
				`chopin: could not renew the storage writer lease after ${
					Math.round(performance.now() - started)
				} ms${retrying ? "; retrying" : ""} -`,
				err,
			);
			if (retrying) this.#retry = setTimeout(() => this.#renew(), this.#timing.retryMs);
		}).finally(() => {
			this.#renewing = undefined;
			this.#renewalStartedAt = undefined;
		});
	}

	/** Arms the deadline from when the renewing statement was sent, the earliest its expiry can start. */
	#armWatchdog(renewedAt: number): void {
		if (this.#watchdog) clearTimeout(this.#watchdog);
		this.#renewedAt = renewedAt;
		let deadline = renewedAt + this.#timing.ttlMs - this.#timing.safetyMs;
		this.#watchdog = setTimeout(() => {
			let now = performance.now();
			let ago = (at: number) => Math.round(now - at);
			let inFlight = this.#renewalStartedAt === undefined
				? "none"
				: `started ${ago(this.#renewalStartedAt)} ms ago`;
			console.error(
				"chopin: storage writer lease was not renewed before its safety deadline"
					+ ` (last renewal sent at ${
						new Date(Date.now() - (now - this.#renewedAt)).toISOString()
					},`
					+ ` ${ago(this.#renewedAt)} ms ago; watchdog ran ${ago(deadline)} ms late;`
					+ ` renewal in flight: ${inFlight}) - last renewal error:`,
				this.#renewalError ?? "none",
			);
			this.held = undefined;
			this.#lost();
		}, Math.max(0, deadline - performance.now()));
	}
}
