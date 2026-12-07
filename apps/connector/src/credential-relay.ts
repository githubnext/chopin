import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Server, ServerWebSocket } from "bun";
import { AI_LAUNCH_HEADER } from "@chopin/protocol/ai-credentials";
import { later } from "./background";

export const MCP_STANDIN_PREFIX = "chopin_relay_mcp_";
export const PLANNER_STANDIN_PREFIX = "chopin_relay_planner_";

export const DEFAULT_MAX_CREDENTIAL_CONCURRENT = 16;
export const DEFAULT_MAX_PLANNER_SOCKETS = 4;
export const DEFAULT_CREDENTIAL_HEADERS_MS = 60_000;
export const DEFAULT_WS_CONNECT_MS = 15_000;
export const DEFAULT_MAX_REPLAY_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;

const DECODED_RESPONSE_HEADERS = new Set([
	"content-encoding",
	"content-length",
	"transfer-encoding",
	"connection",
	"keep-alive",
	"set-cookie",
]);

const MCP_ALLOWED_REQUEST_HEADERS = new Set([
	"content-type",
	"accept",
	"mcp-session-id",
	"mcp-protocol-version",
	"last-event-id",
	AI_LAUNCH_HEADER,
]);

const BRIDGE_ALLOWED_REQUEST_HEADERS = new Set([
	"content-type",
	"accept",
	"mcp-session-id",
	"mcp-protocol-version",
	"last-event-id",
	"x-chopin-connector-version",
	"x-chopin-connector-protocol",
]);

const PRINTABLE_HEADER = /^[\x20-\x7e]{1,512}$/;
const BEARER = /^bearer\s+(\S+)$/i;

export type McpRelayToken = {
	token: string;
	expiresAt: number;
};

export type BridgeRelayOptions = {
	origin: string;
	token: () => string | undefined;
	maxConcurrent?: number;
	upstreamHeadersMs?: number;
	fetch?: typeof fetch;
};

export type RelayedBridge = {
	url: string;
	hostUrl: string;
	key: string;
	close(): void;
};

export type McpRelayOptions = {
	origin: string;
	token: () => McpRelayToken | undefined;
	refresh?: (signal: AbortSignal) => Promise<McpRelayToken | undefined>;
	maxConcurrent?: number;
	upstreamHeadersMs?: number;
	maxReplayBodyBytes?: number;
	fetch?: typeof fetch;
	now?: () => number;
};

export type RelayedMcp = {
	url: string;
	hostUrl: string;
	key: string;
	standIn: string;
	close(): void;
};

export type PlannerRelayOptions = {
	origin: string;
	token: () => string | undefined;
	refresh?: (signal: AbortSignal) => Promise<string | undefined>;
	maxSockets?: number;
	connectTimeoutMs?: number;
};

export type RelayedPlanner = {
	url: string;
	hostUrl: string;
	key: string;
	standIn: string;
	close(): void;
};

export type HeldBridge = {
	origin: string;
	token: () => string | undefined;
	fetch?: typeof fetch;
	maxConcurrent: number;
	upstreamHeadersMs: number;
	closed: boolean;
	inFlight: number;
	abort: AbortController;
};

export type HeldMcp = {
	origin: string;
	standInDigest: Buffer;
	token: () => McpRelayToken | undefined;
	refresh?: (signal: AbortSignal) => Promise<McpRelayToken | undefined>;
	refreshing?: Promise<McpRelayToken | undefined>;
	fetch?: typeof fetch;
	maxConcurrent: number;
	upstreamHeadersMs: number;
	maxReplayBodyBytes: number;
	now: () => number;
	closed: boolean;
	inFlight: number;
	abort: AbortController;
};

export type BridgedUpstreamWs = {
	ws: WebSocket;
	queued: Array<string | ArrayBuffer | Uint8Array>;
	closed?: { code: number; reason: string };
	client?: ServerWebSocket<PlannerSocketData>;
	released: boolean;
	release: () => void;
};

export type PlannerSocketData = {
	kind: "planner-relay";
	held: HeldPlanner;
	upstream: BridgedUpstreamWs;
};

