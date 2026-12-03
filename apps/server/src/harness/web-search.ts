import { createMCPClient, MCPClientError } from "@ai-sdk/mcp";
import { tool } from "ai";
import { z } from "zod";

import { requireTools } from "./github-tools";

import type { MCPClientConfig } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";
import type { JobExecutionCredential } from "../jobs/registry";
import type { GitHubToolsError, Result } from "./github-tools";

const MCP_URL = "https://api.githubcopilot.com/mcp/";
const WEB_SEARCH_SCHEMA = {
	web_search: {
		inputSchema: z.object({
			query: z.string().describe(
				"A concise, standalone natural-language question focused on one public topic.",
			),
		}),
	},
} as const;

type Client = {
	tools(options: { schemas: typeof WEB_SEARCH_SCHEMA }): Promise<ToolSet>;
	close(): Promise<void>;
};

type CreateClient = (config: MCPClientConfig) => Promise<Client>;
/** A worker's credential with the GitHub token its searches run on. */
export type SearchCredential = Extract<JobExecutionCredential, { kind: "active-planner" }> & {
	readonly token: string;
};
type Credential = SearchCredential;
const WebContext = z.object({ credential: z.custom<Credential>() });

export type WebSearchFailureDiagnostic = {
	webFailure: string;
	webFailureDurationMs: number;
	webFailureToolCallId?: string;
};

export type WebSearchSetupFailure = {
	/** The reason the research request fails with, and the card explains. */
	reason: "web-search-credential-rejected" | "web-search-not-offered" | "web-search-unavailable";
	/** Token-safe, for example `local:connect:mcp-client:http:401`. */
	classification: string;
	durationMs: number;
};

export type WebSearchSetupError = GitHubToolsError & { failure: WebSearchSetupFailure };

const CREDENTIAL_TYPES: Array<[prefix: string, name: string]> = [
	["ghu_", "GitHub App user access token"],
	["gho_", "OAuth app access token"],
];
const SECRET_TEXT = /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+|\b(Bearer\s+)\S+/gi;

function credentialType(token: string): string {
	let known = CREDENTIAL_TYPES.find(([prefix]) => token.startsWith(prefix));
	return known ? `${known[1]} (${known[0]})` : "token of an unrecognized type";
}

function mcpCodes(error: unknown): string {
	if (!MCPClientError.isInstance(error)) return "";
	let codes = "";
	if (Number.isSafeInteger(error.code)) codes += `:rpc:${error.code}`;
	if (
		Number.isSafeInteger(error.statusCode) && error.statusCode! >= 100 && error.statusCode! <= 599
	) codes += `:http:${error.statusCode}`;
	return codes;
}

/** One masked, clipped line of a setup error. No query has been sent when setup fails. */
function setupMessage(error: unknown, token: string): string {
	let mask = (text: string) => {
		if (token.length >= 8) text = text.replaceAll(token, "[redacted]");
		return text.replace(SECRET_TEXT, (_match, bearer?: string) => `${bearer ?? ""}[redacted]`)
			.replace(/[\s\p{Cc}]+/gu, " ")
			.trim();
	};
	if (typeof error === "string") return `thrown string: ${mask(error).slice(0, 160)}`;
	if (!(error instanceof Error)) {
		return `a ${error === null ? "null" : typeof error} value that is not an Error was thrown`;
	}
	let name = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name) ? mask(error.name) : "Error";
	return `${name}: ${mask(error.message).slice(0, 160)}`;
}

