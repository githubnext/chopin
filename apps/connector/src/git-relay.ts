import { background, later } from "./background";

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const GIT_PROTOCOL = /^[A-Za-z0-9=:._,-]{1,256}$/;
const PRINTABLE = /^[\x20-\x7e]{1,256}$/;

export const DEFAULT_UPSTREAM_BASE = "https://github.com";
export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_LFS_BODY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_UPSTREAM_HEADERS_MS = 60_000;
export const DEFAULT_UPSTREAM_TOTAL_MS = 60 * 60_000;

export type GitRelayToken = {
	token: string;
	expiresAt: number;
};

export type GitRelayOptions = {
	repository: string;
	token: () => GitRelayToken | undefined;
	/** How the relay authenticates to `upstreamBase`: `"basic"` (GitHub) or `"bearer"` (Chopin git proxy). */
	authScheme?: "basic" | "bearer";
	/** True when the relay is opened against Chopin's git proxy with an exchanged `ORIGIN/git` token. */
	proxyPush?: boolean;
	/** Called when `upstreamBase` answers `401`, so the caller can renew its token immediately. */
	onUnauthorized?: () => void;
	upstreamBase?: string;
	redirectBase?: string;
	maxConcurrent?: number;
	maxLfsBodyBytes?: number;
	upstreamHeadersMs?: number;
	upstreamTotalMs?: number;
	now?: () => number;
};

/** The header that carries a launch's git relay key to its relay's keyless URLs (see `headerBaseUrl`). */
export const GIT_RELAY_KEY_HEADER = "x-chopin-relay-key";

export type RelayedGit = {
	url: string;
	baseUrl: string;
	hostUrl: string;
	hostBaseUrl: string;
	/**
	 * `baseUrl` and `hostBaseUrl` without the key: a request under them carries `key` in
	 * `GIT_RELAY_KEY_HEADER`, so the key is in no URL, where git would put it on a command line.
	 */
	headerBaseUrl: string;
	hostHeaderBaseUrl: string;
	key: string;
	/** True only when this relay actually routes pushes through Chopin's git proxy with an exchanged git token. */
	proxyPush: boolean;
	close(): void;
};

/**
 * Whether `relayed` was opened against Chopin's git proxy with an exchanged `ORIGIN/git` token
 * (the exact runtime condition required before `github-tools` activates).
 */
export function useGitProxyPush(relayed: RelayedGit | undefined): boolean {
	return relayed?.proxyPush === true;
}

/**
 * Where a launch's git reaches `relayed`: by the key in the base URL's path, or, for a launch that declared
 * `relay-git-header`, by the keyless base URL with the key in `GIT_RELAY_KEY_HEADER`.
 */
export function relayReach(
	relayed: RelayedGit,
	inHeader: boolean,
): { gitRelayBaseUrl: string; gitRelayKey?: string } {
	return inHeader
		? { gitRelayBaseUrl: relayed.headerBaseUrl, gitRelayKey: relayed.key }
		: { gitRelayBaseUrl: relayed.baseUrl };
}

export type HeldGit = {
	owner: string;
	name: string;
	token: () => GitRelayToken | undefined;
	authScheme: "basic" | "bearer";
	proxyPush: boolean;
	onUnauthorized?: () => void;
	upstreamBase: string;
	redirectBase: string;
	redirectOrigin: string;
	maxConcurrent: number;
	maxLfsBodyBytes: number;
	upstreamHeadersMs: number;
	upstreamTotalMs: number;
	now: () => number;
	closed: boolean;
	inFlight: number;
	abort: AbortController;
};

export function parseRepositoryName(repository: string): { owner: string; name: string } {
	let parts = repository.split("/");
	if (parts.length !== 2) throw new Error(`Invalid repository name: ${repository}`);
	let [owner = "", name = ""] = parts;
	if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") {
		throw new Error(`Invalid repository name: ${repository}`);
	}
	return { owner, name };
}

export function createHeldGit(options: GitRelayOptions): HeldGit {
	let { owner, name } = parseRepositoryName(options.repository);
	let upstreamBase = (options.upstreamBase ?? DEFAULT_UPSTREAM_BASE).replace(/\/$/, "");
	let redirectBase = (options.redirectBase ?? DEFAULT_UPSTREAM_BASE).replace(/\/$/, "");
	let redirectOrigin = new URL(redirectBase).origin;
	return {
		owner,
		name,
		token: options.token,
		authScheme: options.authScheme ?? "basic",
		proxyPush: options.proxyPush === true,
		...(options.onUnauthorized ? { onUnauthorized: options.onUnauthorized } : {}),
		upstreamBase,
		redirectBase,
		redirectOrigin,
		maxConcurrent: options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
		maxLfsBodyBytes: options.maxLfsBodyBytes ?? DEFAULT_MAX_LFS_BODY_BYTES,
		upstreamHeadersMs: options.upstreamHeadersMs ?? DEFAULT_UPSTREAM_HEADERS_MS,
		upstreamTotalMs: options.upstreamTotalMs ?? DEFAULT_UPSTREAM_TOTAL_MS,
		now: options.now ?? Date.now,
		closed: false,
		inFlight: 0,
		abort: new AbortController(),
	};
}

