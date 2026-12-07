/**
 * What a process does with HTTP requests while it hands the database over to another one.
 *
 * Waiting for the writer lease, a process answers only what needs no lease and holds the rest
 * until it is ready or a bound passes. Once it is on its way out it tells every client to close
 * its connection after the answer. When the cut asks the requests still running to finish and the
 * bound passes, each one left is abandoned: its connection is closed without an answer, whatever
 * its handler goes on to do, and no request is answered after that.
 */
const ABANDONED = Symbol("abandoned");

export type Exempt = (request: Request, url: URL) => boolean | Promise<boolean>;

/** The body of the 503 a held request is answered once its hold runs out. */
export type RetryLater = { contentType: string; body: string };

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
};

export class Requests {
	readonly #holdMs: number;
	readonly #maxHeld: number | undefined;
	readonly #exempt: Exempt;
	readonly #retryLater: RequestsOptions["retryLater"];
	readonly #running = new Map<number, string>();
	readonly #abandons = new Map<number, () => void>();
	#sealed = false;
	#next = 0;
	#holding = false;
	readonly #waiters = new Set<() => void>();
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
		for (let wake of waiters) wake();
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
			for (let wake of waiters) wake();
		}
		let abandoned = [...this.#running.values()];
		for (let abandon of this.#abandons.values()) abandon();
		return abandoned;
	}

	async handle(
		request: Request,
		run: (abandoned: AbortSignal) => Promise<Response | undefined> | Response | undefined,
	): Promise<Response | undefined> {
		if (this.#sealed) return closedWithoutAnswer();
		if (this.#holding) {
			let url = new URL(request.url);
			let isExempt = await this.#exempt(request, url);
			if (this.#sealed) return closedWithoutAnswer();
			if (!isExempt) {
				// Recheck `#holding` after the async exemption check so a `release()` that landed
				// while `#exempt` awaited never strands this request in `#waiters` until `holdMs`.
				if (this.#holding) {
					let refusal = await this.#hold(request);
					if (refusal) return this.#marked(refusal);
					if (this.#sealed) return closedWithoutAnswer();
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
	async #hold(request: Request): Promise<Response | undefined> {
		if (this.#maxHeld !== undefined && this.#waiters.size >= this.#maxHeld) {
			this.#rejectedAtCap++;
			let answer = this.#retryLater?.(request, new URL(request.url))
				?? { contentType: "text/plain; charset=utf-8", body: "standby" };
			return new Response(answer.body, {
				status: 503,
				headers: {
					"cache-control": "no-store",
					"content-type": answer.contentType,
					"retry-after": "1",
				},
			});
		}
		let started = performance.now();
		this.#held++;
		if (request.signal.aborted) {
			let answer = this.#retryLater?.(request, new URL(request.url))
				?? { contentType: "text/plain; charset=utf-8", body: "standby" };
			return new Response(answer.body, {
				status: 503,
				headers: {
					"cache-control": "no-store",
					"content-type": answer.contentType,
					"retry-after": "1",
				},
			});
		}
		// Register a removable wake callback instead of attaching permanent reactions to a shared
		// Promise so cancelled or expired standby holds retain zero memory over long standbys.
		let outcome = await new Promise<"released" | "expired" | "gone">(resolve => {
			let settled = false;
			let finish = (result: "released" | "expired" | "gone") => {
				if (settled) return;
				settled = true;
				this.#waiters.delete(onRelease);
				clearTimeout(timer);
				request.signal.removeEventListener("abort", onAbort);
				resolve(result);
			};
			let onRelease = () => finish("released");
			let onAbort = () => finish("gone");
			this.#waiters.add(onRelease);
			let timer = setTimeout(() => finish("expired"), this.#holdMs);
			request.signal.addEventListener("abort", onAbort, { once: true });
		});
		this.#longest = Math.max(this.#longest, performance.now() - started);
		if (outcome === "released" && !request.signal.aborted && !this.#sealed) return undefined;
		if (outcome === "expired") this.#expired++;
		let answer = this.#retryLater?.(request, new URL(request.url))
			?? { contentType: "text/plain; charset=utf-8", body: "standby" };
		return new Response(answer.body, {
			status: 503,
			headers: {
				"cache-control": "no-store",
				"content-type": answer.contentType,
				"retry-after": "1",
			},
		});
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
