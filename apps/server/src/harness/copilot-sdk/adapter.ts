/**
 * Chopin's Copilot SDK `HarnessV1` adapter.
 *
 * Runs the Copilot CLI as its own process over stdio, hardened the same way
 * today's Planner session is, but declares no built-ins and registers only
 * the host tools `HarnessAgent` passes for the turn. Copilot's own GitHub MCP
 * stays disabled: GitHub reads arrive as host tools instead, bound to one
 * repository upstream of this adapter. Structured `output` has no native
 * Copilot SDK path, so it is implemented with an internal terminal tool that
 * is never surfaced to the framework as an ordinary tool call.
 */

import { HarnessCapabilityUnsupportedError } from "@ai-sdk/harness";
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { locate } from "../../agent/cli";
import { copilotCatalog } from "../catalog";
import { Runtime } from "./runtime";
import { DEFAULT_COPILOT_MODEL } from "./model";
import { PLANNER_NAME } from "@chopin/protocol/address";

import type {
	HarnessV1,
	HarnessV1PromptControl,
	HarnessV1PromptTurnOptions,
	HarnessV1Session,
	HarnessV1StartOptions,
} from "@ai-sdk/harness";
import type { Chat as Wire } from "@chopin/protocol";
import type { CopilotSession, SessionConfig, Tool } from "@github/copilot-sdk";
import type { CopilotModel } from "../catalog";
import type { PlannerTurn } from "../turn-level";
import type { RuntimeSource } from "./runtime";

const RESULT_TOOL_NAME = "chopin_submit_result";
/**
 * The least AI credit limit a Copilot session opens with: the runtime refuses any lower
 * ("Minimum session limit is 30 AI credits"), before any model call.
 */
export const COPILOT_MIN_AI_CREDITS = 30;
const OPERATION_TIMEOUT_MS = 10_000;
/** How long an account's model list is held: every join, turn and choice reads the catalog. */
const MODELS_HELD_MS = 60_000;

export type CopilotSdkSettings = {
	/** Per-session credential resolver, keyed by the harness session id. */
	credentials: (sessionId: string) => string | undefined;
	connect?: () => RuntimeSource;
	model?: string;
	auth?: string;
	limits?: (sessionId: string) => { maxAiCredits: number } | undefined;
};

export class MissingCredentialsError extends Error {
	constructor(sessionId: string) {
		super(`No Copilot credentials are available for session ${sessionId}.`);
		this.name = "MissingCredentialsError";
	}
}

export class ToolMetadataMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolMetadataMismatchError";
	}
}

