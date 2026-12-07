import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
} from "@chopin/protocol/connector";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { shownText } from "./terminal-text";

export class ConnectorError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status?: number,
		/** What the server said of it in its own words, where it said anything. */
		readonly said?: string,
		/** How long the server said to wait before trying again (`Retry-After`), in milliseconds. */
		readonly retryAfterMs?: number,
	) {
		super(message);
	}
}

/**
 * A tool's refusal's code: the one its message starts with; else `invalid-request` where it is the
 * list of issues Chopin's check of a call's arguments answers with, which names no code, as one from
 * before answers an argument it doesn't know; else `unavailable`.
 */
export function refusalCode(message: string) {
	return message.match(/^([a-z][a-z0-9-]+):/)?.[1]
		?? (/^\[\s*\{\s*"code"\s*:\s*"[a-z_]+"/.test(message) ? "invalid-request" : "unavailable");
}

/** Sent on pairing and every connector request, so the server can refuse an incompatible CLI. */
export const CONNECTOR_HEADERS = {
	[CONNECTOR_VERSION_HEADER]: VERSION,
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL),
};

/** What this process reports of its machine on every request (see `reportOnRequests`). */
let reported: () => Record<string, string> = () => ({});

/**
 * Report `headers`, read again for each request, on every request to Chopin from now on: what the
 * machine's resources are and what the connector applies of them, which can change while it runs.
 */
export function reportOnRequests(headers?: () => Record<string, string>) {
	reported = headers ?? (() => ({}));
}

/** The headers every request to Chopin reports now. */
export function reportedHeaders() {
	return reported();
}

/**
 * The JSON object a response carries, or an empty one when its body is anything else. Bun reads an
 * empty body sent with Content-Length 0, as a gateway's 502 is, as JSON null rather than failing.
 */
export async function jsonObject(response: Response) {
	let parsed: unknown = await response.json().catch(() => undefined);
	return (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
}

/**
 * The server's refusal of this connector's version, which no retry can fix. Its message names the
 * release to install.
 */
export async function refusal(response: Response) {
	if (response.status !== 409) return;
	let body = await jsonObject(response.clone());
	let message = typeof body.message === "string" ? shownText(body.message) : "";
	if (body.error === CONNECTOR_UPDATE_REQUIRED && message) {
		return new ConnectorError(CONNECTOR_UPDATE_REQUIRED, message, 409);
	}
}

/**
 * Runs one MCP request with a signal of its own, which `signal` aborts until the request settles.
 * The MCP client never removes the listener it adds to a request's signal, so a long-lived
 * signal handed to it straight would gather one per call and, on abort, cancel every call it
 * ever made.
 */
export async function linked<T>(
	signal: AbortSignal | undefined,
	request: (signal?: AbortSignal) => Promise<T>,
) {
	if (!signal) return request();
	let own = new AbortController();
	let give = () => own.abort(signal.reason);
	signal.addEventListener("abort", give, { once: true });
	if (signal.aborted) give();
	try {
		return await request(own.signal);
	} finally {
		signal.removeEventListener("abort", give);
	}
}

const TRUSTED_BRIDGE_RELAY_HOSTS = new Set([
	"127.0.0.1",
	"localhost",
	"[::1]",
	"::1",
	"host.chopin.internal",
]);
const RELAY_BRIDGE_PATH = /^\/[A-Za-z0-9._-]{16,128}\/bridge$/;

/**
 * Resolves the `/connector/mcp` endpoint URL for `remote`: direct Chopin origin when a bearer token
 * is given, or a validated loopback/`host.chopin.internal` launch-relay `/<key>/bridge` URL when
 * the relay holds the run token (`token` omitted).
 */
export function bridgeEndpointUrl(originOrRelay: string, token?: string): URL {
	let parsed = new URL(originOrRelay);
	if (token !== undefined) return new URL("/connector/mcp", parsed.origin);
	if (
		parsed.protocol !== "http:"
		|| parsed.username
		|| parsed.password
		|| parsed.search
		|| parsed.hash
		|| !TRUSTED_BRIDGE_RELAY_HOSTS.has(parsed.hostname.toLowerCase())
		|| !RELAY_BRIDGE_PATH.test(parsed.pathname)
	) {
		throw new Error(`Invalid Chopin bridge relay URL: ${parsed.origin}`);
	}
	return parsed;
}

/** Connect to Chopin; `signal` abandons the handshake, as Ctrl-C does. */
export async function remote(originOrRelay: string, token?: string, signal?: AbortSignal) {
	let endpoint = bridgeEndpointUrl(originOrRelay, token);
	let requestHeaders = token !== undefined
		? { Authorization: `Bearer ${token}`, ...CONNECTOR_HEADERS }
		: { ...CONNECTOR_HEADERS };
	let client = new Client({ name: "chopin-connector", version: VERSION });
	try {
		await linked(signal, handshake =>
			client.connect(
				new StreamableHTTPClientTransport(endpoint, {
					requestInit: { headers: requestHeaders },
					// The SDK would quote the refusal's JSON inside its own HTTP error message.
					fetch: async (url, init) => {
						let headers = new Headers(init?.headers);
						for (let [name, value] of Object.entries(reported())) headers.set(name, value);
						let response = await fetch(url, { ...init, headers });
						let refused = await refusal(response);
						if (refused) throw refused;
						return response;
					},
				}),
				{ signal: handshake },
			));
	} catch (error) {
		await client.close().catch(() => {});
		throw error;
	}
	return {
		close: () => client.close(),
		tools: () => client.listTools(),
		invoke: (name: string, args: Record<string, unknown> = {}) =>
			client.callTool({ name, arguments: args }),
		async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
			let response = await linked(
				signal,
				own =>
					client.callTool({ name, arguments: args }, undefined, {
						timeout: 45_000,
						signal: own,
					}),
			);
			if (response.isError) {
				let message = (response.content as Array<{ type: string; text?: string }>).find(item =>
					item.type === "text"
				)?.text ?? "Connector tool failed";
				throw new ConnectorError(
					refusalCode(message),
					shownText(message) || "Connector tool failed",
				);
			}
			let content = response.content as Array<{ type: string; text?: string }>;
			let text = content.find(item => item.type === "text")?.text;
			if (!text) throw new Error("Missing connector response.");
			return JSON.parse(text) as unknown;
		},
	};
}