export type HeldPlanner = {
	origin: string;
	wsUrl: string;
	httpUrl: string;
	standInDigest: Buffer;
	token: () => string | undefined;
	refresh?: (signal: AbortSignal) => Promise<string | undefined>;
	refreshing?: Promise<string | undefined>;
	maxSockets: number;
	connectTimeoutMs: number;
	closed: boolean;
	active: Set<BridgedUpstreamWs>;
	connecting: Set<WebSocket>;
	abort: AbortController;
};

function sha256(text: string): Buffer {
	return createHash("sha256").update(text, "utf8").digest();
}

export function formatRelayCredentialFile(url: string, token: string): string {
	return `${JSON.stringify({ url, token })}\n`;
}

export function mintStandIn(prefix: string): string {
	return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export function bearerMatches(header: string | null, expectedDigest: Buffer): boolean {
	if (!header) return false;
	let match = BEARER.exec(header.trim());
	if (!match?.[1]) return false;
	return timingSafeEqual(sha256(match[1]), expectedDigest);
}

function jsonRefusal(
	status: number,
	code: string,
	extraHeaders: Record<string, string> = {},
): Response {
	return Response.json(
		{ code },
		{
			status,
			headers: {
				"cache-control": "no-store",
				...extraHeaders,
			},
		},
	);
}

function unauthorizedChallenge(description?: string): Response {
	let detail = description
		? `, error_description="${description.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, "")}"`
		: "";
	return jsonRefusal(401, "invalid-token", {
		"www-authenticate": `Bearer realm="chopin-relay", error="invalid_token"${detail}`,
	});
}

function normalizeOrigin(raw: string): string {
	let parsed = new URL(raw);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Invalid relay upstream origin protocol: ${parsed.protocol}`);
	}
	return parsed.origin;
}

export function createHeldBridge(options: BridgeRelayOptions): HeldBridge {
	return {
		origin: normalizeOrigin(options.origin),
		token: options.token,
		...(options.fetch ? { fetch: options.fetch } : {}),
		maxConcurrent: options.maxConcurrent ?? DEFAULT_MAX_CREDENTIAL_CONCURRENT,
		upstreamHeadersMs: options.upstreamHeadersMs ?? DEFAULT_CREDENTIAL_HEADERS_MS,
		closed: false,
		inFlight: 0,
		abort: new AbortController(),
	};
}

export function closeHeldBridge(held: HeldBridge) {
	if (held.closed) return;
	held.closed = true;
	held.token = () => undefined;
	held.abort.abort();
}

export function createHeldMcp(options: McpRelayOptions, standIn: string): HeldMcp {
	return {
		origin: normalizeOrigin(options.origin),
		standInDigest: sha256(standIn),
		token: options.token,
		...(options.refresh ? { refresh: options.refresh } : {}),
		...(options.fetch ? { fetch: options.fetch } : {}),
		maxConcurrent: options.maxConcurrent ?? DEFAULT_MAX_CREDENTIAL_CONCURRENT,
		upstreamHeadersMs: options.upstreamHeadersMs ?? DEFAULT_CREDENTIAL_HEADERS_MS,
		maxReplayBodyBytes: options.maxReplayBodyBytes ?? DEFAULT_MAX_REPLAY_BODY_BYTES,
		now: options.now ?? Date.now,
		closed: false,
		inFlight: 0,
		abort: new AbortController(),
	};
}

export function closeHeldMcp(held: HeldMcp) {
	if (held.closed) return;
	held.closed = true;
	held.token = () => undefined;
	held.refresh = undefined;
	held.abort.abort();
}

export function createHeldPlanner(options: PlannerRelayOptions, standIn: string): HeldPlanner {
	let origin = normalizeOrigin(options.origin);
	let wsOrigin = origin.startsWith("https:")
		? `wss:${origin.slice("https:".length)}`
		: `ws:${origin.slice("http:".length)}`;
	return {
		origin,
		wsUrl: `${wsOrigin}/api/v1/agent`,
		httpUrl: `${origin}/api/v1/agent`,
		standInDigest: sha256(standIn),
		token: options.token,
		...(options.refresh ? { refresh: options.refresh } : {}),
		maxSockets: options.maxSockets ?? DEFAULT_MAX_PLANNER_SOCKETS,
		connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_MS,
		closed: false,
		active: new Set(),
		connecting: new Set(),
		abort: new AbortController(),
	};
}

function safeCloseCode(code: number | undefined): number {
	if (
		code === undefined
		|| !Number.isInteger(code)
		|| code < 1000
		|| code >= 5000
		|| code === 1005
		|| code === 1006
		|| code === 1015
	) {
		return 1000;
	}
	return code;
}

export function closeHeldPlanner(held: HeldPlanner) {
	if (held.closed) return;
	held.closed = true;
	held.token = () => undefined;
	held.refresh = undefined;
	held.abort.abort();
	for (let ws of held.connecting) {
		try {
			ws.close(1001, "launch-closed");
		} catch {}
	}
	held.connecting.clear();
	for (let pair of held.active) {
		try {
			pair.ws.close(1001, "launch-closed");
		} catch {}
		try {
			pair.client?.close(1001, "launch-closed");
		} catch {}
	}
	held.active.clear();
}

function filterResponseHeaders(upstream: Headers): Headers {
	let headers = new Headers();
	for (let [name, value] of upstream) {
		if (!DECODED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.append(name, value);
	}
	headers.set("cache-control", "no-store");
	return headers;
}

function buildBridgeHeaders(request: Request, realToken: string): Headers {
	let headers = new Headers();
	for (let [name, value] of request.headers) {
		let lower = name.toLowerCase();
		if (
			(BRIDGE_ALLOWED_REQUEST_HEADERS.has(lower) || lower.startsWith("x-chopin-machine-"))
			&& PRINTABLE_HEADER.test(value)
		) {
			headers.set(lower, value);
		}
	}
	headers.set("authorization", `Bearer ${realToken}`);
	headers.set("accept-encoding", "identity");
	return headers;
}

function buildMcpHeaders(request: Request, realToken: string): Headers {
	let headers = new Headers();
	for (let [name, value] of request.headers) {
		let lower = name.toLowerCase();
		if (MCP_ALLOWED_REQUEST_HEADERS.has(lower) && PRINTABLE_HEADER.test(value)) {
			headers.set(lower, value);
		}
	}
	headers.set("authorization", `Bearer ${realToken}`);
	headers.set("accept-encoding", "identity");
	return headers;
}

function wrapBodyWithRelease(
	body: ReadableStream<Uint8Array> | null,
	release: () => void,
	abortSignal: AbortSignal,
): ReadableStream<Uint8Array> | null {
	if (!body) {
		release();
		return null;
	}
	let reader = body.getReader();
	let done = false;
	let finish = () => {
		if (done) return;
		done = true;
		abortSignal.removeEventListener("abort", onAbort);
		release();
	};
	let onAbort = () => {
		void reader.cancel().catch(() => {});
		finish();
	};
	abortSignal.addEventListener("abort", onAbort, { once: true });
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				let chunk = await reader.read();
				if (chunk.done) {
					finish();
					controller.close();
					return;
				}
				controller.enqueue(chunk.value);
			} catch {
				finish();
				try {
					controller.close();
				} catch {}
			}
		},
		cancel() {
			void reader.cancel().catch(() => {});
			finish();
		},
	});
}

async function readBoundedBody(
	request: Request,
	maxBytes: number,
): Promise<{ buffered: true; bytes: Uint8Array<ArrayBuffer> } | { buffered: false }> {
	if (request.method === "GET" || request.method === "DELETE" || request.method === "HEAD") {
		return { buffered: true, bytes: new Uint8Array(0) };
	}
	let contentLength = request.headers.get("content-length");
	if (contentLength !== null) {
		let declared = Number(contentLength);
		if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
			return { buffered: false };
		}
	}
	if (!request.body) return { buffered: true, bytes: new Uint8Array(0) };
	let reader = request.body.getReader();
	let chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			let next = await reader.read();
			if (next.done) break;
			total += next.value.byteLength;
			if (total > maxBytes) {
				// Cannot safely rewind once past cap without re-streaming; callers can resend or raise cap.
				await reader.cancel().catch(() => {});
				return { buffered: false };
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	let out = new Uint8Array(total);
	let offset = 0;
	for (let chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { buffered: true, bytes: out };
}

export async function handleBridgeRelayRequest(
	request: Request,
	url: URL,
	rest: string,
	held: HeldBridge,
	fallbackFetch: typeof fetch,
): Promise<Response> {
	if (held.closed) return jsonRefusal(404, "no-launch");
	if (rest !== "" || url.search !== "") return jsonRefusal(404, "route");
	if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
		return jsonRefusal(405, "method-not-allowed", { allow: "POST, GET, DELETE" });
	}
	let realToken = held.token();
	if (!realToken) return jsonRefusal(401, "launch-ended");
	if (held.inFlight >= held.maxConcurrent) {
		return jsonRefusal(429, "too-many-requests", { "retry-after": "1" });
	}
	held.inFlight++;
	let released = false;
	let release = () => {
		if (released) return;
		released = true;
		held.inFlight = Math.max(0, held.inFlight - 1);
	};
	let send = held.fetch ?? fallbackFetch;
	let headerAbort = new AbortController();
	let headerTimer = later(
		"bridge relay upstream headers timeout",
		held.upstreamHeadersMs,
		() => headerAbort.abort(new Error("timeout")),
	);
	headerTimer.unref?.();
	try {
		let upstream = await send(`${held.origin}/connector/mcp`, {
			method: request.method,
			headers: buildBridgeHeaders(request, realToken),
			...(request.method === "GET"
				? {}
				: { body: request.body, duplex: "half" as const }),
			redirect: "manual",
			signal: AbortSignal.any([request.signal, held.abort.signal, headerAbort.signal]),
		});
		clearTimeout(headerTimer);
		if (held.closed) {
			await upstream.body?.cancel().catch(() => {});
			release();
			return jsonRefusal(404, "no-launch");
		}
		if (upstream.status >= 300 && upstream.status < 400) {
			await upstream.body?.cancel().catch(() => {});
			release();
			return jsonRefusal(502, "upstream-redirect");
		}
		let headers = filterResponseHeaders(upstream.headers);
		let body = wrapBodyWithRelease(upstream.body, release, held.abort.signal);
		return new Response(body, { status: upstream.status, headers });
	} catch {
		clearTimeout(headerTimer);
		release();
		return held.closed
			? jsonRefusal(404, "no-launch")
			: jsonRefusal(502, "chopin-unreachable");
	}
}

async function coalescedMcpRefresh(
	held: HeldMcp,
	signal: AbortSignal,
): Promise<McpRelayToken | undefined> {
	if (!held.refresh || held.closed) return undefined;
	if (!held.refreshing) {
		let work = held.refresh(AbortSignal.any([held.abort.signal, signal]))
			.catch(() => undefined)
			.finally(() => {
				if (held.refreshing === work) held.refreshing = undefined;
			});
		held.refreshing = work;
	}
	return await held.refreshing;
}

export async function handleMcpRelayRequest(
	request: Request,
	url: URL,
	rest: string,
	held: HeldMcp,
	fallbackFetch: typeof fetch,
): Promise<Response> {
	if (held.closed) return jsonRefusal(404, "no-launch");
	if (rest !== "" || url.search !== "") return jsonRefusal(404, "route");
	if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
		return jsonRefusal(405, "method-not-allowed", { allow: "POST, GET, DELETE" });
	}
	if (!bearerMatches(request.headers.get("authorization"), held.standInDigest)) {
		return unauthorizedChallenge("Unknown or mismatched launch stand-in.");
	}
	let current = held.token();
	if (!current || held.now() >= current.expiresAt) {
		if (!held.refresh) return unauthorizedChallenge("This launch's MCP token has expired.");
		current = await coalescedMcpRefresh(held, request.signal);
		if (!current || held.closed || held.now() >= current.expiresAt) {
			return held.closed
				? jsonRefusal(404, "no-launch")
				: unauthorizedChallenge("This launch's MCP token has expired.");
		}
	}
	if (held.inFlight >= held.maxConcurrent) {
		return jsonRefusal(429, "too-many-requests", { "retry-after": "1" });
	}
	held.inFlight++;
	let released = false;
	let release = () => {
		if (released) return;
		released = true;
		held.inFlight = Math.max(0, held.inFlight - 1);
	};
	let send = held.fetch ?? fallbackFetch;
	let bodyState = held.refresh && request.method === "POST"
		? await readBoundedBody(request, held.maxReplayBodyBytes)
		: { buffered: false as const };
	if (request.method === "POST" && held.refresh && !bodyState.buffered) {
		release();
		return jsonRefusal(413, "payload-too-large");
	}
	let attempt = async (realToken: string): Promise<Response> => {
		let headerAbort = new AbortController();
		let headerTimer = later(
			"mcp relay upstream headers timeout",
			held.upstreamHeadersMs,
			() => headerAbort.abort(new Error("timeout")),
		);
		headerTimer.unref?.();
		try {
			let bodyInit: { body?: BodyInit | null; duplex?: "half" } = request.method === "GET"
				? {}
				: bodyState.buffered
				? { body: bodyState.bytes }
				: { body: request.body, duplex: "half" };
			return await send(`${held.origin}/mcp`, {
				method: request.method,
				headers: buildMcpHeaders(request, realToken),
				...bodyInit,
				redirect: "manual",
				signal: AbortSignal.any([request.signal, held.abort.signal, headerAbort.signal]),
			});
		} finally {
			clearTimeout(headerTimer);
		}
	};
	try {
		let triedToken = current.token;
		let upstream = await attempt(triedToken);
		if (
			upstream.status === 401 && held.refresh && !held.closed
			&& (request.method !== "POST" || bodyState.buffered)
		) {
			let fresh = await coalescedMcpRefresh(held, request.signal);
			if (fresh && fresh.token !== triedToken && !held.closed) {
				await upstream.body?.cancel().catch(() => {});
				upstream = await attempt(fresh.token);
			}
		}
		if (held.closed) {
			await upstream.body?.cancel().catch(() => {});
			release();
			return jsonRefusal(404, "no-launch");
		}
		if (upstream.status >= 300 && upstream.status < 400) {
			await upstream.body?.cancel().catch(() => {});
			release();
			return jsonRefusal(502, "upstream-redirect");
		}
		let headers = filterResponseHeaders(upstream.headers);
		let body = wrapBodyWithRelease(upstream.body, release, held.abort.signal);
		return new Response(body, { status: upstream.status, headers });
	} catch {
		release();
		return held.closed
			? jsonRefusal(404, "no-launch")
			: jsonRefusal(502, "chopin-unreachable");
	}
}

async function coalescedPlannerRefresh(
	held: HeldPlanner,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (!held.refresh || held.closed) return undefined;
	if (!held.refreshing) {
		let work = held.refresh(AbortSignal.any([held.abort.signal, signal]))
			.catch(() => undefined)
			.finally(() => {
				if (held.refreshing === work) held.refreshing = undefined;
			});
		held.refreshing = work;
	}
	return await held.refreshing;
}

type UpstreamWsAttempt =
	| { ok: true; upstream: BridgedUpstreamWs }
	| { ok: false; status?: number };

function parseUpgradeStatus(message: string): number | undefined {
	let match = /Expected 101 status code:\s*(\d{3})/.exec(message);
	return match?.[1] ? Number(match[1]) : undefined;
}

function openUpstreamPlannerWs(
	held: HeldPlanner,
	realToken: string,
	protocols: string[],
	features: string | null,
	requestSignal: AbortSignal,
): Promise<UpstreamWsAttempt> {
	return new Promise(resolve => {
		let settled = false;
		let opened = false;
		let headers: Record<string, string> = {
			Authorization: `Bearer ${realToken}`,
			...(features ? { "x-chopin-agent-features": features } : {}),
		};
		let ws: WebSocket;
		try {
			let wsInit: { protocols?: string[]; headers: Record<string, string> } = {
				...(protocols.length ? { protocols } : {}),
				headers,
			};
			ws = new WebSocket(held.wsUrl, wsInit as unknown as string[]);
		} catch {
			resolve({ ok: false });
			return;
		}
		held.connecting.add(ws);
		let queued: Array<string | ArrayBuffer | Uint8Array> = [];
		let bridged: BridgedUpstreamWs | undefined;
		let timeout = later("planner relay upstream websocket connect", held.connectTimeoutMs, () => {
			if (settled) return;
			settled = true;
			cleanup();
			try {
				ws.close(1001, "connect-timeout");
			} catch {}
			resolve({ ok: false });
		});
		timeout.unref?.();
		let onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			try {
				ws.close(1001, "aborted");
			} catch {}
			resolve({ ok: false });
		};
		let signal = AbortSignal.any([held.abort.signal, requestSignal]);
		signal.addEventListener("abort", onAbort, { once: true });
		let cleanup = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
			held.connecting.delete(ws);
		};
		ws.addEventListener("open", () => {
			if (settled || held.closed) {
				cleanup();
				try {
					ws.close(1001, "launch-closed");
				} catch {}
				if (!settled) {
					settled = true;
					resolve({ ok: false });
				}
				return;
			}
			opened = true;
			settled = true;
			cleanup();
			let entry: BridgedUpstreamWs = {
				ws,
				queued,
				released: false,
				release() {
					if (entry.released) return;
					entry.released = true;
					held.active.delete(entry);
				},
			};
			bridged = entry;
			held.active.add(entry);
			resolve({ ok: true, upstream: entry });
		});
		ws.addEventListener("message", event => {
			let data = event.data;
			if (
				typeof data !== "string" && !(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)
			) {
				return;
			}
			if (bridged?.client) {
				if (bridged.client.readyState === 1) bridged.client.send(data);
			} else {
				queued.push(data);
			}
		});
		ws.addEventListener("error", event => {
			if (settled) return;
			settled = true;
			cleanup();
			let message = "message" in event && typeof event.message === "string" ? event.message : "";
			resolve({ ok: false, status: parseUpgradeStatus(message) });
		});
		ws.addEventListener("close", event => {
			if (!opened) {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ ok: false });
				return;
			}
			if (bridged) {
				let code = safeCloseCode(event.code);
				let reason = typeof event.reason === "string" ? event.reason : "";
				bridged.closed = { code, reason };
				if (bridged.client) {
					try {
						if (bridged.client.readyState === 1) bridged.client.close(code, reason);
					} catch {}
					bridged.release();
				}
			}
		});
	});
}

function probePlannerRefusal(
	held: HeldPlanner,
	realToken: string,
	protocols: string[],
	features: string | null,
	signal: AbortSignal,
): Promise<{ status: number; body: string; headers: Record<string, string> }> {
	return new Promise(resolve => {
		let target = new URL(held.httpUrl);
		let transport = target.protocol === "https:" ? httpsRequest : httpRequest;
		let headers: Record<string, string> = {
			Authorization: `Bearer ${realToken}`,
			Connection: "Upgrade",
			Upgrade: "websocket",
			"Sec-WebSocket-Version": "13",
			"Sec-WebSocket-Key": randomBytes(16).toString("base64"),
			...(protocols.length ? { "Sec-WebSocket-Protocol": protocols.join(", ") } : {}),
			...(features ? { "x-chopin-agent-features": features } : {}),
		};
		let req = transport(target, {
			headers,
			signal: AbortSignal.any([signal, held.abort.signal, AbortSignal.timeout(5_000)]),
		});
		req.once("upgrade", (_res, socket) => {
			socket.destroy();
			resolve({ status: 502, body: "Chopin upgrade state changed; try again.", headers: {} });
		});
		req.once("response", res => {
			let status = res.statusCode ?? 502;
			let body = "";
			res.setEncoding("utf8");
			let done = () => {
				req.destroy();
				let safeBody = body.slice(0, 4096).replaceAll(realToken, "[redacted]");
				let outHeaders: Record<string, string> = { "cache-control": "no-store" };
				let retryAfter = res.headers["retry-after"];
				if (typeof retryAfter === "string" && PRINTABLE_HEADER.test(retryAfter)) {
					outHeaders["retry-after"] = retryAfter;
				}
				let contentType = res.headers["content-type"];
				if (typeof contentType === "string" && PRINTABLE_HEADER.test(contentType)) {
					outHeaders["content-type"] = contentType;
				}
				resolve({ status, body: safeBody, headers: outHeaders });
			};
			res.on("data", chunk => {
				body += chunk;
				if (body.length >= 4096) done();
			});
			res.once("end", done);
			res.once("error", done);
		});
		req.once("error", () => {
			resolve({
				status: 502,
				body: "Chopin unreachable.",
				headers: { "cache-control": "no-store" },
			});
		});
		req.end();
	});
}

export async function handlePlannerRelayUpgrade(
	request: Request,
	url: URL,
	rest: string,
	held: HeldPlanner,
	server: Server<PlannerSocketData>,
): Promise<Response | undefined> {
	if (held.closed) return jsonRefusal(404, "no-launch");
	if (rest !== "" || url.search !== "") return jsonRefusal(404, "route");
	if (request.method !== "GET") {
		return jsonRefusal(405, "method-not-allowed", { allow: "GET" });
	}
	if (!bearerMatches(request.headers.get("authorization"), held.standInDigest)) {
		return unauthorizedChallenge("Unknown or mismatched Planner stand-in.");
	}
	let upgradeHeader = request.headers.get("upgrade")?.trim().toLowerCase();
	if (upgradeHeader !== "websocket") {
		return jsonRefusal(426, "upgrade-required", { upgrade: "websocket" });
	}
	if (held.active.size + held.connecting.size >= held.maxSockets) {
		return jsonRefusal(429, "too-many-connections", { "retry-after": "1" });
	}
	let realToken = held.token();
	if (!realToken) {
		return unauthorizedChallenge("This Planner credential has expired or isn't valid any more.");
	}
	let rawProto = request.headers.get("sec-websocket-protocol");
	let protocols = rawProto && PRINTABLE_HEADER.test(rawProto)
		? rawProto.split(",").map(s => s.trim()).filter(Boolean).slice(0, 8)
		: [];
	let rawFeatures = request.headers.get("x-chopin-agent-features");
	let features = rawFeatures && PRINTABLE_HEADER.test(rawFeatures) ? rawFeatures : null;

	let triedToken = realToken;
	let attempt = await openUpstreamPlannerWs(held, triedToken, protocols, features, request.signal);
	if (!attempt.ok && attempt.status === 401 && held.refresh && !held.closed) {
		let fresh = await coalescedPlannerRefresh(held, request.signal);
		if (fresh && fresh !== triedToken && !held.closed) {
			triedToken = fresh;
			attempt = await openUpstreamPlannerWs(held, triedToken, protocols, features, request.signal);
		}
	}
	if (held.closed) {
		if (attempt.ok) {
			try {
				attempt.upstream.ws.close(1001, "launch-closed");
			} catch {}
			attempt.upstream.release();
		}
		return jsonRefusal(404, "no-launch");
	}
	if (!attempt.ok) {
		let probed = await probePlannerRefusal(held, triedToken, protocols, features, request.signal);
		if (held.closed) return jsonRefusal(404, "no-launch");
		return new Response(probed.body, {
			status: probed.status,
			headers: { "cache-control": "no-store", ...probed.headers },
		});
	}
	let upstream = attempt.upstream;
	let negotiated = upstream.ws.protocol;
	let upgraded = server.upgrade(request, {
		...(negotiated ? { headers: { "sec-websocket-protocol": negotiated } } : {}),
		data: { kind: "planner-relay", held, upstream },
	});
	if (!upgraded) {
		try {
			upstream.ws.close(1000, "client-upgrade-failed");
		} catch {}
		upstream.release();
		return jsonRefusal(400, "upgrade-failed");
	}
	return undefined;
}

export const plannerRelayWebSocket = {
	maxPayloadLength: DEFAULT_MAX_WS_PAYLOAD_BYTES,
	idleTimeout: 0,
	sendPings: true,
	open(ws: ServerWebSocket<PlannerSocketData>) {
		let { held, upstream } = ws.data;
		if (held.closed) {
			try {
				upstream.ws.close(1001, "launch-closed");
			} catch {}
			upstream.release();
			try {
				ws.close(1001, "launch-closed");
			} catch {}
			return;
		}
		upstream.client = ws;
		let pending = upstream.queued.splice(0);
		for (let frame of pending) {
			if (ws.readyState === 1) ws.send(frame);
		}
		if (upstream.closed) {
			try {
				if (ws.readyState === 1) ws.close(upstream.closed.code, upstream.closed.reason);
			} catch {}
			upstream.release();
		}
	},
	message(ws: ServerWebSocket<PlannerSocketData>, message: string | Buffer) {
		let { held, upstream } = ws.data;
		if (held.closed) {
			try {
				ws.close(1001, "launch-closed");
			} catch {}
			return;
		}
		if (upstream.ws.readyState === 1) {
			upstream.ws.send(typeof message === "string" ? message : new Uint8Array(message));
		}
	},
	close(ws: ServerWebSocket<PlannerSocketData>, code: number, reason: string) {
		let { upstream } = ws.data;
		upstream.client = undefined;
		try {
			if (upstream.ws.readyState === 0 || upstream.ws.readyState === 1) {
				upstream.ws.close(safeCloseCode(code), reason);
			}
		} catch {}
		upstream.release();
	},
};