function bounded<T>(
	operation: Promise<T>,
	message: string,
	timeoutMs = OPERATION_TIMEOUT_MS,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		operation.then(
			value => {
				clearTimeout(timer);
				resolve(value);
			},
			err => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

/**
 * The only variables the CLI inherits from the server besides its own
 * hardening flag: a proxy and the certificate authorities a proxy setup
 * needs. The SDK treats the `env` it is given as the CLI's whole
 * environment, so anything not listed here never reaches it.
 */
const FORWARDED_ENV = [
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"https_proxy",
	"http_proxy",
	"no_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
];

function cliEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
	let env: Record<string, string> = {};
	for (let name of FORWARDED_ENV) {
		let value = source[name];
		if (value !== undefined) env[name] = value;
	}
	// Deliberately omits COPILOT_ENABLE_BUILTIN_GITHUB_MCP: GitHub tools
	// reach the Planner as host tools instead.
	env.COPILOT_PLUGIN_DIR_ONLY = "true";
	return env;
}

export function defaultConnect(): RuntimeSource {
	let cli = locate();
	if (!cli.ok) throw new Error(cli.reason);
	let home = mkdtempSync(join(tmpdir(), "chopin-copilot-planner-"));
	try {
		let client = new CopilotClient({
			mode: "empty",
			workingDirectory: home,
			baseDirectory: home,
			connection: RuntimeConnection.forStdio({ path: cli.path }),
			useLoggedInUser: false,
			env: cliEnvironment(process.env),
			logLevel: "info",
		});
		return { client, cleanup: () => rmSync(home, { recursive: true, force: true }) };
	} catch (err) {
		rmSync(home, { recursive: true, force: true });
		throw err;
	}
}

/**
 * Fail closed on the live session's own report of what it can call: exactly
 * the host tool names, none of them MCP or built-in, and no connected MCP
 * server. A model that could reach one more tool than we handed it is worth
 * stopping the turn for, not logging around.
 */
async function assertHostOnly(session: CopilotSession, expectedNames: string[]): Promise<void> {
	await session.rpc.tools.initializeAndValidate();
	let { tools } = await session.rpc.tools.getCurrentMetadata();
	let expected = new Set(expectedNames);
	let values = tools ?? [];
	let names = values.map(tool => tool.namespacedName ?? `custom:${tool.name}`).sort();
	let matches = values.length === expectedNames.length
		&& new Set(values.map(tool => tool.name)).size === expected.size
		&& expected.size === expectedNames.length
		&& values.every(tool =>
			expected.has(tool.name)
			&& !tool.mcpServerName
			&& !tool.mcpToolName
			&& (!tool.namespacedName || tool.namespacedName === `custom:${tool.name}`)
		);
	if (!matches) {
		throw new ToolMetadataMismatchError(
			`Copilot session tool metadata does not match the host tool set. Expected ${
				[...expected].map(name => `custom:${name}`).sort().join(", ")
			}; received ${names.length > 0 ? names.join(", ") : "none"}.`,
		);
	}
	let mcp = await session.rpc.mcp.list();
	if (mcp.servers.length > 0) {
		throw new ToolMetadataMismatchError(
			`Copilot session reports connected MCP servers: ${
				mcp.servers.map(server => server.name).join(", ")
			}.`,
		);
	}
	console.log(`[agent] ${names.length} tools: ${names.join(", ")}`);
}

function unsupported(capability: string): () => Promise<never> {
	return async () => {
		throw new HarnessCapabilityUnsupportedError({
			harnessId: "copilot-sdk",
			message: `Copilot SDK adapter does not support ${capability}.`,
		});
	};
}

type Blob = { type: "blob"; data: string; mimeType: string; displayName?: string };

/**
 * What a turn's prompt comes to for the Copilot SDK: its text, with each text file written into it
 * under its name, and each image as the blob attachment the SDK takes.
 */
export function promptParts(
	prompt: HarnessV1PromptTurnOptions["prompt"],
): { prompt: string; attachments: Blob[] } {
	if (typeof prompt === "string") return { prompt, attachments: [] };
	if (typeof prompt.content === "string") return { prompt: prompt.content, attachments: [] };
	let texts: string[] = [];
	let attachments: Blob[] = [];
	for (let part of prompt.content) {
		if (part.type === "text") texts.push(part.text);
		else if (part.type === "image" && part.image instanceof Uint8Array) {
			attachments.push({
				type: "blob",
				data: Buffer.from(part.image).toString("base64"),
				mimeType: part.mediaType ?? "image/png",
			});
		} else if (part.type === "file" && part.data instanceof Uint8Array) {
			texts.push(
				`<file name=${JSON.stringify(part.filename ?? "file")}>\n${
					new TextDecoder().decode(part.data)
				}\n</file>`,
			);
		}
	}
	return { prompt: texts.join("\n\n"), attachments };
}

type TurnState = {
	turn: PlannerTurn;
	output: { received: boolean };
	pending: Map<string, (result: { output: unknown; isError?: boolean }) => void>;
};

/** Host-process `HarnessV1` implementation over `@github/copilot-sdk`. */
export function createCopilotSdk(
	settings: CopilotSdkSettings,
): HarnessV1 & {
	shutdown(): Promise<void>;
	/**
	 * What a document's Planner can be set to run while `token`'s account owns it, whose token its
	 * turns run on: the models Copilot lists for that account (see `copilotCatalog`), or none where
	 * the list can't be read.
	 */
	catalog(token: string, operatorModel: string | undefined): Promise<Wire.ModelCatalog | undefined>;
} {
	let runtime = new Runtime(settings.connect ?? defaultConnect);
	/** Each account's model list, by a digest of its token, and when it was asked for. */
	let lists = new Map<string, { at: number; read: Promise<CopilotModel[] | undefined> }>();

	/**
	 * The models Copilot lists for `token`'s account, read once for every caller that asks while it
	 * is read and held for `MODELS_HELD_MS`. A list that can't be read is none, said in one line
	 * without the token, and is asked for again next time.
	 */
	function listed(token: string): Promise<CopilotModel[] | undefined> {
		let key = createHash("sha256").update(token).digest("hex");
		let now = Date.now();
		let held = lists.get(key);
		if (held && now - held.at < MODELS_HELD_MS) return held.read;
		for (let [other, entry] of lists) if (now - entry.at >= MODELS_HELD_MS) lists.delete(other);
		let read = runtime.models(token).catch((error: unknown): undefined => {
			let reason = error instanceof Error ? error.message : String(error);
			console.error(
				`[agent] could not list Copilot models: ${reason.replaceAll(token, "[token]")}`,
			);
			return undefined;
		});
		let entry = { at: now, read };
		lists.set(key, entry);
		void read.then(models => {
			if (!models && lists.get(key) === entry) lists.delete(key);
		});
		return read;
	}

	async function open(
		state: TurnState,
		token: string,
		limits: { maxAiCredits: number } | undefined,
	): Promise<CopilotSession> {
		let turn = state.turn;
		let hostNames = turn.tools.map(spec => spec.name);
		if (hostNames.includes(RESULT_TOOL_NAME)) {
			throw new Error(`Host tool name ${RESULT_TOOL_NAME} is reserved for structured output.`);
		}

		let tools: Tool[] = turn.tools.map(spec => ({
			name: spec.name,
			description: spec.description,
			parameters: spec.inputSchema as Record<string, unknown> | undefined,
			skipPermission: true,
			defer: "never",
			async handler(args: unknown) {
				let toolCallId = crypto.randomUUID();
				let settled = Promise.withResolvers<{ output: unknown; isError?: boolean }>();
				state.pending.set(toolCallId, settled.resolve);
				state.turn.emit({
					type: "tool-call",
					toolCallId,
					toolName: spec.name,
					input: JSON.stringify(args ?? {}),
				});
				let result = await settled.promise;
				state.pending.delete(toolCallId);
				state.turn.emit({
					type: "tool-result",
					toolCallId,
					toolName: spec.name,
					result: (result.output ?? null) as NonNullable<unknown>,
					isError: result.isError,
				});
				if (result.isError) {
					throw new Error(
						typeof result.output === "string" ? result.output : "Host tool call failed.",
					);
				}
				return result.output;
			},
		}));

		if (turn.responseFormat?.type === "json") {
			tools.push({
				name: RESULT_TOOL_NAME,
				description: "Submit the final structured result for this turn.",
				parameters: turn.responseFormat.schema as Record<string, unknown> | undefined,
				skipPermission: true,
				defer: "never",
				isTerminal: true,
				handler(args: unknown) {
					let id = crypto.randomUUID();
					state.turn.emit({ type: "text-start", id });
					state.turn.emit({ type: "text-delta", id, delta: JSON.stringify(args ?? {}) });
					state.turn.emit({ type: "text-end", id });
					state.output.received = true;
					return "Result received.";
				},
			});
		}

		let config: SessionConfig = {
			model: turn.model ?? settings.model,
			gitHubToken: token,
			// A limit below Copilot's minimum opens at the minimum, never lower, and never refused for it.
			sessionLimits: limits && {
				maxAiCredits: Math.max(limits.maxAiCredits, COPILOT_MIN_AI_CREDITS),
			},
			streaming: true,
			largeOutput: { enabled: false },
			enableConfigDiscovery: false,
			skipCustomInstructions: true,
			enableOnDemandInstructionDiscovery: false,
			enableFileHooks: false,
			enableHostGitOperations: false,
			enableSessionStore: false,
			enableSkills: false,
			skillDirectories: [],
			pluginDirectories: [],
			infiniteSessions: { enabled: false },
			skipEmbeddingRetrieval: true,
			embeddingCacheStorage: "in-memory",
			mcpOAuthTokenStorage: "in-memory",
			enableSessionTelemetry: false,
			remoteSession: "off",
			availableTools: tools.map(tool => `custom:${tool.name}`),
			tools,
			mcpServers: {},
			systemMessage: turn.instructions
				? { mode: "append", content: turn.instructions }
				: undefined,
			onPermissionRequest: async () => ({
				kind: "reject",
				feedback: "The Copilot SDK adapter grants no ambient capabilities.",
			}),
		} as SessionConfig;

		let session: CopilotSession;
		let model = config.model;
		// A level goes to the session only where Copilot lists it for the model the session runs; the
		// model runs its own otherwise.
		let effort = async (id: string | undefined): Promise<Partial<SessionConfig>> => {
			let level = turn.thinkingLevel;
			if (level === undefined || id === undefined) return {};
			let offered = (await listed(token))?.find(entry => entry.id === id);
			return offered?.supportedReasoningEfforts?.includes(level)
				? { reasoningEffort: level as SessionConfig["reasoningEffort"] }
				: {};
		};
		for (;;) {
			try {
				session = await runtime.open({ ...config, model, ...await effort(model) });
				break;
			} catch (error) {
				if (
					!model || !(error instanceof Error)
					|| error.message
						!== `Request session.create failed with message: Model "${model}" is not available.`
				) throw error;
				if (model === DEFAULT_COPILOT_MODEL) {
					throw new Error(
						`${PLANNER_NAME} couldn’t start because its model "${model}" is unavailable. `
							+ "Ask the server administrator to update the model.",
						{ cause: error },
					);
				}
				// Creation failed before any prompt or host tool ran. Retry once with the default;
				// never replay a running turn, or change its credentials, tools or credit limit.
				console.warn(
					`[agent] model ${JSON.stringify(model)} unavailable; using ${DEFAULT_COPILOT_MODEL}`,
				);
				model = DEFAULT_COPILOT_MODEL;
			}
		}
		try {
			await assertHostOnly(session, tools.map(tool => tool.name));
		} catch (err) {
			await runtime.discard(session).catch(() => {});
			throw err;
		}
		return session;
	}

	return {
		specificationVersion: "harness-v1",
		harnessId: "copilot-sdk",
		builtinTools: {},
		supportsBuiltinToolFiltering: true,

		async doStart(startOptions: HarnessV1StartOptions): Promise<HarnessV1Session> {
			let copilot: CopilotSession | undefined;
			let limits = settings.limits?.(startOptions.sessionId);
			let retained: TurnState | undefined;
			let retainedSettings: string | undefined;
			let limitedFailed = false;
			let limitedBusy = false;

			return {
				sessionId: startOptions.sessionId,
				isResume: false,

				async doPromptTurn(turn: PlannerTurn): Promise<HarnessV1PromptControl> {
					if (limits && limitedFailed) {
						throw new Error("credit-limited Copilot session cannot continue after a failed turn");
					}
					if (limits && limitedBusy) {
						throw new Error("credit-limited Copilot session already has an active turn");
					}
					if (!limits && copilot) {
						await runtime.discard(copilot);
						copilot = undefined;
					}
					if (limits) limitedBusy = true;
					let state: TurnState;
					let session: CopilotSession;
					try {
						let token = settings.credentials(startOptions.sessionId);
						if (!token) throw new MissingCredentialsError(startOptions.sessionId);
						let identity = limits
							? JSON.stringify({
								token,
								model: turn.model ?? settings.model,
								thinkingLevel: turn.thinkingLevel,
								instructions: turn.instructions,
								skills: turn.skills,
								tools: turn.tools,
								responseFormat: turn.responseFormat,
							})
							: undefined;
						if (limits && copilot) {
							if (identity !== retainedSettings || !retained || retained.pending.size > 0) {
								throw new Error(
									"a credit-limited Copilot session cannot change settings between turns",
								);
							}
							state = retained;
							state.turn = turn;
							state.output = { received: false };
							state.pending = new Map();
							session = copilot;
						} else {
							if (limits && retainedSettings !== undefined) {
								throw new Error(
									"credit-limited Copilot session cannot continue after a failed turn",
								);
							}
							copilot = undefined;
							state = { turn, output: { received: false }, pending: new Map() };
							session = await open(state, token, limits);
							copilot = session;
							if (limits) {
								retained = state;
								retainedSettings = identity;
							}
						}
					} catch (err) {
						if (limits) {
							limitedFailed = true;
							limitedBusy = false;
						}
						throw err;
					}
					let output = state.output;
					let pending = state.pending;
					let expectingOutput = turn.responseFormat?.type === "json";
					let settled = Promise.withResolvers<void>();
					let currentTextId: string | undefined;
					let currentTextMessageId: string | undefined;

					let finishTurn = () => {
						turn.emit({
							type: "finish-step",
							finishReason: { unified: "stop", raw: undefined },
							usage: {
								inputTokens: {
									total: undefined,
									noCache: undefined,
									cacheRead: undefined,
									cacheWrite: undefined,
								},
								outputTokens: { total: undefined, text: undefined, reasoning: undefined },
							},
						});
						turn.emit({
							type: "finish",
							finishReason: { unified: "stop", raw: undefined },
							totalUsage: {
								inputTokens: {
									total: undefined,
									noCache: undefined,
									cacheRead: undefined,
									cacheWrite: undefined,
								},
								outputTokens: { total: undefined, text: undefined, reasoning: undefined },
							},
						});
						settled.resolve();
					};

					let release = session.on(event => {
						if (expectingOutput) {
							// Structured output must come only from the terminal result tool;
							// any assistant prose alongside it is not the model's answer.
							if (event.type === "session.idle") {
								if (!output.received) {
									settled.reject(new Error("Copilot turn ended without a structured result."));
								} else {
									finishTurn();
								}
							} else if (event.type === "session.error") {
								turn.emit({ type: "error", error: new Error(event.data.message) });
								settled.reject(new Error(event.data.message));
							}
							return;
						}
						if (event.type === "assistant.message_delta") {
							let messageId = event.data.messageId;
							if (currentTextMessageId !== messageId) {
								if (currentTextId) turn.emit({ type: "text-end", id: currentTextId });
								currentTextId = crypto.randomUUID();
								currentTextMessageId = messageId;
								turn.emit({ type: "text-start", id: currentTextId });
							}
							turn.emit({ type: "text-delta", id: currentTextId!, delta: event.data.deltaContent });
						} else if (event.type === "assistant.message") {
							if (currentTextMessageId === event.data.messageId && currentTextId) {
								turn.emit({ type: "text-end", id: currentTextId });
								currentTextId = undefined;
								currentTextMessageId = undefined;
							} else if (event.data.content) {
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: event.data.content });
								turn.emit({ type: "text-end", id });
							}
						} else if (event.type === "session.idle") {
							finishTurn();
						} else if (event.type === "session.error") {
							turn.emit({ type: "error", error: new Error(event.data.message) });
							settled.reject(new Error(event.data.message));
						}
					});

					let onAbort = () => {
						if (limits) limitedFailed = true;
						bounded(
							Promise.resolve().then(() => session.abort()),
							`Copilot session ${session.sessionId} abort timed out.`,
						).catch(() => {}).finally(() => {
							for (let resolve of pending.values()) {
								resolve({ output: "The turn was aborted.", isError: true });
							}
							pending.clear();
							settled.resolve();
						});
					};
					turn.abortSignal?.addEventListener("abort", onAbort, { once: true });

					if (turn.abortSignal?.aborted) onAbort();
					else {
						let { prompt, attachments } = promptParts(turn.prompt);
						session.send({ prompt, ...(attachments.length ? { attachments } : {}) }).catch(err =>
							settled.reject(err)
						);
					}

					return {
						async submitToolResult({ toolCallId, output: result, isError }) {
							pending.get(toolCallId)?.({ output: result, isError });
						},
						async submitToolApproval() {
							// No built-ins and no host approval requests are ever emitted, so the
							// framework never actually calls back through this path.
						},
						done: settled.promise.catch(err => {
							if (limits) limitedFailed = true;
							throw err;
						}).finally(() => {
							if (limits) limitedBusy = false;
							turn.abortSignal?.removeEventListener("abort", onAbort);
							release();
						}),
					};
				},

				doCompact: unsupported("compaction"),
				doContinueTurn: unsupported("continuing a suspended turn"),
				doSuspendTurn: unsupported("suspending a turn"),
				doDetach: unsupported("detaching from a live session"),
				doStop: unsupported("stopping with resumable state"),
				async doDestroy() {
					if (copilot) await runtime.discard(copilot).catch(() => {});
				},
			};
		},

		async catalog(token, operatorModel) {
			let models = await listed(token);
			return models && copilotCatalog(models, operatorModel);
		},

		async shutdown() {
			lists.clear();
			await runtime.shutdown();
		},
	};
}