/** Closes a launch's git relay state and aborts any transfers still in flight. */
export function closeHeldGit(held: HeldGit) {
	if (held.closed) return;
	held.closed = true;
	held.token = () => undefined;
	held.abort.abort();
}

function plain(status: number, message: string, headers: Record<string, string> = {}): Response {
	return new Response(`${message}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			...headers,
		},
	});
}

function lfsError(status: number, message: string): Response {
	return new Response(JSON.stringify({ message }), {
		status,
		headers: {
			"content-type": "application/vnd.git-lfs+json",
			"cache-control": "no-store",
		},
	});
}

function basicAuth(token: string): string {
	return `Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`;
}

function hasControl(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		let code = text.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

type Classified =
	| { kind: "upload-advert"; upstream: "info/refs?service=git-upload-pack" }
	| { kind: "receive-advert"; upstream: "info/refs?service=git-receive-pack" }
	| { kind: "upload-pack"; upstream: "git-upload-pack"; encoding?: string }
	| { kind: "receive-pack"; upstream: "git-receive-pack"; encoding?: string }
	| { kind: "lfs-batch"; upstream: "info/lfs/objects/batch" };

function classifyEndpoint(request: Request, url: URL, endpoint: string): Classified | Response {
	let method = request.method;
	let type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
	if (endpoint === "info/refs") {
		if (method !== "GET") return plain(405, "Only GET reads info/refs.", { allow: "GET" });
		if (url.search === "?service=git-upload-pack") {
			return { kind: "upload-advert", upstream: "info/refs?service=git-upload-pack" };
		}
		if (url.search === "?service=git-receive-pack") {
			return { kind: "receive-advert", upstream: "info/refs?service=git-receive-pack" };
		}
		return plain(403, "Chopin's git relay speaks git's smart HTTP protocol only.");
	}
	if (method !== "POST") return plain(405, `Only POST reaches ${endpoint}.`, { allow: "POST" });
	if (endpoint === "git-upload-pack" || endpoint === "git-receive-pack") {
		let expected = endpoint === "git-upload-pack"
			? "application/x-git-upload-pack-request"
			: "application/x-git-receive-pack-request";
		if (type !== expected) return plain(415, `${endpoint} expects ${expected}.`);
		let encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
		if (
			encoding !== undefined && encoding !== "" && encoding !== "identity" && encoding !== "gzip"
			&& encoding !== "x-gzip"
		) {
			return plain(415, "Unsupported content-encoding for git pack request.");
		}
		return endpoint === "git-upload-pack"
			? {
				kind: "upload-pack",
				upstream: "git-upload-pack",
				...(encoding === "gzip" || encoding === "x-gzip" ? { encoding } : {}),
			}
			: {
				kind: "receive-pack",
				upstream: "git-receive-pack",
				...(encoding === "gzip" || encoding === "x-gzip" ? { encoding } : {}),
			};
	}
	if (endpoint === "info/lfs/objects/batch") {
		if (type !== "application/vnd.git-lfs+json" && type !== "application/json") {
			return lfsError(415, "Git LFS batch requests must be application/vnd.git-lfs+json.");
		}
		return { kind: "lfs-batch", upstream: "info/lfs/objects/batch" };
	}
	return plain(403, "This path isn't served by Chopin's git relay.");
}

async function readCappedBytes(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	launch: AbortSignal,
): Promise<Uint8Array | "too-large" | "aborted"> {
	if (launch.aborted) return "aborted";
	if (!body) return new Uint8Array(0);
	let reader = body.getReader();
	let onAbort = () =>
		background("cancel closed git relay request body", reader.cancel().catch(() => {}));
	launch.addEventListener("abort", onAbort, { once: true });
	let chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			if (launch.aborted) return "aborted";
			let { done, value } = await reader.read();
			if (launch.aborted) return "aborted";
			if (done || !value) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return "too-large";
			}
			chunks.push(value);
		}
	} catch (error) {
		if (launch.aborted) return "aborted";
		throw error;
	} finally {
		launch.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	let joined = new Uint8Array(total);
	let offset = 0;
	for (let chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}

function retryAfterOf(response: Response, now: number): string | undefined {
	let after = response.headers.get("retry-after");
	if (after && /^[0-9]{1,6}$/.test(after)) return after;
	let reset = response.headers.get("x-ratelimit-reset");
	if (
		response.headers.get("x-ratelimit-remaining") === "0" && reset && /^[0-9]{1,12}$/.test(reset)
	) {
		return String(Math.max(1, Math.ceil(Number(reset) - now / 1000)));
	}
	return undefined;
}

function isRateLimited(response: Response): boolean {
	if (response.status === 429) return true;
	if (response.status !== 403) return false;
	return response.headers.get("x-ratelimit-remaining") === "0"
		|| response.headers.has("retry-after");
}

function whenEnded(
	body: ReadableStream<Uint8Array>,
	launch: AbortSignal,
	end: () => void,
): ReadableStream<Uint8Array> {
	let reader = body.getReader();
	let done = false;
	let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
	let finish = () => {
		if (done) return;
		done = true;
		launch.removeEventListener("abort", onClose);
		end();
	};
	// The client's body ends, never errors: Bun reports a response body that errors while its server
	// sends it as an unhandled rejection. git finds a cut-short answer itself, as each ends with a
	// flush packet or a pack's checksum, and Git LFS finds its JSON cut short.
	let onClose = () => {
		if (done) return;
		let reason = new Error("The launch this git relay was opened for has ended.");
		try {
			streamController?.close();
		} catch {}
		finish();
		background("cancel closed git relay stream", reader.cancel(reason).catch(() => {}));
	};
	if (launch.aborted) {
		finish();
		background("cancel closed git relay stream", reader.cancel().catch(() => {}));
		return new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		});
	}
	launch.addEventListener("abort", onClose, { once: true });
	return new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
		async pull(controller) {
			if (launch.aborted) {
				onClose();
				return;
			}
			try {
				let step = await reader.read();
				if (done) return;
				if (step.done) {
					controller.close();
					finish();
				} else {
					controller.enqueue(step.value);
				}
			} catch {
				// GitHub's side broke off: the client's body ends here, as on a closed launch.
				if (!done) controller.close();
				finish();
			}
		},
		cancel(reason) {
			finish();
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });
}

function upstreamBounds(
	client: AbortSignal,
	launch: AbortSignal,
	headersMs: number,
	totalMs: number,
) {
	let controller = new AbortController();
	let reason: { status: number; message: string } | undefined;
	let stop = (next: { status: number; message: string }) => {
		reason ??= next;
		controller.abort();
	};
	let onClient = () => stop({ status: 499, message: "The client went away." });
	if (client.aborted) onClient();
	else client.addEventListener("abort", onClient, { once: true });
	let onLaunch = () =>
		stop({ status: 403, message: "The launch this git relay was opened for has ended." });
	if (launch.aborted) onLaunch();
	else launch.addEventListener("abort", onLaunch, { once: true });
	let headersTimer: ReturnType<typeof setTimeout> | undefined = later(
		"time out git relay response headers",
		headersMs,
		() => stop({ status: 504, message: "GitHub didn't answer in time. Try again." }),
	);
	headersTimer.unref?.();
	let totalTimer = later(
		"time out git relay request",
		totalMs,
		() => stop({ status: 504, message: "The git request took longer than the relay allows." }),
	);
	totalTimer.unref?.();
	return {
		signal: controller.signal,
		reason: () => reason,
		answered() {
			clearTimeout(headersTimer);
			headersTimer = undefined;
		},
		done() {
			clearTimeout(headersTimer);
			clearTimeout(totalTimer);
			client.removeEventListener("abort", onClient);
			launch.removeEventListener("abort", onLaunch);
		},
	};
}

export async function handleGitRelayRequest(
	request: Request,
	url: URL,
	rest: string,
	held: HeldGit,
	send: typeof fetch,
	options: { redirects?: boolean } = {},
): Promise<Response> {
	if (held.closed) {
		return plain(403, "The launch this git relay was opened for has ended.");
	}
	if (!rest.startsWith("/")) return plain(404, "unknown repository path.");
	let rawTail = rest.slice(1);
	if (
		!rawTail || rawTail.startsWith("/") || rawTail.includes("\\") || rawTail.includes("%")
		|| rawTail.includes("@") || hasControl(rawTail)
	) {
		return plain(400, "Invalid repository path.");
	}
	let [reqOwner, reqRepoRaw, ...tailSegments] = rawTail.split("/");
	if (!reqOwner || !reqRepoRaw || !OWNER.test(reqOwner)) {
		return plain(404, "unknown repository path.");
	}
	if (tailSegments.some(segment => segment === "." || segment === "..")) {
		return plain(400, "Invalid repository path.");
	}
	let hasGitSuffix = reqRepoRaw.endsWith(".git");
	let reqRepo = hasGitSuffix ? reqRepoRaw.slice(0, -".git".length) : reqRepoRaw;
	if (!NAME.test(reqRepo) || reqRepo === "." || reqRepo === "..") {
		return plain(404, "unknown repository path.");
	}
	let sameRepository = reqOwner.toLowerCase() === held.owner.toLowerCase()
		&& reqRepo.toLowerCase() === held.name.toLowerCase();
	if (!sameRepository) {
		// A request that carried the key in a header gets no redirect: git would send the header on to where it led.
		if (options.redirects === false) {
			return plain(404, "This git relay serves only its launch's repository.");
		}
		if (hasControl(url.search)) return plain(400, "Invalid repository path.");
		let destination: URL;
		try {
			destination = new URL(`/${rawTail}${url.search}`, held.redirectBase);
		} catch {
			return plain(400, "Invalid repository path.");
		}
		if (
			destination.origin !== held.redirectOrigin || destination.username || destination.password
		) {
			return plain(400, "Invalid repository path.");
		}
		let status = request.method === "GET" || request.method === "HEAD" ? 302 : 307;
		return new Response(null, {
			status,
			headers: {
				location: destination.toString(),
				"cache-control": "no-store",
			},
		});
	}
	let normalizedTail = !hasGitSuffix && tailSegments[0] === "" && tailSegments.length > 1
		? tailSegments.slice(1)
		: tailSegments;
	let endpoint = normalizedTail.join("/");
	let classified = classifyEndpoint(request, url, endpoint);
	if (classified instanceof Response) return classified;

	let headers: Record<string, string> = {
		"accept-encoding": "identity",
	};
	let gitProtocol = request.headers.get("git-protocol");
	if (gitProtocol !== null) {
		if (!GIT_PROTOCOL.test(gitProtocol)) {
			return plain(400, "The Git-Protocol header isn't one git sends.");
		}
		headers["git-protocol"] = gitProtocol;
	}
	let agent = request.headers.get("user-agent");
	headers["user-agent"] = agent && PRINTABLE.test(agent) ? agent : "git/2 (chopin-git-relay)";
	if (classified.kind === "lfs-batch") {
		headers.accept = "application/vnd.git-lfs+json";
		headers["content-type"] = "application/vnd.git-lfs+json";
	} else {
		headers.accept = "*/*";
		if (classified.kind === "upload-pack") {
			headers["content-type"] = "application/x-git-upload-pack-request";
			if (classified.encoding) headers["content-encoding"] = classified.encoding;
		} else if (classified.kind === "receive-pack") {
			headers["content-type"] = "application/x-git-receive-pack-request";
			if (classified.encoding) headers["content-encoding"] = classified.encoding;
		}
	}

	if (held.inFlight >= held.maxConcurrent) {
		return plain(
			429,
			"This launch already has its most git requests in flight. Try again when one ends.",
			{ "retry-after": "1" },
		);
	}
	held.inFlight++;
	let released = false;
	let release = () => {
		if (released) return;
		released = true;
		held.inFlight--;
	};
	try {
		let lfsSerialized: string | undefined;
		if (classified.kind === "lfs-batch") {
			let bytes = await readCappedBytes(request.body, held.maxLfsBodyBytes, held.abort.signal);
			if (bytes === "aborted") {
				release();
				return plain(403, "The launch this git relay was opened for has ended.");
			}
			if (bytes === "too-large") {
				release();
				return lfsError(413, "Git LFS batch request is too large.");
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			} catch {
				release();
				return lfsError(400, "Git LFS batch request must be valid JSON.");
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				release();
				return lfsError(400, "Git LFS batch request must be a JSON object.");
			}
			let operation = (parsed as Record<string, unknown>).operation;
			if (operation !== "download") {
				release();
				return lfsError(403, "Git LFS uploads aren't allowed through Chopin's git relay.");
			}
			lfsSerialized = JSON.stringify(parsed);
		}
		if (held.closed) {
			release();
			return plain(403, "The launch this git relay was opened for has ended.");
		}
		let grant = held.token();
		if (!grant || grant.expiresAt <= held.now()) {
			release();
			return plain(
				503,
				"This launch's GitHub access is being renewed. Try again in a moment.",
				{ "retry-after": "5" },
			);
		}
		headers.authorization = held.authScheme === "bearer"
			? `Bearer ${grant.token}`
			: basicAuth(grant.token);
		let repository = `${held.owner}/${held.name}`;
		let target = held.authScheme === "bearer"
			? `${held.upstreamBase}/${repository}/${classified.upstream}`
			: `${held.upstreamBase}/${repository}.git/${classified.upstream}`;
		let bounds = upstreamBounds(
			request.signal,
			held.abort.signal,
			held.upstreamHeadersMs,
			held.upstreamTotalMs,
		);
		let response: Response;
		try {
			let method = classified.kind === "upload-advert" || classified.kind === "receive-advert"
				? "GET"
				: "POST";
			let body = classified.kind === "lfs-batch"
				? lfsSerialized
				: method === "POST"
				? request.body
				: undefined;
			response = await send(target, {
				method,
				headers,
				...(body !== undefined ? { body, duplex: "half" as const } : {}),
				redirect: "manual",
				signal: bounds.signal,
			} as RequestInit);
		} catch {
			bounds.done();
			release();
			let stopped = bounds.reason();
			if (stopped) return plain(stopped.status, stopped.message);
			return plain(502, `GitHub isn't reachable for ${repository}. Try again.`, {
				"retry-after": "5",
			});
		}
		bounds.answered();
		if (held.closed) {
			await response.body?.cancel().catch(() => {});
			bounds.done();
			release();
			return plain(403, "The launch this git relay was opened for has ended.");
		}
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => {});
			bounds.done();
			release();
			return plain(502, `GitHub answered a git request for ${repository} with a redirect.`);
		}
		if (response.status === 401) {
			held.onUnauthorized?.();
			await response.body?.cancel().catch(() => {});
			bounds.done();
			release();
			return plain(
				503,
				held.authScheme === "bearer"
					? `Chopin's git token for ${repository} is being renewed. Try again.`
					: `GitHub refused Chopin's token for ${repository}. Try again.`,
				{ "retry-after": "1" },
			);
		}
		if (held.authScheme === "bearer" && response.status === 429) {
			let retryAfter = retryAfterOf(response, held.now()) ?? "5";
			let text = await readCappedBytes(response.body, 4096, held.abort.signal);
			bounds.done();
			release();
			let msg = text instanceof Uint8Array && text.byteLength > 0
				? new TextDecoder().decode(text).trim()
				: `This launch reached its git rate limit for ${repository}. Try again in ${retryAfter} seconds.`;
			return plain(429, msg, { "retry-after": retryAfter });
		}
		if (isRateLimited(response) || response.status >= 500) {
			let retryAfter = retryAfterOf(response, held.now()) ?? "60";
			await response.body?.cancel().catch(() => {});
			bounds.done();
			release();
			return plain(
				503,
				`GitHub is limiting or not answering requests for ${repository}. Try again in ${retryAfter} seconds.`,
				{ "retry-after": retryAfter },
			);
		}
		if (!response.ok) {
			let proxyText = held.authScheme === "bearer"
				? await readCappedBytes(response.body, 4096, held.abort.signal).catch(() => undefined)
				: undefined;
			if (!proxyText) await response.body?.cancel().catch(() => {});
			bounds.done();
			release();
			let proxyMessage = proxyText instanceof Uint8Array && proxyText.byteLength > 0
				? new TextDecoder().decode(proxyText).trim()
				: undefined;
			if (classified.kind === "lfs-batch") {
				let status = response.status === 404
					? 404
					: response.status === 413 || response.status === 415 || response.status === 422
					? response.status
					: 403;
				return lfsError(
					status,
					proxyMessage
						?? `GitHub refused a Git LFS download for ${repository} (${response.status}).`,
				);
			}
			let status = response.status === 404
				? 404
				: held.authScheme === "bearer"
						&& (response.status === 400 || response.status === 413 || response.status === 415)
				? response.status
				: 403;
			return plain(
				status,
				proxyMessage ?? `GitHub refused a git request for ${repository} (${response.status}).`,
			);
		}
		let returned = new Headers();
		for (let name of ["content-type", "cache-control"]) {
			let value = response.headers.get(name);
			if (value !== null) returned.set(name, value);
		}
		if (!response.body) {
			bounds.done();
			release();
			return new Response(null, { status: response.status, headers: returned });
		}
		return new Response(
			whenEnded(response.body, held.abort.signal, () => {
				bounds.done();
				release();
			}),
			{ status: response.status, headers: returned },
		);
	} catch (error) {
		release();
		throw error;
	}
}
