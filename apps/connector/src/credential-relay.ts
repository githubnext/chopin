import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type ClientRequest, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import type { Server, ServerWebSocket } from "bun";
import { AI_LAUNCH_HEADER } from "@chopin/protocol/ai-credentials";
import { CONNECTOR_PROTOCOL_HEADER, CONNECTOR_VERSION_HEADER } from "@chopin/protocol/connector";
import { background, later } from "./background";

export const MCP_STANDIN_PREFIX = "chopin_relay_mcp_";
export const PLANNER_STANDIN_PREFIX = "chopin_relay_planner_";
/** Matches `AGENT_FEATURES_HEADER` in `@chopin/agent-link` (`packages/agent-link/src/protocol.ts`). */
export const AGENT_FEATURES_HEADER = "chopin-agent-features";

export const DEFAULT_MAX_CREDENTIAL_CONCURRENT = 16;
export const DEFAULT_MAX_PLANNER_SOCKETS = 4;
export const DEFAULT_CREDENTIAL_HEADERS_MS = 60_000;
export const DEFAULT_WS_CONNECT_MS = 15_000;
export const DEFAULT_MAX_REPLAY_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_WS_QUEUE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WS_CLOSE_MS = 2_000;

const WS_ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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
	CONNECTOR_VERSION_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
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
	closeTimeoutMs?: number;
	maxQueueBytes?: number;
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
	protocol: string;
	send(data: string | Uint8Array): void;
	close(code: number, reason: string): void;
	destroy(): void;
	queued: Array<string | Uint8Array>;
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
	httpUrl: string;
	standInDigest: Buffer;
	token: () => string | undefined;
	refresh?: (signal: AbortSignal) => Promise<string | undefined>;
	refreshing?: Promise<string | undefined>;
	maxSockets: number;
	connectTimeoutMs: number;
	closeTimeoutMs: number;
	maxQueueBytes: number;
	closed: boolean;
	slots: number;
	active: Set<BridgedUpstreamWs>;
	connecting: Set<ClientRequest>;
	abort: AbortController;
};

function sha256(text: string): Buffer {
	return createHash("sha256").update(text, "utf8").digest();
}

export function formatRelayCredentialFile(url: string, token: string): string {
	return `${JSON.stringify({ url, token })}\n`;
}

export function relayProxySidecarPath(file: string): string {
	return `${file}.proxy`;
}

export function formatRelayProxySidecar(proxy: string): string {
	return `${proxy}\n`;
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
	return {
		origin,
		httpUrl: `${origin}/api/v1/agent`,
		standInDigest: sha256(standIn),
		token: options.token,
		...(options.refresh ? { refresh: options.refresh } : {}),
		maxSockets: options.maxSockets ?? DEFAULT_MAX_PLANNER_SOCKETS,
		connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_MS,
		closeTimeoutMs: options.closeTimeoutMs ?? DEFAULT_WS_CLOSE_MS,
		maxQueueBytes: options.maxQueueBytes ?? DEFAULT_MAX_WS_QUEUE_BYTES,
		closed: false,
		slots: 0,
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
	for (let req of held.connecting) {
		try {
			req.destroy();
		} catch {}
	}
	held.connecting.clear();
	let active = held.active;
	held.active = new Set();
	for (let pair of active) {
		try {
			pair.client?.close(1001, "launch-closed");
		} catch {}
		try {
			pair.destroy();
		} catch {}
	}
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
			(BRIDGE_ALLOWED_REQUEST_HEADERS.has(lower) || lower.startsWith("chopin-connector-"))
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
		background("cancel relayed response body on abort", reader.cancel().catch(() => {}));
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
			background("cancel relayed response body", reader.cancel().catch(() => {}));
			finish();
		},
	});
}

