/**
 * What a process does with HTTP requests while it hands the database over to another one.
 *
 * Waiting for the writer lease, a process answers only what needs no lease and holds the rest
 * until it is ready or a bound passes. Once it is on its way out it tells every client to close
 * its connection after the answer. When the cut asks the requests still running to finish and the
 * bound passes, each one left is abandoned: its connection is closed without an answer, whatever
 * its handler goes on to do, and no request is answered after that.
 */
import { AI_PROXY_PATH } from "@chopin/protocol/ai-credentials";

import { arrivedAs, BASE_REPORT_PATH } from "../http/timeout";

const ABANDONED = Symbol("abandoned");

export type Exempt = (request: Request, url: URL) => boolean | Promise<boolean>;

/** The body of the 503 a held request is answered once its hold runs out. */
export type RetryLater = { contentType: string; body: string };

/**
 * Optional random-delay spreading for standby-held requests when `release()` runs. Matching
 * requests each wait a uniform random delay inside a bounded window
 * (`min(maxWindowMs, round(count / ratePerSecond * 1000))`) to reduce reconnect bursts, while
 * non-matching held requests wake immediately.
 */
export type ReleasePace = {
	/** Which held requests receive a random release delay; others wake immediately. */
	match: (request: Request, url: URL) => boolean;
	/** Sizing target (requests per second) for the random delay window, not an admission rate cap. */
	ratePerSecond: number;
	/** Hard upper bound on the release delay window in milliseconds. */
	maxWindowMs: number;
	/** Optional uniform RNG in [0, 1) for deterministic tests (defaults to `Math.random`). */
	random?: () => number;
};

/** Bounded release pacing window in milliseconds for `count` paced waiters at `ratePerSecond`. */
export function pacingWindowMs(
	count: number,
	ratePerSecond: number,
	maxWindowMs: number,
): number {
	if (
		count <= 1
		|| !Number.isFinite(ratePerSecond)
		|| ratePerSecond <= 0
		|| !Number.isFinite(maxWindowMs)
		|| maxWindowMs <= 0
	) {
		return 0;
	}
	return Math.min(Math.floor(maxWindowMs), Math.round((count / ratePerSecond) * 1000));
}

/** Full-jitter delay in `[0, windowMs)` milliseconds for an RNG sample in `[0, 1)`. */
export function fullJitterDelayMs(windowMs: number, sample: number): number {
	if (!Number.isFinite(windowMs) || windowMs <= 0) return 0;
	let bound = Math.floor(windowMs);
	if (bound <= 1 || !Number.isFinite(sample) || sample <= 0) return 0;
	if (sample >= 1) return bound - 1;
	return Math.min(bound - 1, Math.floor(sample * bound));
}

export type RequestsOptions = {
	/** How long a held request waits before it is answered 503. */
	holdMs: number;
	/**
	 * Optional cap on concurrently held requests while in standby: requests arriving at capacity
	 * receive 503 immediately without waiting so unauthenticated traffic cannot park unboundedly.
	 */
	maxHeld?: number;
	/** Requests that need no lease: they are answered at once while others are held. */
	exempt: Exempt;
	/**
	 * What a held request whose hold ran out is told, for a path whose clients read another body
	 * than plain text; it is still a 503 with Retry-After.
	 */
	retryLater?: (request: Request, url: URL) => RetryLater | undefined;
	/** Optional full-jitter pacing for matching standby-held requests at `release()`. */
	releasePace?: ReleasePace;
};

type StandbyWaiter = {
	paced: boolean;
	wake: (delayMs: number) => void;
	seal: () => void;
};

type PacingWaiter = {
	flush: () => void;
	seal: () => void;
};

export class Requests {
	readonly #holdMs: number;
	readonly #maxHeld: number | undefined;
	readonly #exempt: Exempt;
	readonly #retryLater: RequestsOptions["retryLater"];
	readonly #releasePace: ReleasePace | undefined;
	readonly #running = new Map<number, string>();
	readonly #abandons = new Map<number, () => void>();
	#sealed = false;
	#drainingPacing = false;
	#next = 0;
	#holding = false;
	readonly #waiters = new Set<StandbyWaiter>();
	readonly #pacing = new Set<PacingWaiter>();
	#closing = false;
	#idle: (() => void) | undefined;
	#held = 0;
	#expired = 0;
	#rejectedAtCap = 0;
	#longest = 0;

	constructor(options: RequestsOptions) {
		this.#holdMs = options.holdMs;
		this.#maxHeld = options.maxHeld;
		this.#exempt = options.exempt;
		this.#retryLater = options.retryLater;
		this.#releasePace = options.releasePace;
	}

	/** Currently parked requests waiting for `release()`. */
	get heldCount(): number {
		return this.#waiters.size;
	}