function setupFailure(
	step: "connect" | "tools",
	error: GitHubToolsError,
	context: { token: string; began: number; log: (line: string) => void },
): WebSearchSetupError {
	let cause = error.kind === "Unavailable" ? error.cause : undefined;
	let refused = MCPClientError.isInstance(cause)
		&& (cause.statusCode === 401 || cause.statusCode === 403);
	let kind = MCPClientError.isInstance(cause)
		? "mcp-client"
		: cause instanceof Error
		? "error"
		: "unknown";
	let failure: WebSearchSetupFailure = {
		reason: error.kind === "MissingTool"
			? "web-search-not-offered"
			: refused
			? "web-search-credential-rejected"
			: "web-search-unavailable",
		classification: error.kind === "MissingTool"
			? `local:${step}:missing-tool`
			: `local:${step}:${kind}${mcpCodes(cause)}`,
		durationMs: Math.round(performance.now() - context.began),
	};
	context.log(
		`chopin: web_search unavailable at ${step} - ${failure.classification} in ${failure.durationMs}ms; `
			+ `credential: ${credentialType(context.token)}; `
			+ (error.kind === "MissingTool"
				? "the endpoint answered but did not offer web_search"
				: setupMessage(cause, context.token))
			+ (failure.reason === "web-search-unavailable"
				? ""
				: "; see Troubleshooting in docs/self-hosting.md"),
	);
	return { ...error, failure };
}

/** Calls one evidence attempt may start; the upstream tool takes about two minutes each. */
export const WEB_SEARCH_MAX_CALLS = 4;
/** Below this much remaining attempt time a new call cannot finish usefully. */
export const WEB_SEARCH_MIN_WINDOW_MS = 90_000;
/** Time kept after the last call returns so the model can still submit its result. */
export const WEB_SEARCH_MARGIN_MS = 30_000;

export type WebSearchBudget = {
	deadline: Date;
	maxCalls?: number;
	minWindowMs?: number;
	marginMs?: number;
};

function refusal(text: string) {
	return { content: [{ type: "text" as const, text }] };
}

export class WebSearchTimeoutError extends Error {
	constructor(readonly phase: "authorization" | "request" = "request") {
		super(
			phase === "authorization"
				? "MCP web_search authorization timed out"
				: "MCP web_search timed out",
		);
		this.name = "WebSearchTimeoutError";
	}
}

export async function webSearchTool(
	credential: Credential,
	deps: {
		createClient?: CreateClient;
		onCall?: (
			result?: unknown,
			error?: unknown,
			diagnostic?: WebSearchFailureDiagnostic,
		) => void | Promise<void>;
		/** A call refused before dispatch, because the call cap or the remaining time is spent. */
		onRefused?: (reason: "calls" | "time") => void;
		timeoutMs?: number;
		/** Budgets calls against the attempt deadline; unset, calls are unbudgeted. */
		budget?: WebSearchBudget;
		now?: () => number;
		log?: (line: string) => void;
	} = {},
): Promise<
	Result<{ tool: ToolSet["web_search"]; close: () => Promise<void> }, WebSearchSetupError>