async function readBoundedBody(
	request: Request,
	maxBytes: number,
	signal: AbortSignal,
): Promise<{ buffered: true; bytes: Uint8Array<ArrayBuffer> } | { buffered: false }> {
	if (request.method === "GET" || request.method === "DELETE" || request.method === "HEAD") {
		return { buffered: true, bytes: new Uint8Array(0) };
	}
	if (signal.aborted) throw new Error("aborted");
	let contentLength = request.headers.get("content-length");
	if (contentLength !== null) {
		let declared = Number(contentLength);
		if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
			return { buffered: false };
		}
	}
	if (!request.body) return { buffered: true, bytes: new Uint8Array(0) };
	let reader = request.body.getReader();
	let onAbort = () => {
		background("cancel relayed request body on abort", reader.cancel().catch(() => {}));
	};
	signal.addEventListener("abort", onAbort, { once: true });
	let chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			if (signal.aborted) throw new Error("aborted");
			let next = await reader.read();
			if (signal.aborted) throw new Error("aborted");
			if (next.done) break;
			total += next.value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return { buffered: false };
			}
			chunks.push(next.value);
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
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
		let refresh = held.refresh;
		let work: Promise<McpRelayToken | undefined> | undefined;
		work = (async () => {
			try {
				await Promise.resolve();
				return await refresh(AbortSignal.any([held.abort.signal, signal]));
			} catch {
				return undefined;
			} finally {
				if (held.refreshing === work) held.refreshing = undefined;
			}
		})();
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
	try {
		let bodyAbort = new AbortController();
		let bodyTimer = later(
			"mcp relay request body timeout",
			held.upstreamHeadersMs,
			() => bodyAbort.abort(new Error("timeout")),
		);
		bodyTimer.unref?.();
		let bodyState: { buffered: true; bytes: Uint8Array<ArrayBuffer> } | { buffered: false };
		try {
			bodyState = held.refresh && request.method === "POST"
				? await readBoundedBody(
					request,
					held.maxReplayBodyBytes,
					AbortSignal.any([request.signal, held.abort.signal, bodyAbort.signal]),
				)
				: { buffered: false as const };
		} finally {
			clearTimeout(bodyTimer);
		}
		if (held.closed) {
			release();
			return jsonRefusal(404, "no-launch");
		}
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
		let refresh = held.refresh;
		let work: Promise<string | undefined> | undefined;
		work = (async () => {
			try {
				await Promise.resolve();
				return await refresh(AbortSignal.any([held.abort.signal, signal]));
			} catch {
				return undefined;
			} finally {
				if (held.refreshing === work) held.refreshing = undefined;
			}
		})();
		held.refreshing = work;
	}
	return await held.refreshing;
}

/** Encodes one masked RFC 6455 client-to-server WebSocket frame. */
function encodeClientFrame(opcode: number, payload: Uint8Array): Buffer {
	let len = payload.byteLength;
	let headerLen = len < 126 ? 2 : len <= 0xffff ? 4 : 10;
	let out = Buffer.allocUnsafe(headerLen + 4 + len);
	out[0] = 0x80 | (opcode & 0x0f);
	if (len < 126) {
		out[1] = 0x80 | len;
	} else if (len <= 0xffff) {
		out[1] = 0x80 | 126;
		out.writeUInt16BE(len, 2);
	} else {
		out[1] = 0x80 | 127;
		out.writeBigUInt64BE(BigInt(len), 2);
	}
	let mask = randomBytes(4);
	mask.copy(out, headerLen);
	let bodyOffset = headerLen + 4;
	for (let i = 0; i < len; i++) {
		out[bodyOffset + i] = payload[i]! ^ mask[i & 3]!;
	}
	return out;
}

function encodeClosePayload(code: number, reason: string): Buffer {
	let safe = safeCloseCode(code);
	let reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123);
	let out = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
	out.writeUInt16BE(safe, 0);
	reasonBytes.copy(out, 2);
	return out;
}