	/** Starts holding every request that needs the lease, until `release`. */
	hold(): void {
		if (this.#holding) return;
		this.#holding = true;
	}

	/** The process may serve: every held request goes on, and none is held again. */
	release(): { held: number; expired: number; longestMs: number; rejectedAtCap: number } {
		this.#holding = false;
		let waiters = Array.from(this.#waiters);
		this.#waiters.clear();
		let paced: StandbyWaiter[] = [];
		for (let waiter of waiters) {
			if (waiter.paced) paced.push(waiter);
			else waiter.wake(0);
		}
		let pace = this.#releasePace;
		let windowMs = !pace || this.#closing || this.#sealed || this.#drainingPacing
			? 0
			: pacingWindowMs(paced.length, pace.ratePerSecond, pace.maxWindowMs);
		let random = pace?.random ?? Math.random;
		for (let waiter of paced) {
			waiter.wake(windowMs > 0 ? fullJitterDelayMs(windowMs, random()) : 0);
		}
		return {
			held: this.#held,
			expired: this.#expired,
			longestMs: Math.round(this.#longest),
			rejectedAtCap: this.#rejectedAtCap,
		};
	}

	/** From now on every answer asks the client to close its connection. */
	close(): void {
		this.#closing = true;
		let pacing = Array.from(this.#pacing);
		this.#pacing.clear();
		for (let entry of pacing) entry.flush();
	}

	/** How many requests are being answered now. */
	get running(): number {
		return this.#running.size;
	}

	/**
	 * Waits until no request is running, or `boundMs` passes. A request still running then is
	 * abandoned: its connection is closed without an answer, its signal is aborted, and anything
	 * its handler returns later is dropped. From here on every request that arrives is closed the
	 * same way, so nothing is answered once the caller goes on to release the lease. Returns the
	 * requests abandoned, as "METHOD /path", so the caller can log each.
	 */
	async finish(boundMs: number): Promise<string[]> {
		this.#drainingPacing = true;
		let pacing = Array.from(this.#pacing);
		this.#pacing.clear();
		for (let entry of pacing) entry.seal();
		if (this.#holding) {
			this.#holding = false;
			let waiters = Array.from(this.#waiters);
			this.#waiters.clear();
			for (let waiter of waiters) waiter.seal();
		}
		if (this.#running.size > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				new Promise<void>(resolve => {
					this.#idle = resolve;
				}),
				new Promise<void>(resolve => {
					timer = setTimeout(resolve, boundMs);
				}),
			]);
			clearTimeout(timer);
			this.#idle = undefined;
		}
		this.#sealed = true;
		if (this.#holding) {
			this.#holding = false;
			let waiters = Array.from(this.#waiters);
			this.#waiters.clear();
			for (let waiter of waiters) waiter.seal();
		}
		let remainingPacing = Array.from(this.#pacing);
		this.#pacing.clear();
		for (let entry of remainingPacing) entry.seal();
		let abandoned = [...this.#running.values()];
		for (let abandon of this.#abandons.values()) abandon();
		return abandoned;
	}

	async handle(
		request: Request,
		run: (abandoned: AbortSignal) => Promise<Response | undefined> | Response | undefined,
	): Promise<Response | undefined> {
		if (this.#sealed || this.#drainingPacing) return closedWithoutAnswer();
		if (this.#holding) {
			let url = new URL(request.url);
			let isExempt = await this.#exempt(request, url);
			if (this.#sealed || this.#drainingPacing) return closedWithoutAnswer();
			if (!isExempt) {
				// Recheck `#holding` after the async exemption check so a `release()` that landed
				// while `#exempt` awaited never strands this request in `#waiters` until `holdMs`.
				if (this.#holding) {
					let paced = this.#releasePace ? this.#releasePace.match(request, url) : false;
					let refusal = await this.#hold(request, url, paced);
					if (refusal) return this.#marked(refusal);
					if (this.#sealed || this.#drainingPacing) return closedWithoutAnswer();
				} else if (request.signal.aborted) {
					let answer = this.#retryLater?.(request, url)
						?? { contentType: "text/plain; charset=utf-8", body: "standby" };
					return this.#marked(
						new Response(answer.body, {
							status: 503,
							headers: {
								"cache-control": "no-store",
								"content-type": answer.contentType,
								"retry-after": "1",
							},
						}),
					);
				}
			}
		}
		let id = this.#next++;
		this.#running.set(id, `${request.method} ${new URL(request.url).pathname}`);
		let controller = new AbortController();
		let abandoned = new Promise<typeof ABANDONED>(resolve => {
			this.#abandons.set(id, () => {
				controller.abort();
				resolve(ABANDONED);
			});
		});
		try {
			let work = Promise.resolve(run(controller.signal));
			let outcome = await Promise.race([work, abandoned]);
			if (outcome === ABANDONED) {
				// Whatever it makes of its work is never sent.
				work.then(
					late => {
						void late?.body?.cancel().catch(() => {});
					},
					() => {},
				);
				return closedWithoutAnswer();
			}
			return this.#marked(outcome);
		} finally {
			this.#running.delete(id);
			this.#abandons.delete(id);
			if (this.#running.size === 0) this.#idle?.();
		}
	}

	/** Waits for release; the answer if capacity was full, the hold ran out, or the client went away. */
	async #hold(request: Request, url: URL, paced: boolean): Promise<Response | undefined> {
		let refuse = () => {
			let answer = this.#retryLater?.(request, url)
				?? { contentType: "text/plain; charset=utf-8", body: "standby" };
			return new Response(answer.body, {
				status: 503,
				headers: {
					"cache-control": "no-store",
					"content-type": answer.contentType,
					"retry-after": "1",
				},
			});
		};
		if (this.#maxHeld !== undefined && this.#waiters.size >= this.#maxHeld) {
			this.#rejectedAtCap++;
			return refuse();
		}
		let started = performance.now();
		this.#held++;
		if (request.signal.aborted) return refuse();
		// Register a removable wake callback instead of attaching permanent reactions to a shared
		// Promise so cancelled or expired standby holds retain zero memory over long standbys.
		let outcome = await new Promise<"released" | "expired" | "gone" | "sealed">(resolve => {
			let settled = false;
			let paceTimer: ReturnType<typeof setTimeout> | undefined;
			let pacingEntry: PacingWaiter | undefined;
			let finish = (result: "released" | "expired" | "gone" | "sealed") => {
				if (settled) return;
				settled = true;
				this.#waiters.delete(waiter);
				if (pacingEntry) {
					this.#pacing.delete(pacingEntry);
					pacingEntry = undefined;
				}
				clearTimeout(holdTimer);
				if (paceTimer !== undefined) clearTimeout(paceTimer);
				request.signal.removeEventListener("abort", onAbort);
				resolve(result);
			};
			let waiter: StandbyWaiter = {
				paced,
				wake: delayMs => {
					if (settled) return;
					this.#waiters.delete(waiter);
					clearTimeout(holdTimer);
					if (this.#sealed || this.#drainingPacing) {
						finish("sealed");
						return;
					}
					if (request.signal.aborted) {
						finish("gone");
						return;
					}
					if (delayMs <= 0 || this.#closing) {
						finish("released");
						return;
					}
					pacingEntry = {
						flush: () => finish("released"),
						seal: () => finish("sealed"),
					};
					this.#pacing.add(pacingEntry);
					paceTimer = setTimeout(() => finish("released"), delayMs);
				},
				seal: () => finish("sealed"),
			};
			let onAbort = () => finish("gone");
			this.#waiters.add(waiter);
			let holdTimer = setTimeout(() => finish("expired"), this.#holdMs);
			request.signal.addEventListener("abort", onAbort, { once: true });
		});
		this.#longest = Math.max(this.#longest, performance.now() - started);
		if (
			outcome === "released"
			&& !request.signal.aborted
			&& !this.#sealed
			&& !this.#drainingPacing
		) {
			return undefined;
		}
		if (outcome === "expired") this.#expired++;
		return refuse();
	}

	#marked(response: Response | undefined): Response | undefined {
		if (!response || !this.#closing) return response;
		try {
			response.headers.set("connection", "close");
			return response;
		} catch {
			// Headers a proxied answer owns cannot be changed; copy the answer.
			let copy = new Response(response.body, response);
			copy.headers.set("connection", "close");
			return copy;
		}
	}
}

/**
 * An answer whose body fails before a byte is written, which Bun takes as a reason to close the
 * connection with nothing sent. The proxy sees a closed connection, not a status.
 */
function closedWithoutAnswer(): Response {
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.error();
			},
		}),
	);
}

/**
 * The request, with its signal aborted when `signal` is, so a handler that watches its request
 * stops with a request the cut abandoned as it does with a client that went away.
 */
export function abandonable(request: Request, signal: AbortSignal): Request {
	return new Request(request, { signal: AbortSignal.any([request.signal, signal]) });
}

/**
 * The request a route at `pathname` is handed: where its work would go on once its answer is lost,
 * one that stops when the cut abandons it (`abandoned`), as when its caller goes away, and that
 * arrived when it did. An MCP call stops its tool work, a request to the AI proxy sends nothing more,
 * and a builder's report stops reading its base, which its builder sends again to the next process.
 */
export function routedRequest(request: Request, pathname: string, abandoned: AbortSignal): Request {
	if (
		pathname === "/mcp" || pathname.startsWith(`${AI_PROXY_PATH}/`) || pathname === BASE_REPORT_PATH
	) {
		return arrivedAs(abandonable(request, abandoned), request);
	}
	return request;
}