> {
	// The upstream tool runs an AI research agent, so a valid response can take over a minute.
	let timeoutMs = deps.timeoutMs ?? 180_000;
	let now = deps.now ?? Date.now;
	let log = deps.log ?? ((line: string) => console.warn(line));
	let started = 0;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
		throw new Error("Invalid web search timeout");
	}
	let client: Client;
	let context = { token: credential.token, began: performance.now(), log };
	try {
		client = await (deps.createClient ?? (createMCPClient as CreateClient))({
			transport: {
				type: "http",
				url: MCP_URL,
				headers: {
					Authorization: `Bearer ${credential.token}`,
					"X-MCP-Readonly": "true",
					"X-MCP-Toolsets": "web_search",
				},
			},
		});
	} catch (cause) {
		return { ok: false, error: setupFailure("connect", { kind: "Unavailable", cause }, context) };
	}
	try {
		let raw = await client.tools({ schemas: WEB_SEARCH_SCHEMA });
		let picked = requireTools(raw, ["web_search"]);
		if (!picked.ok) {
			await client.close();
			return { ok: false, error: setupFailure("tools", picked.error, context) };
		}
		let source = picked.value.web_search!;
		if (!source.execute) throw new Error("MCP web_search has no execution handler");
		let execute = source.execute;
		return {
			ok: true,
			value: {
				tool: tool({
					description: "Research the public web for evidence about the disclosed research query. "
						+ "An AI research agent answers with citations; each call may take several minutes. "
						+ "Ask one focused natural-language question per call. Split comparisons into separate questions.",
					inputSchema: WEB_SEARCH_SCHEMA.web_search.inputSchema,
					contextSchema: WebContext,
					toModelOutput: source.toModelOutput,
					execute: async (input, options) => {
						let current = (options.context as z.infer<typeof WebContext>).credential;
						if (
							current !== credential || credential.signal?.aborted
							|| credential.expiresAt.getTime() <= Date.now()
						) throw new Error("MCP web_search authorization ended");
						let callTimeoutMs = timeoutMs;
						if (deps.budget) {
							let { maxCalls = WEB_SEARCH_MAX_CALLS, marginMs = WEB_SEARCH_MARGIN_MS } =
								deps.budget;
							let { minWindowMs = WEB_SEARCH_MIN_WINDOW_MS } = deps.budget;
							let remaining = deps.budget.deadline.getTime() - now();
							if (started >= maxCalls) {
								deps.onRefused?.("calls");
								return refusal(
									`web_search call limit reached (${maxCalls} per attempt). `
										+ "Do not search again; submit your result now from the sources already returned.",
								);
							}
							if (remaining < minWindowMs) {
								deps.onRefused?.("time");
								return refusal(
									"Not enough time remains for another web_search call. "
										+ "Do not search again; submit your result now from the sources already returned.",
								);
							}
							callTimeoutMs = Math.min(timeoutMs, remaining - marginMs);
						}
						started++;
						let began = performance.now();
						let resultError = false;
						let timeout = AbortSignal.timeout(callTimeoutMs);
						let signal = AbortSignal.any([
							timeout,
							...(options.abortSignal ? [options.abortSignal] : []),
							...(credential.signal ? [credential.signal] : []),
						]);
						let stop!: () => void;
						let phase: "authorization" | "request" = "authorization";
						let aborted = new Promise<never>((_, reject) => {
							stop = () =>
								reject(
									timeout.aborted
										? new WebSearchTimeoutError(phase)
										: new Error("MCP web_search aborted"),
								);
							if (signal.aborted) stop();
							else signal.addEventListener("abort", stop, { once: true });
						});
						try {
							let result: unknown;
							try {
								result = await Promise.race([
									(async () => {
										signal.throwIfAborted();
										if (!await credential.authorize() || signal.aborted) {
											throw new Error("MCP web_search authorization ended");
										}
										phase = "request";
										await deps.onCall?.();
										signal.throwIfAborted();
										return execute(input, { ...options, abortSignal: signal });
									})(),
									aborted,
								]);
								if (result && typeof result === "object" && "isError" in result && result.isError) {
									resultError = true;
									throw new Error("MCP web_search returned an error");
								}
							} catch (error) {
								// Only known classifications and numeric MCP codes cross into job logs.
								let kind = timeout.aborted
									? "timeout"
									: signal.aborted
									? "aborted"
									: resultError
									? "mcp-result-error"
									: MCPClientError.isInstance(error)
									? "mcp-client"
									: error instanceof Error
									? "error"
									: "unknown";
								let diagnostic: WebSearchFailureDiagnostic = {
									webFailure: `local:${phase}:${kind}${mcpCodes(error)}`,
									webFailureDurationMs: Math.round(performance.now() - began),
								};
								if (
									/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
										options.toolCallId,
									)
								) {
									diagnostic.webFailureToolCallId = options.toolCallId;
								}
								log(`chopin: web_search failed - ${diagnostic.webFailure}`);
								await deps.onCall?.(undefined, error, diagnostic);
								throw error;
							}
							await deps.onCall?.(result);
							return result;
						} finally {
							signal.removeEventListener("abort", stop);
						}
					},
				}),
				close: () => client.close(),
			},
		};
	} catch (cause) {
		await client.close().catch(() => {});
		return { ok: false, error: setupFailure("tools", { kind: "Unavailable", cause }, context) };
	}
}