function wrapUpstreamWsSocket(
	held: HeldPlanner,
	socket: Duplex,
	head: Buffer,
	protocol: string,
	releaseSlot: () => void,
): BridgedUpstreamWs {
	let queued: Array<string | Uint8Array> = [];
	let queuedBytes = 0;
	let recv: Buffer = Buffer.alloc(0);
	let fragOpcode: number | undefined;
	let fragChunks: Buffer[] = [];
	let fragBytes = 0;
	let closeSent = false;
	let socketDone = false;
	let closeTimer: ReturnType<typeof setTimeout> | undefined;

	let armCloseDeadline = () => {
		if (closeTimer || socket.destroyed) return;
		closeTimer = later("force-close planner relay upstream socket", held.closeTimeoutMs, () => {
			closeTimer = undefined;
			socket.destroy();
		});
		closeTimer.unref?.();
	};

	let entry: BridgedUpstreamWs = {
		protocol,
		queued,
		released: false,
		send(data) {
			if (socketDone || socket.destroyed) return;
			let opcode = typeof data === "string" ? 0x1 : 0x2;
			let payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
			if (payload.byteLength > DEFAULT_MAX_WS_PAYLOAD_BYTES) return;
			let frame = encodeClientFrame(opcode, payload);
			if (socket.writableLength + frame.byteLength > held.maxQueueBytes) {
				try {
					if (entry.client?.readyState === 1) entry.client.close(1011, "upstream-backpressure");
				} catch {}
				entry.destroy();
				return;
			}
			try {
				socket.write(frame);
			} catch {
				entry.destroy();
			}
		},
		close(code, reason) {
			if (socket.destroyed) {
				entry.release();
				return;
			}
			if (!closeSent) {
				closeSent = true;
				try {
					socket.write(encodeClientFrame(0x8, encodeClosePayload(code, reason)));
					armCloseDeadline();
				} catch {
					entry.destroy();
				}
			} else {
				armCloseDeadline();
			}
		},
		destroy() {
			socketDone = true;
			clearTimeout(closeTimer);
			closeTimer = undefined;
			if (socket.destroyed) {
				entry.release();
			} else {
				socket.destroy();
			}
		},
		release() {
			if (entry.released) return;
			entry.released = true;
			clearTimeout(closeTimer);
			closeTimer = undefined;
			held.active.delete(entry);
			releaseSlot();
		},
	};

	let finishUpstream = (code: number, reason: string) => {
		if (socketDone) return;
		socketDone = true;
		let safe = safeCloseCode(code);
		entry.closed = { code: safe, reason };
		if (entry.client) {
			try {
				if (entry.client.readyState === 1) entry.client.close(safe, reason);
			} catch {}
		}
		if (socket.destroyed) entry.release();
		else socket.destroy();
	};

	let deliver = (frame: string | Uint8Array) => {
		let size = typeof frame === "string" ? Buffer.byteLength(frame, "utf8") : frame.byteLength;
		if (entry.client) {
			if (entry.client.readyState !== 1) return;
			if (entry.client.getBufferedAmount() + size > held.maxQueueBytes) {
				try {
					entry.client.close(1008, "slow-consumer");
				} catch {}
				entry.destroy();
				return;
			}
			entry.client.send(frame);
		} else {
			if (queuedBytes + size > held.maxQueueBytes) {
				finishUpstream(1009, "queue-overflow");
				return;
			}
			queuedBytes += size;
			queued.push(frame);
		}
	};

	let onData = (chunk: Buffer) => {
		if (socketDone) return;
		recv = recv.length ? Buffer.concat([recv, chunk]) : chunk;
		while (recv.length >= 2) {
			let b0 = recv[0]!;
			let b1 = recv[1]!;
			let fin = (b0 & 0x80) !== 0;
			let rsv = b0 & 0x70;
			let opcode = b0 & 0x0f;
			let masked = (b1 & 0x80) !== 0;
			if (rsv !== 0 || masked) {
				finishUpstream(1002, "protocol-error");
				return;
			}
			let len = b1 & 0x7f;
			let offset = 2;
			if (len === 126) {
				if (recv.length < 4) return;
				len = recv.readUInt16BE(2);
				offset = 4;
			} else if (len === 127) {
				if (recv.length < 10) return;
				let big = recv.readBigUInt64BE(2);
				if (big > BigInt(DEFAULT_MAX_WS_PAYLOAD_BYTES)) {
					finishUpstream(1009, "message-too-big");
					return;
				}
				len = Number(big);
				offset = 10;
			}
			if (len > DEFAULT_MAX_WS_PAYLOAD_BYTES) {
				finishUpstream(1009, "message-too-big");
				return;
			}
			if (recv.length < offset + len) return;
			let payload = recv.subarray(offset, offset + len);
			recv = recv.subarray(offset + len);

			// Control frames (0x8..0xF) must not be fragmented and <= 125 bytes
			if ((opcode & 0x8) !== 0) {
				if (!fin || len > 125) {
					finishUpstream(1002, "protocol-error");
					return;
				}
				if (opcode === 0x8) {
					let code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
					let reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
					if (!closeSent && !socket.destroyed) {
						closeSent = true;
						try {
							socket.end(encodeClientFrame(0x8, encodeClosePayload(code, "")));
						} catch {}
					}
					finishUpstream(code, reason);
					return;
				}
				if (opcode === 0x9) {
					if (!socket.destroyed) {
						try {
							socket.write(encodeClientFrame(0xa, payload));
						} catch {}
					}
				}
				continue;
			}

			// Data frames (0x0 continuation, 0x1 text, 0x2 binary)
			if (opcode === 0x0) {
				if (fragOpcode === undefined) {
					finishUpstream(1002, "protocol-error");
					return;
				}
				fragBytes += payload.length;
				if (fragBytes > DEFAULT_MAX_WS_PAYLOAD_BYTES) {
					finishUpstream(1009, "message-too-big");
					return;
				}
				fragChunks.push(Buffer.from(payload));
				if (fin) {
					let full = Buffer.concat(fragChunks);
					let kind = fragOpcode;
					fragOpcode = undefined;
					fragChunks = [];
					fragBytes = 0;
					deliver(kind === 0x1 ? full.toString("utf8") : new Uint8Array(full));
				}
			} else if (opcode === 0x1 || opcode === 0x2) {
				if (fragOpcode !== undefined) {
					finishUpstream(1002, "protocol-error");
					return;
				}
				if (fin) {
					deliver(opcode === 0x1 ? payload.toString("utf8") : new Uint8Array(Buffer.from(payload)));
				} else {
					fragOpcode = opcode;
					fragChunks = [Buffer.from(payload)];
					fragBytes = payload.length;
				}
			} else {
				finishUpstream(1002, "protocol-error");
				return;
			}
		}
	};

	socket.on("data", onData);
	socket.once("end", () => finishUpstream(1001, "upstream-closed"));
	socket.once("error", () => finishUpstream(1001, "upstream-error"));
	socket.once("close", () => {
		finishUpstream(1001, "upstream-closed");
		entry.release();
	});
	if (head.length > 0) onData(head);

	if (!entry.released) held.active.add(entry);
	return entry;
}

