/**
 * Chopin's git proxy: `<origin>/git/<owner>/<repo>` speaks git's smart HTTP protocol to a launch on
 * a pool machine, and only for that launch's own repository. It runs as a process of its own, which
 * holds the git audience's public keys and the installation tokens it reaches GitHub with, and
 * nothing that signs, no session store and no person's credentials: Chopin's server decides, on
 * every request, whether the git token names a live launch (`access.ts`).
 *
 * Phase 3a serves fetches: `info/refs?service=git-upload-pack` and `git-upload-pack`. Pushes and
 * Git LFS go to handlers a later phase adds; until then they are refused. Every match is exact: the
 * method, the endpoint after the repository, the `service` query and the content type.
 */

import type { KeyObject } from "node:crypto";

import type { AccessContext, GitAccessCheck } from "./access";
import { AUDIENCES, readLaunchToken } from "../auth/launch-token-read";
import { type ProxyInstallationTokens, SignerRefusal } from "./installation-tokens";
import { launchKey, LaunchLimits } from "./limits";
import { namesRepository, parseGitPath } from "./paths";
import { PktLineError } from "./pkt-line";
import {
	type BodyLimits,
	checkedStart,
	RefusedRequest,
	uploadRequestBody,
	upstreamHeaders,
} from "./upload-pack";
import {
	type GitHubUpstream,
	isRateLimited,
	retryAfterOf,
	type UpstreamEndpoint,
	UpstreamError,
} from "./upstream";

/** A handler a later phase adds for a request the proxy has already admitted. */
export type AdmittedHandler = (request: Request, context: AccessContext) => Promise<Response>;

/** How long GitHub may take to answer a request's headers. */
export const UPSTREAM_HEADERS_MS = 60_000;
/** How long one request to GitHub may last, its whole answer included. */
export const UPSTREAM_TOTAL_MS = 60 * 60_000;
/** The most requests the proxy has in flight at once, across every launch. */
export const MAX_IN_FLIGHT = 256;

/**
 * What ends a request to GitHub: the client going away, GitHub not answering its headers within
 * `headersMs`, or the whole exchange passing `totalMs`. `why` says which, once one has.
 */
export function upstreamBounds(
	client: AbortSignal,
	headersMs = UPSTREAM_HEADERS_MS,
	totalMs = UPSTREAM_TOTAL_MS,
) {
	let controller = new AbortController();
	let why: RefusedRequest | undefined;
	let stop = (reason: RefusedRequest) => {
		why ??= reason;
		controller.abort(reason);
	};
	let onClient = () => stop(new RefusedRequest(499, "The client went away."));
	if (client.aborted) onClient();
	else client.addEventListener("abort", onClient, { once: true });
	let headers: ReturnType<typeof setTimeout> | undefined = setTimeout(
		() => stop(new RefusedRequest(504, "GitHub didn't answer in time. Try again.")),
		headersMs,
	);
	let total = setTimeout(
		() => stop(new RefusedRequest(504, "The fetch took longer than the proxy allows.")),
		totalMs,
	);
	return {
		signal: controller.signal,
		get why() {
			return why;
		},
		/** GitHub answered its headers. */
		answered() {
			clearTimeout(headers);
			headers = undefined;
		},
		/** The exchange ended, however it ended. */
		done() {
			clearTimeout(headers);
			clearTimeout(total);
			client.removeEventListener("abort", onClient);
		},
	};
}

export type GitProxyDeps = BodyLimits & {
	/** The most requests in flight at once across every launch; `MAX_IN_FLIGHT` by default. */
	maxInFlight?: number;
	/** How long GitHub may take to answer headers, and a whole request; the constants by default. */
	upstreamHeadersMs?: number;
	upstreamTotalMs?: number;
	/** Chopin's public origin; a git token's `aud` is this plus `/git`. */
	origin: string;
	/** The git audience's public keys that verify, by key ID. */
	keys: () => ReadonlyMap<string, KeyObject>;
	access: GitAccessCheck;
	tokens: Pick<ProxyInstallationTokens, "get" | "forget">;
	upstream: GitHubUpstream;
	limits?: LaunchLimits;
	now?: () => number;
	log?: (line: string) => void;
	/** Pushes, once served: the `git-receive-pack` advertisement and the push itself. */
	write?: { advert: AdmittedHandler; receivePack: AdmittedHandler };
	/** Git LFS's batch API, once served. */
	lfs?: { batch: AdmittedHandler };
};

