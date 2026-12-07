/**
 * The git proxy's calls to Chopin's server: JSON over its internal routes, with the secret the two
 * share as a bearer. Nothing here follows a redirect, waits past its deadline, or reads more than a
 * small answer.
 */

/** The longest an internal answer may be. */
const MAX_ANSWER_BYTES = 64 * 1024;

export type InternalAnswer = { status: number; body: unknown };

export class InternalClient {
	#base: URL;
	#secret: string;
	#fetch: typeof fetch;
	#timeoutMs: number;

	constructor(options: {
		/** Chopin's server, as the proxy reaches it: its own address, never the public origin's path. */
		base: string;
		/** GIT_PROXY_SECRET, which both processes hold. */
		secret: string;
		fetch?: typeof fetch;
		timeoutMs?: number;
	}) {
		this.#base = new URL(options.base);
		this.#secret = options.secret;
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? 10_000;
	}

	async #send(method: "GET" | "POST", path: string, body?: unknown): Promise<InternalAnswer> {
		let url = new URL(path, this.#base);
		let response = await this.#fetch(url, {
			method,
			headers: {
				authorization: `Bearer ${this.#secret}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			redirect: "manual",
			signal: AbortSignal.timeout(this.#timeoutMs),
		});
		let bytes = await readCapped(response, MAX_ANSWER_BYTES);
		let parsed: unknown;
		try {
			parsed = bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
		} catch {
			parsed = undefined;
		}
		return { status: response.status, body: parsed };
	}

	get(path: string): Promise<InternalAnswer> {
		return this.#send("GET", path);
	}

	post(path: string, body: unknown): Promise<InternalAnswer> {
		return this.#send("POST", path, body);
	}
}

/** A response's body, refused once it passes `max` bytes or `signal` aborts. */
export async function readCapped(
	response: Response,
	max: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array(0);
	let reader = response.body.getReader();
	let onAbort = () => {
		void reader.cancel(signal?.reason).catch(() => {});
	};
	if (signal) {
		if (signal.aborted) {
			await reader.cancel(signal.reason).catch(() => {});
			throw signal.reason ?? new Error("aborted");
		}
		signal.addEventListener("abort", onAbort, { once: true });
	}
	try {
		let chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			let { done, value } = await reader.read();
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			if (done || !value) break;
			total += value.length;
			if (total > max) {
				await reader.cancel();
				throw new Error(`an answer longer than ${max} bytes`);
			}
			chunks.push(value);
		}
		let out = new Uint8Array(total);
		let at = 0;
		for (let chunk of chunks) {
			out.set(chunk, at);
			at += chunk.length;
		}
		return out;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}