type UpstreamWsHandshakeResult =
	| { ok: true; upstream: BridgedUpstreamWs }
	| { ok: false; status: number; body: string; headers: Record<string, string> };

/**
 * Performs a single upstream WebSocket handshake over `node:http(s)`: on HTTP 101, verifies
 * `Sec-WebSocket-Accept` and wraps the upgraded socket directly (processing `head` immediately);
 * on any non-101 refusal, captures the exact HTTP status, body, and safe headers from that same
 * request without ever sending a second probe.
 */
function connectUpstreamPlannerWs(
	held: HeldPlanner,
	realToken: string,
	protocols: string[],
	features: string | null,
	requestSignal: AbortSignal,
	releaseSlot: () => void,
): Promise<UpstreamWsHandshakeResult> {
	return new Promise(resolve => {
		let settled = false;
		let target = new URL(held.httpUrl);
		let transport = target.protocol === "https:" ? httpsRequest : httpRequest;
		let wsKey = randomBytes(16).toString("base64");
		let expectedAccept = createHash("sha1").update(`${wsKey}${WS_ACCEPT_GUID}`).digest("base64");
		let headers: Record<string, string> = {
			Authorization: `Bearer ${realToken}`,
			Connection: "Upgrade",
			Upgrade: "websocket",
			"Sec-WebSocket-Version": "13",
			"Sec-WebSocket-Key": wsKey,
			...(protocols.length ? { "Sec-WebSocket-Protocol": protocols.join(", ") } : {}),
			...(features ? { [AGENT_FEATURES_HEADER]: features } : {}),
		};
		let req: ClientRequest;
		try {
			req = transport(target, { headers });
		} catch {
			resolve({
				ok: false,
				status: 502,
				body: "Chopin unreachable.",
				headers: { "cache-control": "no-store" },
			});
			return;
		}
		held.connecting.add(req);
		let cleanup = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
			held.connecting.delete(req);
		};
		let fail = (status: number, body: string, outHeaders: Record<string, string> = {}) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({
				ok: false,
				status,
				body,
				headers: { "cache-control": "no-store", ...outHeaders },
			});
		};
		let timeout = later("planner relay upstream websocket connect", held.connectTimeoutMs, () => {
			req.destroy();
			fail(504, "Chopin timed out before answering the WebSocket upgrade.");
		});
		timeout.unref?.();
		let onAbort = () => {
			req.destroy();
			fail(held.closed ? 404 : 502, held.closed ? "no-launch" : "Upgrade aborted.");
		};
		let signal = AbortSignal.any([held.abort.signal, requestSignal]);
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });

		req.once("upgrade", (res, socket, head) => {
			if (settled || held.closed) {
				socket.destroy();
				fail(404, "no-launch");
				return;
			}
			let upgradeResp = res.headers["upgrade"];
			let connectionResp = res.headers["connection"];
			let accept = res.headers["sec-websocket-accept"];
			if (
				typeof upgradeResp !== "string"
				|| upgradeResp.trim().toLowerCase() !== "websocket"
				|| typeof connectionResp !== "string"
				|| !connectionResp.toLowerCase().split(",").some(v => v.trim() === "upgrade")
				|| accept !== expectedAccept
			) {
				socket.destroy();
				fail(502, "Chopin returned an invalid WebSocket handshake.");
				return;
			}
			if (res.headers["sec-websocket-extensions"] !== undefined) {
				socket.destroy();
				fail(502, "Chopin negotiated an unoffered WebSocket extension.");
				return;
			}
			let protoHeader = res.headers["sec-websocket-protocol"];
			let negotiated = "";
			if (protoHeader !== undefined) {
				if (
					typeof protoHeader !== "string"
					|| !protocols.length
					|| !protocols.includes(protoHeader.trim())
				) {
					socket.destroy();
					fail(502, "Chopin negotiated an unoffered WebSocket subprotocol.");
					return;
				}
				negotiated = protoHeader.trim();
			}
			settled = true;
			cleanup();
			let upstream = wrapUpstreamWsSocket(held, socket, head, negotiated, releaseSlot);
			resolve({ ok: true, upstream });
		});

		req.once("response", res => {
			let status = res.statusCode ?? 502;
			let body = "";
			res.setEncoding("utf8");
			let finish = () => {
				req.destroy();
				let safeBody = body.slice(0, 4096).replaceAll(realToken, "[redacted]");
				let outHeaders: Record<string, string> = {};
				for (
					let name of [
						"retry-after",
						"content-type",
						"www-authenticate",
						"upgrade",
						"sec-websocket-protocol",
						"sec-websocket-version",
					]
				) {
					let value = res.headers[name];
					if (typeof value === "string" && PRINTABLE_HEADER.test(value)) {
						outHeaders[name] = value;
					}
				}
				fail(status, safeBody, outHeaders);
			};
			res.on("data", chunk => {
				body += chunk;
				if (body.length >= 4096) finish();
			});
			res.once("end", finish);
			res.once("error", finish);
		});

		req.once("error", () => {
			fail(held.closed ? 404 : 502, held.closed ? "no-launch" : "Chopin unreachable.");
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
	if (held.slots >= held.maxSockets) {
		return jsonRefusal(429, "too-many-connections", { "retry-after": "1" });
	}
	held.slots++;
	let slotReleased = false;
	let releaseSlot = () => {
		if (slotReleased) return;
		slotReleased = true;
		held.slots = Math.max(0, held.slots - 1);
	};
	let socketOwned = false;
	try {
		let realToken = held.token();
		if (!realToken) {
			return unauthorizedChallenge("This Planner credential has expired or isn't valid any more.");
		}
		let rawProto = request.headers.get("sec-websocket-protocol");
		let protocols = rawProto && PRINTABLE_HEADER.test(rawProto)
			? rawProto.split(",").map(s => s.trim()).filter(Boolean).slice(0, 8)
			: [];
		let rawFeatures = request.headers.get(AGENT_FEATURES_HEADER);
		let features = rawFeatures && PRINTABLE_HEADER.test(rawFeatures) ? rawFeatures : null;

		let triedToken = realToken;
		let attempt = await connectUpstreamPlannerWs(
			held,
			triedToken,
			protocols,
			features,
			request.signal,
			releaseSlot,
		);
		if (!attempt.ok && attempt.status === 401 && held.refresh && !held.closed) {
			let fresh = await coalescedPlannerRefresh(held, request.signal);
			if (fresh && fresh !== triedToken && !held.closed) {
				triedToken = fresh;
				attempt = await connectUpstreamPlannerWs(
					held,
					triedToken,
					protocols,
					features,
					request.signal,
					releaseSlot,
				);
			}
		}
		if (attempt.ok) socketOwned = true;
		if (held.closed) {
			if (attempt.ok) attempt.upstream.destroy();
			return jsonRefusal(404, "no-launch");
		}
		if (!attempt.ok) {
			return new Response(attempt.body, {
				status: attempt.status,
				headers: { "cache-control": "no-store", ...attempt.headers },
			});
		}
		let upstream = attempt.upstream;
		let negotiated = upstream.protocol;
		let upgraded = false;
		try {
			upgraded = server.upgrade(request, {
				...(negotiated ? { headers: { "sec-websocket-protocol": negotiated } } : {}),
				data: { kind: "planner-relay", held, upstream },
			});
		} catch {
			upstream.destroy();
			return jsonRefusal(400, "upgrade-failed");
		}
		if (!upgraded) {
			upstream.destroy();
			return jsonRefusal(400, "upgrade-failed");
		}
		return undefined;
	} finally {
		if (!socketOwned) releaseSlot();
	}
}

export const plannerRelayWebSocket = {
	maxPayloadLength: DEFAULT_MAX_WS_PAYLOAD_BYTES,
	backpressureLimit: DEFAULT_MAX_WS_QUEUE_BYTES,
	closeOnBackpressureLimit: true,
	idleTimeout: 0,
	sendPings: true,
	open(ws: ServerWebSocket<PlannerSocketData>) {
		let { held, upstream } = ws.data;
		if (held.closed) {
			upstream.destroy();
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
		}
	},
	message(ws: ServerWebSocket<PlannerSocketData>, message: string | Buffer) {
		let { held, upstream } = ws.data;
		if (held.closed) {
			upstream.destroy();
			try {
				ws.close(1001, "launch-closed");
			} catch {}
			return;
		}
		upstream.send(typeof message === "string" ? message : new Uint8Array(message));
	},
	close(ws: ServerWebSocket<PlannerSocketData>, code: number, reason: string) {
		let { upstream } = ws.data;
		upstream.client = undefined;
		upstream.close(safeCloseCode(code), reason);
	},
};