/** The proxy's own short answers, which hold nothing open once made. */
const own = new WeakSet<Response>();

/** A plain-text answer, which git shows its user. */
function says(status: number, message: string, headers: Record<string, string> = {}): Response {
	let response = new Response(`${message}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			...headers,
		},
	});
	own.add(response);
	return response;
}

/** The git token a request carries, as a bearer or as the password of Basic credentials. */
export function presentedToken(request: Request): string | undefined {
	let authorization = request.headers.get("authorization");
	if (!authorization) return undefined;
	let [scheme, value, extra] = authorization.trim().split(/\s+/);
	if (!value || extra !== undefined) return undefined;
	if (scheme?.toLowerCase() === "bearer") return value;
	if (scheme?.toLowerCase() !== "basic") return undefined;
	let decoded: string;
	try {
		decoded = Buffer.from(value, "base64").toString("utf8");
	} catch {
		return undefined;
	}
	let colon = decoded.indexOf(":");
	return colon < 0 ? undefined : decoded.slice(colon + 1) || undefined;
}

type Endpoint =
	| { kind: "advert"; upstream: UpstreamEndpoint }
	| { kind: "upload-pack"; upstream: UpstreamEndpoint }
	| { kind: "receive-advert" }
	| { kind: "receive-pack" }
	| { kind: "lfs-batch" };

/** Which of the proxy's endpoints a request is, matched exactly; or the answer that refuses it. */
function classify(request: Request, url: URL, endpoint: string): Endpoint | Response {
	let method = request.method;
	let type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
	if (endpoint === "info/refs") {
		if (method !== "GET") return says(405, "Only GET reads info/refs.", { allow: "GET" });
		if (url.search === "?service=git-upload-pack") {
			return { kind: "advert", upstream: "info/refs?service=git-upload-pack" };
		}
		if (url.search === "?service=git-receive-pack") return { kind: "receive-advert" };
		return says(403, "Chopin's git proxy speaks git's smart HTTP protocol only.");
	}
	if (method !== "POST") return says(405, `Only POST reaches ${endpoint}.`, { allow: "POST" });
	if (endpoint === "git-upload-pack") {
		if (type !== "application/x-git-upload-pack-request") {
			return says(415, "A fetch is sent as application/x-git-upload-pack-request.");
		}
		return { kind: "upload-pack", upstream: "git-upload-pack" };
	}
	if (endpoint === "git-receive-pack") {
		if (type !== "application/x-git-receive-pack-request") {
			return says(415, "A push is sent as application/x-git-receive-pack-request.");
		}
		return { kind: "receive-pack" };
	}
	return { kind: "lfs-batch" };
}

/** Who a request was for, in an audit line: IDs only, never a token. */
function who(context: AccessContext): string {
	let launch = context.launch.kind === "run" ? `run ${context.launch.runId}` : "planner";
	return `${launch} on machine ${context.machineId} in ${context.repository.owner}/`
		+ `${context.repository.name} (repository ${context.repository.id}), document `
		+ `${context.documentId}, for user ${context.userId}`;
}

/** How a streamed answer ended. */
type Outcome = "sent" | "cut off" | "cancelled by the client";

/** `body` as it streams, with `end` called once when it finishes, fails or is cancelled. */
function whenEnded(
	body: ReadableStream<Uint8Array>,
	end: (outcome: Outcome) => void,
): ReadableStream<Uint8Array> {
	let reader = body.getReader();
	let over = false;
	let once = (outcome: Outcome) => {
		if (over) return;
		over = true;
		end(outcome);
	};
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				let { done, value } = await reader.read();
				if (done) {
					controller.close();
					once("sent");
				} else controller.enqueue(value);
			} catch (error) {
				controller.error(error);
				once("cut off");
			}
		},
		cancel(reason) {
			once("cancelled by the client");
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });
}

/** `response` with its body passed through `whenEnded`, or `end` called now if it has none. */
function endingWith(response: Response, end: (outcome: Outcome) => void): Response {
	if (!response.body) {
		end("sent");
		return response;
	}
	return new Response(whenEnded(response.body, end), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

export type GitProxy = {
	fetch(request: Request): Promise<Response>;
	/** Refuses new requests, and resolves once those in flight end or `ms` passes. */
	drain(ms: number): Promise<void>;
	/** How many requests are in flight. */
	inFlight(): number;
};

export function createGitProxy(deps: GitProxyDeps): GitProxy {
	let limits = deps.limits ?? new LaunchLimits();
	let now = deps.now ?? Date.now;
	let log = deps.log ?? console.info;
	let aud = deps.origin + AUDIENCES.git.path;
	let draining = false;
	let inFlight = 0;
	let idle: (() => void)[] = [];

	function ended() {
		inFlight--;
		if (inFlight === 0) { for (let wake of idle.splice(0)) wake(); }
	}

	/**
	 * GitHub's answer for the client: a fetch's own answer streams through with its content type
	 * and caching alone; a refusal, a limit or an outage gets words git shows, and a redirect is
	 * never followed. `done` runs once the answer's body has ended, however it ends.
	 */
	function relay(
		response: Response,
		context: AccessContext,
		kind: Endpoint["kind"],
		done: () => void,
	): Response {
		let repository = `${context.repository.owner}/${context.repository.name}`;
		if (response.status >= 300 && response.status < 400) {
			void response.body?.cancel();
			done();
			return says(502, `GitHub answered a fetch of ${repository} with a redirect.`);
		}
		if (isRateLimited(response) || response.status >= 500) {
			let retryAfter = retryAfterOf(response, now()) ?? "60";
			void response.body?.cancel();
			done();
			return says(
				503,
				`GitHub is limiting or not answering requests for ${repository}. Try again in `
					+ `${retryAfter} seconds.`,
				{ "retry-after": retryAfter },
			);
		}
		if (response.status === 401) {
			deps.tokens.forget(context.repository.id);
			void response.body?.cancel();
			done();
			return says(503, `GitHub refused Chopin's token for ${repository}. Try again.`, {
				"retry-after": "1",
			});
		}
		if (!response.ok) {
			void response.body?.cancel();
			done();
			return says(
				response.status === 404 ? 404 : 403,
				`GitHub refused a fetch of ${repository} (${response.status}).`,
			);
		}
		let headers: Record<string, string> = {};
		for (let name of ["content-type", "cache-control"]) {
			let value = response.headers.get(name);
			if (value !== null) headers[name] = value;
		}
		let bytes = 0;
		let counted = new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.length;
				controller.enqueue(chunk);
			},
		});
		return endingWith(
			new Response(response.body?.pipeThrough(counted) ?? null, {
				status: response.status,
				headers,
			}),
			outcome => {
				if (kind === "upload-pack") {
					log(`chopin: git fetch for ${who(context)}: ${outcome}, ${bytes} bytes`);
				}
				done();
			},
		);
	}

	async function serve(request: Request): Promise<Response> {
		let url = new URL(request.url);
		let path = parseGitPath(url.pathname);
		if (!path) {
			return says(404, "unknown repository path: Chopin serves /git/<owner>/<repo> alone.");
		}
		let endpoint = classify(request, url, path.endpoint);
		if (endpoint instanceof Response) return endpoint;
		let token = presentedToken(request);
		if (!token) {
			return says(401, "Chopin's git proxy needs this launch's git token.", {
				"www-authenticate": 'Basic realm="Chopin git"',
			});
		}
		let claims = readLaunchToken(token, "git", aud, deps.keys(), now());
		if (!claims) {
			return says(401, "This git token isn't one Chopin gave, or it has expired.", {
				"www-authenticate": 'Basic realm="Chopin git"',
			});
		}
		let decision = await deps.access.check(token);
		if (!decision.ok) {
			log(
				`chopin: git request refused for machine ${claims.machineId}, document `
					+ `${claims.documentId}, for user ${claims.userId}: ${decision.refusal.error}`,
			);
			return says(decision.refusal.status, decision.refusal.message);
		}
		let context = decision.context;
		if (
			context.machineId !== claims.machineId || context.documentId !== claims.documentId
			|| context.userId !== claims.userId
		) throw new Error("Chopin's server answered for another launch");
		let release = limits.enter(launchKey(context));
		if (!release) {
			return says(
				429,
				"This launch already has its most git requests in flight. Try again when one ends.",
				{ "retry-after": "1" },
			);
		}
		let handed = false;
		try {
			if (endpoint.kind === "receive-advert" || endpoint.kind === "receive-pack") {
				if (!deps.write) {
					return says(403, "Pushes through Chopin's git proxy aren't on yet.");
				}
				handed = true;
				return await withRelease(
					endpoint.kind === "receive-advert"
						? deps.write.advert(request, context)
						: deps.write.receivePack(request, context),
					release,
				);
			}
			if (endpoint.kind === "lfs-batch") {
				if (!deps.lfs) return says(403, "Git LFS through Chopin's git proxy isn't on yet.");
				handed = true;
				return await withRelease(deps.lfs.batch(request, context), release);
			}
			let installation = await deps.tokens.get({
				gitToken: token,
				repositoryId: context.repository.id,
				userId: context.userId,
				permissions: "read",
			});
			let stored = `${context.repository.owner}/${context.repository.name}`;
			let fullName = await deps.upstream.fullName(context.repository.id, installation.token);
			if (!fullName) {
				return says(404, `GitHub doesn't show ${stored} to Chopin's GitHub App.`);
			}
			if (!namesRepository(path, stored) && !namesRepository(path, fullName)) {
				return says(
					404,
					`unknown repository path: this launch's repository is ${fullName}.`,
				);
			}
			let body = endpoint.kind === "upload-pack"
				? await checkedStart(uploadRequestBody(request, deps))
				: undefined;
			// The launch, its machine, its person and their push access are asked again right before
			// GitHub is, so neither a kept token nor the wait for the body above stands in for them.
			let current = await deps.access.check(token);
			if (!current.ok || current.context.repository.id !== context.repository.id) {
				void body?.cancel();
				let refusal = current.ok
					? { status: 403, message: "This launch's repository changed." }
					: current.refusal;
				return says(refusal.status, refusal.message);
			}
			let bounds = upstreamBounds(request.signal, deps.upstreamHeadersMs, deps.upstreamTotalMs);
			let response: Response;
			try {
				response = await deps.upstream.git(fullName, endpoint.upstream, installation.token, {
					method: body ? "POST" : "GET",
					headers: upstreamHeaders(request, !!body),
					...(body ? { body } : {}),
					signal: bounds.signal,
				});
			} catch (error) {
				bounds.done();
				let cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
				if (cause instanceof RefusedRequest || cause instanceof PktLineError) throw cause;
				if (bounds.why) throw bounds.why;
				throw error;
			}
			bounds.answered();
			handed = true;
			return relay(response, context, endpoint.kind, () => {
				bounds.done();
				release();
			});
		} finally {
			if (!handed) release();
		}
	}

	async function withRelease(answer: Promise<Response>, release: () => void): Promise<Response> {
		try {
			return endingWith(await answer, release);
		} catch (error) {
			release();
			throw error;
		}
	}

	return {
		async fetch(request) {
			if (draining) {
				return says(503, "Chopin's git proxy is restarting. Try again.", { "retry-after": "1" });
			}
			// Bounded before anything is asked of Chopin's server or GitHub.
			if (inFlight >= (deps.maxInFlight ?? MAX_IN_FLIGHT)) {
				return says(503, "Chopin's git proxy is busy. Try again.", { "retry-after": "1" });
			}
			inFlight++;
			let response: Response;
			try {
				response = await serve(request);
			} catch (error) {
				ended();
				if (error instanceof RefusedRequest) return says(error.status, error.message);
				if (error instanceof PktLineError) {
					return says(400, `This isn't a git fetch request the proxy serves: ${error.message}.`);
				}
				if (error instanceof SignerRefusal) return says(error.status, error.message);
				if (error instanceof UpstreamError) {
					return says(503, "GitHub isn't answering Chopin right now. Try again.", {
						"retry-after": error.retryAfter ?? "5",
					});
				}
				console.error("chopin: the git proxy failed a request -", error);
				return says(503, "Chopin's git proxy couldn't serve this request. Try again.", {
					"retry-after": "5",
				});
			}
			if (own.has(response)) {
				ended();
				return response;
			}
			return endingWith(response, ended);
		},
		drain(ms) {
			draining = true;
			if (inFlight === 0) return Promise.resolve();
			return new Promise(resolve => {
				let timer = setTimeout(resolve, ms);
				idle.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
		inFlight: () => inFlight,
	};
}
