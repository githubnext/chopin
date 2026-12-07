/**
 * Chopin's Atomic `HarnessV1` adapter.
 *
 * A Planner session that Chopin registers by session ID runs as a full Atomic
 * session: Atomic builtins, the operator's Atomic resources, a channel working
 * directory, and Chopin as HostInput. Its own turns only offer the tools in
 * `FULL_PLANNER_TOOLS`, the read-only tools the operator's `chopin.plannerTools`
 * setting adds, and Chopin's, and never call a tool that writes, however it is
 * reached. Every other session (the summary and research workers) stays
 * isolated: only Chopin host tools, no host resources, and a checked per-turn
 * tool boundary.
 */

import { HarnessCapabilityUnsupportedError } from "@ai-sdk/harness";
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	FileAuthStorageBackend,
	getAgentConfigPaths,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@bastani/atomic";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryAtAfter } from "@chopin/protocol/provider-wait";
import { textOutput } from "../../chat/activity";
import { ProviderFailure } from "../turn-errors";
import { fullPlanner } from "./full";
import { atomicThinkingLevels, contextLabel } from "../catalog";
import { THREAD_NOTE_TOOL_NAME } from "../tool-names";

import type {
	HarnessV1,
	HarnessV1PromptControl,
	HarnessV1PromptTurnOptions,
	HarnessV1ResponseFormat,
	HarnessV1ResumeSessionState,
	HarnessV1Session,
	HarnessV1StartOptions,
	HarnessV1StreamPart,
	HarnessV1ToolSpec,
} from "@ai-sdk/harness";
import type { Chat as Wire } from "@chopin/protocol";
import type { PlannerTurn } from "../turn-level";
import type {
	AgentSession,
	AgentSessionEvent,
	ExtensionAPI,
	ExtensionFactory,
	ToolDefinition,
} from "@bastani/atomic";

export const ATOMIC_AUTH_MODES = ["auto", "ai-gateway"] as const;

export type AtomicAuthMode = (typeof ATOMIC_AUTH_MODES)[number];

export const ATOMIC_RESULT_TOOL_NAME = "chopin_submit_atomic_result";

export const ATOMIC_RESULT_INSTRUCTION =
	`When you have the final answer for this turn, call the ${ATOMIC_RESULT_TOOL_NAME} tool exactly `
	+ "once with the required fields instead of replying in plain text.";

/** Replaces Atomic's coding-agent preamble on turns that bring no instructions. */
export const ATOMIC_DEFAULT_SYSTEM_PROMPT =
	"Respond to the user's message. Use only the tools this turn provides.";

/**
 * What a full Planner's own turns may call besides Chopin's tools: reading the
 * checkout and the web, asking Decisions, and codemode. Codemode scripts call
 * only the tools this turn already offers, plus non-LLM models such as
 * classifiers and image generators, so it adds no file edits or commands. The
 * Planner cannot edit files, run commands or start agents, so it never
 * implements the plan itself.
 */
export const FULL_PLANNER_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"find",
	"search",
	"web_search",
	"code_search",
	"fetch_content",
	"get_search_content",
	"ask_user_question",
	"codemode",
]);

/**
 * What no full Planner's turn may call, however it is reached: Atomic's `intercom` lets the model
 * pick its target and group, so one document's Planner could reach another's. A thread's one route
 * out is Chopin's `tell_chat_planner`, to its own document's Chat Planner.
 */
export const PLANNER_WITHHELD_TOOLS: ReadonlySet<string> = new Set(["intercom"]);

/**
 * Atomic tools that change files, run commands or start agents, which no setting gives a Planner's
 * own turns and none of its turns may call, a codemode script's call included.
 */
export const WRITING_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"edit",
	"write",
	"kill",
	"subagent",
	"todo",
]);

/**
 * The tools an operator adds to a full Planner's own turns beside `FULL_PLANNER_TOOLS`, named in
 * `chopin.plannerTools` of the agent directory's `settings.json`: read-only tools a package or
 * extension registers, such as a structural code search. Only the operator's file is read; a
 * checkout's project settings can't widen what a Planner may call.
 */
export function operatorPlannerTools(operatorSettings: unknown): ReadonlySet<string> {
	let chopin = (operatorSettings as { chopin?: { plannerTools?: unknown } } | null)?.chopin;
	let names = chopin?.plannerTools;
	if (names === undefined) return new Set();
	if (!Array.isArray(names) || !names.every(name => typeof name === "string" && name !== "")) {
		throw new Error("chopin.plannerTools in the Atomic settings must be a list of tool names.");
	}
	let writing = names.filter(name => WRITING_TOOLS.has(name));
	if (writing.length > 0) {
		throw new Error(
			`chopin.plannerTools names ${
				writing.join(", ")
			}, which can change files, run commands or start agents; a Planner's own turns stay read-only.`,
		);
	}
	return new Set(names);
}

const GATEWAY_PROVIDER = "vercel-ai-gateway";
const OPERATION_TIMEOUT_MS = 10_000;
const BUILTINS_OFF = {
	subagents: false,
	mcp: false,
	"web-access": false,
	intercom: false,
};
const SETTINGS = {
	compaction: { enabled: false },
	sessionSummary: { enabled: false },
	cacheWarming: "off" as const,
};

async function optionalFile(path: string): Promise<string | undefined> {
	return readFile(path, "utf8").catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

/**
 * The operator's settings plus the working directory's project settings, held in
 * memory so the session never writes either file. A verified checkout's
 * `.atomic/settings.json` can add project packages the way it does for a local
 * Atomic session; the empty per-channel directory has none.
 */
async function fullSettings(operator: object, cwd: string): Promise<SettingsManager> {
	let scopes: Record<"global" | "project", string | undefined> = {
		global: JSON.stringify({ ...operator, ...SETTINGS }),
		project: await optionalFile(join(cwd, ".atomic", "settings.json")),
	};
	let manager = SettingsManager.fromStorage({
		withLock(scope, fn) {
			let next = fn(scopes[scope]);
			if (next !== undefined) scopes[scope] = next;
		},
	}, { projectTrusted: true });
	manager.applyOverrides(SETTINGS);
	return manager;
}
const ZERO_USAGE = {
	inputTokens: {
		total: undefined,
		noCache: undefined,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

type Level = ReturnType<AgentSession["getAvailableThinkingLevels"]>[number];

/**
 * The level the session's current model runs when nobody has chosen one, as Atomic starts a
 * session on a model: the level saved for that model in the operator's settings, else their
 * default, else `medium` (Atomic's own default, which it does not export). A level the model does
 * not support is clamped when it is set. It is the model's, not the level the session happened to
 * hold when a person chose one, which belonged to whichever model the session started on.
 */
function ownLevel(session: AgentSession): Level {
	let { model, settingsManager } = session;
	return (model && settingsManager.getModelThinkingLevel(model.provider, model.id))
		?? settingsManager.getDefaultThinkingLevel() ?? "medium";
}

type ProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1];
type Model = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
type ToolOutcome = { output: unknown; isError?: boolean };

/**
 * The models a person may choose for a document's Planner: every chat model the runtime has
 * credentials for that `resolveModel` would run, as `provider/model`, with each model's thinking
 * levels from the model itself. They are listed as the runtime reports them: in its order, which
 * the picker groups by provider where each first appears, and an entry it reports twice stays
 * twice, each with its own levels. A choice of that id runs the first, as `resolveModel` finds
 * it, and the catalog's readers resolve it the same way. `defaultModel` is the deployment's,
 * whose entry is always listed.
 */
export async function atomicCatalog(
	runtime: Pick<ModelRuntime, "getAvailable" | "getModel" | "getProvider">,
	settings: Pick<AtomicSettings, "auth" | "providers">,
	defaultModel: string | undefined,
): Promise<Wire.ModelCatalog> {
	let listed: Array<[id: string, model: Model]> = [];
	for (let model of await runtime.getAvailable()) {
		if (!providerAllowed(settings, model.provider)) continue;
		listed.push([`${model.provider}/${model.id}`, model]);
	}
	let fallback: Model | undefined;
	if (defaultModel) {
		try {
			fallback = resolveModel(runtime, settings, defaultModel);
		} catch {
			// A default Atomic cannot run is not offered; its turns fail as they always did.
		}
		if (fallback && !listed.some(([id]) => id === defaultModel)) {
			listed.push([defaultModel, fallback]);
		}
	}
	return {
		models: listed.map(([id, model]) => {
			let levels = atomicThinkingLevels(model);
			return {
				id,
				name: model.name,
				provider: { id: model.provider, name: runtime.getProvider(model.provider)?.name },
				description: contextLabel(model.contextWindow),
				...(levels.length ? { thinkingLevels: levels } : {}),
				...(model.input ? { inputTypes: [...model.input] } : {}),
			};
		}),
		...(fallback ? { default: { model: defaultModel! } } : {}),
	};
}

export type AtomicSettings = {
	auth: AtomicAuthMode;
	/** Model, as `provider/model`, for turns that name none. */
	model?: string;
	/** Providers registered by code rather than discovered from the host. */
	providers?: Record<string, ProviderConfig>;
	/**
	 * Extension or package paths every Planner session loads, as the CLI's
	 * `--extension` would; their skills register too. Worker sessions never load them.
	 */
	extensions?: readonly string[];
	/** The directory an isolated session's working directory is created in; the system's when absent. */
	tempRoot?: string;
};

export class ToolBoundaryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolBoundaryError";
	}
}

/** What the turn extension enforces; the adapter rewrites it before each turn. */
export type TurnPolicy = {
	hostNames: string[];
	structured: boolean;
	systemPrompt: string;
	result?: { value: unknown };
	full?: boolean;
	/**
	 * Tools refused in this session however they are reached, a codemode script included. A full
	 * Planner also refuses every tool in `WRITING_TOOLS` that way.
	 */
	withheld?: ReadonlySet<string>;
};

/**
 * Registers the terminating result tool and applies the per-turn policy: the
 * active tools and the exact system prompt. `structured` comes only from the
 * turn's response format, never from prompt text, so quoted chat cannot switch
 * the result tool on.
 */
export function atomicTurnExtension(policy: TurnPolicy): ExtensionFactory {
	return (atomic: ExtensionAPI): void => {
		atomic.registerTool({
			name: ATOMIC_RESULT_TOOL_NAME,
			label: "Submit result",
			description: "Submit the final structured result for this turn.",
			parameters: { type: "object", additionalProperties: true } as ToolDefinition["parameters"],
			maxResultSizeChars: Infinity,
			async execute(_toolCallId, params) {
				policy.result = { value: params };
				return {
					content: [{ type: "text", text: "Result received." }],
					details: params,
					terminate: true,
				};
			},
		});
		// A subagent an extension starts from the session does not run the Planner's turns.
		let child = false;
		atomic.on("session_start", (_event, ctx) => {
			child = ctx.subagentPolicy !== undefined;
		});
		atomic.on("before_agent_start", event => {
			if (child) {
				atomic.setActiveTools(
					atomic.getActiveTools().filter(name => name !== ATOMIC_RESULT_TOOL_NAME),
				);
				return;
			}
			if (!policy.full) atomic.setActiveTools(activeNames(policy));
			return {
				systemPrompt: policy.full
					? `${event.systemPrompt}\n\n${policy.systemPrompt}`
					: policy.systemPrompt,
			};
		});
		atomic.on("tool_call", event => {
			if (child) {
				if (event.toolName !== ATOMIC_RESULT_TOOL_NAME) return;
				return { block: true, reason: `${event.toolName} is not available in a subagent.` };
			}
			if (
				policy.withheld?.has(event.toolName) || policy.full && WRITING_TOOLS.has(event.toolName)
			) {
				return { block: true, reason: `${event.toolName} is not available to a Chopin Planner.` };
			}
			if (policy.full && event.toolName !== ATOMIC_RESULT_TOOL_NAME) return;
			if (activeNames(policy).includes(event.toolName)) return;
			return { block: true, reason: `${event.toolName} is not available in this turn.` };
		});
	};
}

function activeNames(policy: TurnPolicy): string[] {
	return policy.structured ? [...policy.hostNames, ATOMIC_RESULT_TOOL_NAME] : [...policy.hostNames];
}

export function turnSystemPrompt(
	instructions: string | undefined,
	responseFormat: HarnessV1ResponseFormat | undefined,
): string {
	let result = responseFormat?.type === "json"
		? [
			ATOMIC_RESULT_INSTRUCTION,
			responseFormat.description,
			`The ${ATOMIC_RESULT_TOOL_NAME} arguments must match this JSON schema: ${
				JSON.stringify(responseFormat.schema ?? { type: "object" })
			}`,
		].filter(Boolean).join("\n")
		: undefined;
	return [instructions, result].filter(Boolean).join("\n\n") || ATOMIC_DEFAULT_SYSTEM_PROMPT;
}

/** Whether `HARNESS_AUTH` lets this provider's models run: the gateway's, and ones code registered. */
function providerAllowed(
	settings: Pick<AtomicSettings, "auth" | "providers">,
	provider: string,
): boolean {
	return settings.auth !== "ai-gateway" || provider === GATEWAY_PROVIDER
		|| Object.hasOwn(settings.providers ?? {}, provider);
}

/** Looks up `provider/model` without letting Atomic substitute a default. */
export function resolveModel(
	runtime: Pick<ModelRuntime, "getModel">,
	settings: Pick<AtomicSettings, "auth" | "providers">,
	requested: string | undefined,
): Model {
	if (!requested) throw new Error("Atomic needs a model named as provider/model.");
	let slash = requested.indexOf("/");
	let provider = requested.slice(0, slash);
	let model = slash > 0 ? runtime.getModel(provider, requested.slice(slash + 1)) : undefined;
	if (!model) throw new Error(`Atomic does not recognize model ${requested}`);
	if (!providerAllowed(settings, provider)) {
		throw new Error(
			`HARNESS_AUTH ai-gateway allows only ${GATEWAY_PROVIDER} models, not ${requested}`,
		);
	}
	return model;
}

/**
 * Credentials live only in memory. `auto` copies the host's Atomic login once,
 * read without a lock file, so a token refresh can never be written back.
 */
async function createRuntime(settings: AtomicSettings): Promise<ModelRuntime> {
	let login = {};
	if (settings.auth === "auto") {
		let paths = getAgentConfigPaths("auth.json");
		let content = new FileAuthStorageBackend(paths[0], paths).read();
		if (content) login = JSON.parse(content);
	}
	let runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(login),
		modelsPath: null,
		allowModelNetwork: false,
	});
	for (let [id, config] of Object.entries(settings.providers ?? {})) {
		runtime.registerProvider(id, config);
	}
	return runtime;
}

function unsupported(capability: string): HarnessCapabilityUnsupportedError {
	return new HarnessCapabilityUnsupportedError({
		harnessId: "atomic",
		message: `Atomic adapter does not support ${capability}.`,
	});
}

function bounded<T>(operation: Promise<T>, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		operation,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), OPERATION_TIMEOUT_MS);
		}),
	]).finally(() => clearTimeout(timer));
}

/** An image as Atomic's prompt takes it. */
type ImageContent = { type: "image"; data: string; mimeType: string };

/**
 * What a turn's prompt comes to for Atomic: its text, with each text file written into it under its
 * name, and each image as the image Atomic's own prompt takes. Anything else is not offered.
 */
export function promptParts(
	prompt: HarnessV1PromptTurnOptions["prompt"],
): { text: string; images: ImageContent[] } {
	if (typeof prompt === "string") return { text: prompt, images: [] };
	if (typeof prompt.content === "string") return { text: prompt.content, images: [] };
	let texts: string[] = [];
	let images: ImageContent[] = [];
	for (let part of prompt.content) {
		if (part.type === "text") texts.push(part.text);
		else if (part.type === "image" || part.type === "file" && part.mediaType.startsWith("image/")) {
			let data = part.type === "image" ? part.image : part.data;
			let mimeType = part.mediaType ?? "image/png";
			if (!(data instanceof Uint8Array)) throw unsupported("image prompt parts that are not bytes");
			images.push({ type: "image", data: Buffer.from(data).toString("base64"), mimeType });
		} else if (part.type === "file" && part.data instanceof Uint8Array) {
			texts.push(
				`<file name=${JSON.stringify(part.filename ?? "file")}>\n${
					new TextDecoder().decode(part.data)
				}\n</file>`,
			);
		} else throw unsupported(`${part.type} prompt parts`);
	}
	return { text: texts.join("\n\n"), images };
}

function sameNames(actual: readonly string[], expected: readonly string[]): boolean {
	let left = [...actual].sort();
	let right = [...expected].sort();
	return left.length === right.length && left.every((name, index) => name === right[index]);
}

/** What a freshly built session exposes beyond the turn extension and the host tools, if anything. */
export function hostLeak(
	session: Pick<AgentSession, "getAllTools" | "resourceLoader">,
	extensions: number,
	hostNames: readonly string[],
): string | undefined {
	let resources = session.resourceLoader;
	let tools = session.getAllTools().map(tool => tool.name);
	let found = [
		extensions !== 1 && `${extensions} extensions`,
		!sameNames(tools, [...hostNames, ATOMIC_RESULT_TOOL_NAME]) && `tools ${tools.join(", ")}`,
		resources.getAgentsFiles().agentsFiles.length > 0 && "context files",
		resources.getSkills().skills.length > 0 && "skills",
		resources.getPrompts().prompts.length > 0 && "prompt templates",
		resources.getAppendSystemPrompt().length > 0 && "appended system prompts",
		resources.getSystemPrompt() !== ATOMIC_DEFAULT_SYSTEM_PROMPT && "a host system prompt",
	].filter(Boolean);
	return found.length > 0 ? found.join("; ") : undefined;
}

/** What `onSessionEntries` is handed: the session's `FileEntry[]` (`[header, ...entries]`) and its leaf. */
export type SaveEntries = (entries: unknown[], leafId: string | null) => void;

/**
 * Saves a session's every entry through `save`, each snapshot replacing the last. Once a
 * compaction is appended Atomic keeps only the current context window in memory, so a snapshot
 * then waits for the whole history to load, and any snapshot asked for meanwhile waits behind it:
 * a snapshot never replaces a fuller one. The returned function settles once its snapshot is saved.
 */
export function entrySnapshots(save: SaveEntries): (manager: SessionManager) => Promise<void> {
	let emit = (manager: SessionManager) => {
		let header = manager.getHeader();
		if (header) save([header, ...manager.getEntries()], manager.getLeafId());
	};
	let saved = Promise.resolve();
	let queued = 0;
	return manager => {
		if (queued === 0 && manager.hasFullHistory()) {
			emit(manager);
			return saved;
		}
		queued++;
		saved = saved.then(async () => {
			await manager.loadFullHistory();
			emit(manager);
		}).catch(error => console.error("[agent] Atomic session entries were not saved:", error))
			.finally(() => queued--);
		return saved;
	};
}

function serialize(output: unknown): string {
	return typeof output === "string" ? output : JSON.stringify(output ?? null);
}

/** Atomic's tool result as one string: its text content when it has any, else its JSON. */
export function resultText(result: unknown): string {
	let content = (result as { content?: unknown } | null)?.content;
	if (Array.isArray(content)) {
		let text = content.flatMap(part => part?.type === "text" ? [String(part.text)] : []);
		if (text.length > 0) return text.join("\n");
	}
	return serialize(result);
}

export function resultWithImages(result: unknown, toolName: string): NonNullable<unknown> {
	let content = (result as { content?: unknown } | null)?.content;
	let made = toolName !== "read" && Array.isArray(content)
		&& content.some(part => part?.type === "image");
	return made ? { content } : resultText(result);
}

/**
 * The stream parts for a tool Atomic runs itself: a builtin or extension tool.
 * Host tools report through `hostTool`, and a nested call belongs to its
 * parent's row.
 */
export function ownToolParts(
	event: AgentSessionEvent,
	hostNames: readonly string[],
): HarnessV1StreamPart[] {
	if (
		event.type !== "tool_execution_start" && event.type !== "tool_execution_update"
		&& event.type !== "tool_execution_end"
	) return [];
	if (
		event.parentToolCallId || hostNames.includes(event.toolName)
		|| event.toolName === ATOMIC_RESULT_TOOL_NAME
	) return [];
	let own = { toolCallId: event.toolCallId, toolName: event.toolName };
	if (event.type === "tool_execution_start") {
		return [{
			type: "tool-call",
			...own,
			input: JSON.stringify(event.args ?? {}),
			providerExecuted: true,
			dynamic: true,
		}];
	}
	return [{
		type: "tool-result",
		...own,
		result: event.type === "tool_execution_end"
			? resultWithImages(event.result, event.toolName)
			: resultText(event.partialResult),
		...(event.type === "tool_execution_end"
			? { isError: event.isError }
			: { preliminary: true }),
		dynamic: true,
	}];
}

/**
 * The streaming input of a tool call: its row can open before its arguments
 * finish. An isolated session streams only its host tools, so a hallucinated
 * tool stays out of the stream.
 */
export function inputParts(
	update: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"],
	inputs: Map<number, string>,
	hostNames: readonly string[],
	full: boolean,
): HarnessV1StreamPart[] {
	if (!update.type.startsWith("toolcall_") || !("contentIndex" in update)) return [];
	let id = inputs.get(update.contentIndex);
	if (update.type === "toolcall_start") {
		let call = update.partial.content[update.contentIndex];
		if (call?.type !== "toolCall" || !full && !hostNames.includes(call.name)) return [];
		inputs.set(update.contentIndex, call.id);
		return [{
			type: "tool-input-start",
			id: call.id,
			toolName: call.name,
			...(hostNames.includes(call.name) ? {} : { providerExecuted: true, dynamic: true }),
		}];
	}
	if (!id) return [];
	if (update.type === "toolcall_delta") {
		return [{ type: "tool-input-delta", id, delta: update.delta }];
	}
	inputs.delete(update.contentIndex);
	return [{ type: "tool-input-end", id }];
}

/** How a turn's last reply ended, as Atomic told it. */
export type LastReply = {
	stopReason: string;
	errorMessage?: string;
	/** How long the model's provider asked Atomic to wait (`Retry-After`), where it did. */
	retryAfterMs?: number;
	/** What Atomic recorded of a failure, the HTTP status a provider answered with among it. */
	diagnostics?: readonly { type: string; details?: unknown }[];
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
	};
};

/**
 * What a turn whose last reply ended without finishing fails with, in Atomic's words with any
 * credential they echo masked, as every log that keeps them shows them (`textOutput`). A reply its
 * model's provider failed is a `ProviderFailure`, told apart without those words by the HTTP status
 * Atomic recorded (`provider_response_failure`), the Planner's own `model`, and when a wait the
 * provider asked for ends. A reply Atomic aborted itself is its words alone, with no wait to keep.
 */
export function replyFailure(
	reply: LastReply,
	model: { provider: string; id: string } | undefined,
	now: number,
): Error {
	let words = textOutput(reply.errorMessage ?? "Atomic turn failed.");
	if (reply.stopReason !== "error") return new Error(words);
	let status = reply.diagnostics
		?.filter(diagnostic => diagnostic.type.endsWith("_response_failure"))
		.map(diagnostic => (diagnostic.details as { status?: unknown } | undefined)?.status)
		.find(value =>
			typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
		);
	let retryAt = retryAtAfter(reply.retryAfterMs, now);
	return new ProviderFailure(words, {
		...typeof status === "number" ? { status } : {},
		...model ? { provider: model.provider, model: model.id } : {},
		...retryAt !== undefined ? { retryAt } : {},
	});
}

type Run = {
	emit: (part: HarnessV1StreamPart) => void;
	pending: Map<string, (outcome: ToolOutcome) => void>;
	blocks: Map<number, { id: string; kind: "text" | "reasoning" }>;
	inputs: Map<number, string>;
	stopped: boolean;
	failure?: Error;
	last?: LastReply;
	stop: () => void;
	/** Gives the model a person's message at its next step, between a step's tool calls and its next call. */
	steer: (text: string) => Promise<void>;
	/** Settles once Atomic has begun the turn's prompt, or the turn is over. */
	begun: PromiseWithResolvers<void>;
	done: Promise<void>;
};

function control(run: Run): HarnessV1PromptControl {
	return {
		async submitToolResult({ toolCallId, output, isError }) {
			run.pending.get(toolCallId)?.({ output, isError });
		},
		async submitToolApproval() {
			// The adapter emits no approval requests; there is nothing to answer.
		},
		submitUserMessage: text => run.steer(text),
		done: run.done,
	};
}

function listen(run: Run, signal: AbortSignal | undefined): void {
	if (!signal) return;
	if (signal.aborted) run.stop();
	else signal.addEventListener("abort", run.stop, { once: true });
	void run.done.catch(() => {}).finally(() => signal.removeEventListener("abort", run.stop));
}

/**
 * The commands an Atomic session in `cwd` offers as `/name`: its prompt templates and its skills
 * (named `skill:name`, as Atomic invokes them). It reads them
 * from a session built as a Planner's is, in the operator's agent directory and the checkout, and
 * ends that session at once: nothing is sent to a model. Atomic's own extension commands are not
 * listed, since a person could not run them from a message.
 */
export async function sessionCommands(
	runtime: ModelRuntime,
	settings: Pick<AtomicSettings, "extensions">,
	cwd: string,
	agentDir = getAgentDir(),
): Promise<Wire.CommandOption[]> {
	let operator = JSON.parse(await optionalFile(join(agentDir, "settings.json")) ?? "{}");
	let settingsManager = await fullSettings(operator, cwd);
	let loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: [...settings.extensions ?? []],
	});
	await loader.reload();
	let { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		fallbackModels: [],
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
		resourceLoader: loader,
	});
	try {
		let commands: Wire.CommandOption[] = [];
		for (let template of session.promptTemplates) {
			commands.push({ name: template.name, description: template.description, kind: "prompt" });
		}
		for (let skill of loader.getSkillCatalog?.().commands ?? []) {
			commands.push({
				name: `skill:${skill.name}`,
				description: skill.description,
				kind: "skill",
			});
		}
		return commands;
	} finally {
		await session.dispose();
	}
}

/** Host-process `HarnessV1` implementation over `@bastani/atomic`. */
export function createAtomicAdapter(
	settings: AtomicSettings,
): HarnessV1 & {
	shutdown(): Promise<void>;
	/** A turn takes a person's message while it runs, through `submitUserMessage`. */
	steers: true;
	/** What a document's Planner can be set to run; see `atomicCatalog`. */
	catalog(defaultModel: string | undefined): Promise<Wire.ModelCatalog>;
	/** The commands a Planner working in `cwd` offers; see `sessionCommands`. */
	commands(cwd: string): Promise<Wire.CommandOption[]>;
} {
	if (!ATOMIC_AUTH_MODES.includes(settings.auth)) {
		throw new Error(`HARNESS_AUTH ${settings.auth} is not a supported atomic authentication mode`);
	}
	let runtime: Promise<ModelRuntime> | undefined;
	let open = new Set<HarnessV1Session>();

	return {
		specificationVersion: "harness-v1",
		harnessId: "atomic",
		builtinTools: {},
		supportsBuiltinToolFiltering: true,
		steers: true,

		async doStart(startOptions: HarnessV1StartOptions): Promise<HarnessV1Session> {
			if (startOptions.resumeFrom || startOptions.continueFrom) {
				throw unsupported("resuming an in-memory session");
			}
			let directory: string | undefined;
			let full = fullPlanner(startOptions.sessionId);
			let sessionManager: SessionManager | undefined;
			let settingsManager = SettingsManager.inMemory(SETTINGS);
			let policy: TurnPolicy = {
				full: !!full,
				...(full ? { withheld: PLANNER_WITHHELD_TOOLS } : {}),
				hostNames: [],
				structured: false,
				systemPrompt: ATOMIC_DEFAULT_SYSTEM_PROMPT,
			};
			let live: { session: AgentSession; signature: string; release: () => void } | undefined;
			/** Whether a person's level is applied to the session now. */
			let levelChosen = false;
			let current: Run | undefined;
			let closed: Promise<void> | undefined;

			function hostTool(spec: HarnessV1ToolSpec): ToolDefinition {
				return {
					name: spec.name,
					label: spec.name,
					description: spec.description ?? "",
					parameters: (spec.inputSchema ?? { type: "object" }) as ToolDefinition["parameters"],
					maxResultSizeChars: Infinity,
					async execute(toolCallId, params, signal) {
						let run = current;
						if (!run || run.stopped || signal?.aborted) throw new Error("The turn was aborted.");
						let settled = Promise.withResolvers<ToolOutcome>();
						let abort = () => settled.resolve({ output: "The turn was aborted.", isError: true });
						run.pending.set(toolCallId, settled.resolve);
						signal?.addEventListener("abort", abort, { once: true });
						run.emit({
							type: "tool-call",
							toolCallId,
							toolName: spec.name,
							input: JSON.stringify(params ?? {}),
						});
						let outcome = await settled.promise;
						signal?.removeEventListener("abort", abort);
						run.pending.delete(toolCallId);
						if (run.stopped || signal?.aborted) throw new Error("The turn was aborted.");
						run.emit({
							type: "tool-result",
							toolCallId,
							toolName: spec.name,
							result: (outcome.output ?? null) as NonNullable<unknown>,
							isError: outcome.isError,
						});
						if (outcome.isError) throw new Error(serialize(outcome.output));
						return { content: [{ type: "text", text: serialize(outcome.output) }], details: {} };
					},
				};
			}

			function observe(session: AgentSession, event: AgentSessionEvent): void {
				let run = current;
				if (!run) {
					if (event.type === "agent_start" || event.type === "turn_start") {
						void session.agent.abort();
					}
					return;
				}
				if (event.type === "agent_start") run.begun.resolve();
				if (event.type === "turn_start") {
					let offered = session.agent.state.tools.map(tool => tool.name);
					if (!full && !sameNames(offered, activeNames(policy))) {
						run.failure ??= new ToolBoundaryError(
							`Atomic offered unexpected tools: ${offered.join(", ") || "none"}.`,
						);
						run.stop();
					}
					if (run.stopped) session.agent.abort();
					return;
				}
				if (full) {
					for (let part of ownToolParts(event, policy.hostNames)) {
						if (part.type === "tool-result") {
							full.toolReport?.(
								part.toolCallId,
								part.result,
								part.preliminary ? "running" : part.isError ? "failed" : "done",
							);
						}
						run.emit(part);
					}
					if (
						event.type === "entry_appended" || event.type === "message_end"
						|| event.type === "compaction_end"
					) {
						void saveEntries();
					}
				}
				if (event.type === "compaction_start") {
					run.emit({ type: "raw", rawValue: { type: "compacting" } });
					return;
				}
				if (event.type === "compaction_end") {
					if (!event.aborted && event.result) {
						run.emit({
							type: "compaction",
							trigger: event.reason === "manual" ? "manual" : "auto",
							summary: event.result.compactedText,
							tokensBefore: event.result.tokensBefore,
							tokensAfter: event.result.stats.tokensAfter,
						});
					} else {
						run.emit({ type: "raw", rawValue: { type: "compaction-idle" } });
					}
					return;
				}
				if (
					!("message" in event) || typeof event.message !== "object" || event.message === null
					|| event.message.role !== "assistant"
				) return;
				if (event.type === "message_start") {
					run.blocks.clear();
					run.inputs.clear();
				} else if (event.type === "message_end") {
					for (let block of run.blocks.values()) {
						run.emit({ type: `${block.kind}-end`, id: block.id });
					}
					run.blocks.clear();
					run.last = event.message;
				} else if (event.type === "message_update" && !policy.structured) {
					let update = event.assistantMessageEvent;
					for (let part of inputParts(update, run.inputs, policy.hostNames, !!full)) run.emit(part);
					let kind = update.type.startsWith("text_")
						? "text" as const
						: update.type.startsWith("thinking_")
						? "reasoning" as const
						: undefined;
					if (!kind || !("contentIndex" in update)) return;
					let block = run.blocks.get(update.contentIndex);
					if (!block) {
						block = { id: crypto.randomUUID(), kind };
						run.blocks.set(update.contentIndex, block);
						run.emit({ type: `${kind}-start`, id: block.id });
					}
					if (update.type === "text_delta" || update.type === "thinking_delta") {
						run.emit({ type: `${kind}-delta`, id: block.id, delta: update.delta });
					} else if (update.type === "text_end" || update.type === "thinking_end") {
						run.emit({ type: `${kind}-end`, id: block.id });
						run.blocks.delete(update.contentIndex);
					}
				}
			}

			let entries = full?.onSessionEntries ? entrySnapshots(full.onSessionEntries) : undefined;
			let saveEntries = async () => {
				if (entries && sessionManager) await entries(sessionManager);
			};

			let plannerTools: ReadonlySet<string> = new Set();

			async function prepare(turn: PlannerTurn): Promise<AgentSession> {
				if (turn.skills.length > 0) throw unsupported("skills");
				let hostNames = turn.tools.map(spec => spec.name);
				if (hostNames.includes(ATOMIC_RESULT_TOOL_NAME)) {
					throw new Error(
						`Host tool name ${ATOMIC_RESULT_TOOL_NAME} is reserved for structured output.`,
					);
				}
				let models = await (runtime ??= createRuntime(settings));
				let model = resolveModel(models, settings, turn.model ?? settings.model);
				let signature = JSON.stringify(turn.tools);
				if (live && live.signature !== signature) {
					live.release();
					await live.session.dispose();
					live = undefined;
				}
				policy.hostNames = hostNames;
				policy.structured = false;
				if (!live) {
					if (!full) {
						directory ??= await mkdtemp(
							join(settings.tempRoot ?? tmpdir(), "chopin-atomic-planner-"),
						);
					}
					let cwd = full?.cwd ?? directory!;
					let agentDir = full ? getAgentDir() : directory!;
					if (full) {
						let operator = JSON.parse(await optionalFile(join(agentDir, "settings.json")) ?? "{}");
						plannerTools = operatorPlannerTools(operator);
						settingsManager = await fullSettings(operator, cwd);
					}
					if (!sessionManager) {
						if (full?.sessionEntries?.length) {
							let seeded = await SessionManager.inMemory(
								cwd,
								undefined,
								structuredClone(full.sessionEntries) as Parameters<
									typeof SessionManager.inMemory
								>[2],
							);
							// Atomic opens a session at its current context window; a fork point, and every
							// snapshot saved from here, needs the whole tree.
							await seeded.loadFullHistory();
							if (full.branchLeafId !== undefined) {
								if (full.branchLeafId === null) await seeded.resetLeaf();
								else if (seeded.getEntry(full.branchLeafId)) {
									await seeded.branch(full.branchLeafId);
								}
							}
							sessionManager = seeded;
						} else {
							sessionManager = SessionManager.inMemory(cwd);
						}
					}
					let loader = new DefaultResourceLoader({
						cwd,
						agentDir,
						settingsManager,
						...(full ? { additionalExtensionPaths: [...settings.extensions ?? []] } : {
							noExtensions: true,
							noBuiltinExtensions: true,
							noSkills: true,
							noPromptTemplates: true,
							noThemes: true,
							noContextFiles: true,
							systemPrompt: ATOMIC_DEFAULT_SYSTEM_PROMPT,
							appendSystemPrompt: [],
						}),
						extensionFactories: [atomicTurnExtension(policy)],
					});
					await loader.reload();
					let created = await createAgentSession({
						cwd,
						agentDir,
						modelRuntime: models,
						model,
						fallbackModels: [],
						sessionManager,
						settingsManager,
						resourceLoader: loader,
						builtins: full ? undefined : BUILTINS_OFF,
						tools: full ? undefined : [...hostNames, ATOMIC_RESULT_TOOL_NAME],
						extensionBindings: full ? { humanInput: full.humanInput } : undefined,
						customTools: turn.tools.map(hostTool),
					});
					// Never `startPendingRecovery()`: it replays undelivered work as turns Chopin did not
					// start, and an interrupted turn is never replayed.
					let session = created.session;
					let leak = full
						? undefined
						: hostLeak(session, created.extensionsResult.extensions.length, hostNames);
					if (leak || closed) {
						try {
							await session.dispose();
						} finally {
							// Closing during setup ran cleanup before this directory existed.
							if (closed && directory) {
								await rm(directory, { recursive: true, force: true });
								directory = undefined;
							}
						}
						throw leak
							? new ToolBoundaryError(`Atomic session is not isolated: ${leak}.`)
							: new Error("Atomic session is closed.");
					}
					let registered = session.getAllTools().map(tool => tool.name);
					console.log(`[agent] ${registered.length} tools: ${registered.sort().join(", ")}`);
					if (policy.withheld) {
						let route = hostNames.includes(THREAD_NOTE_TOOL_NAME) ? THREAD_NOTE_TOOL_NAME : "none";
						let withheld = [...policy.withheld].join(", ");
						console.log(`[agent] Planner withholds ${withheld}; route out: ${route}`);
					}
					live = {
						session,
						signature,
						release: session.subscribe(event => observe(session, event)),
					};
				} else if (
					live.session.model?.provider !== model.provider || live.session.model.id !== model.id
				) {
					await live.session.setModel(model);
				}
				await applyLevel(live.session, turn.thinkingLevel);
				return live.session;
			}

			/**
			 * A person's thinking level for this turn, or the model's own again once nobody's is
			 * chosen. Atomic clamps a level to what the model supports; the server only ever sends
			 * one the catalog listed for it.
			 */
			async function applyLevel(session: AgentSession, level: string | undefined): Promise<void> {
				if (level !== undefined) {
					await session.setThinkingLevel(level as Level);
					levelChosen = true;
				} else if (levelChosen) {
					await session.setThinkingLevel(ownLevel(session));
					levelChosen = false;
				}
			}

			async function close(): Promise<void> {
				open.delete(handle);
				let run = current;
				if (run) {
					run.stop();
					await bounded(run.done, "Atomic turn did not stop.").catch(() => {});
				}
				try {
					if (live) {
						live.release();
						await bounded(live.session.dispose(), "Atomic session disposal timed out.");
					}
				} finally {
					live = undefined;
					if (directory) await rm(directory, { recursive: true, force: true });
				}
			}

			async function stopped(): Promise<HarnessV1ResumeSessionState> {
				await (closed ??= close());
				return {
					type: "resume-session",
					harnessId: "atomic",
					specificationVersion: "harness-v1",
					data: {},
				};
			}

			let handle: HarnessV1Session = {
				sessionId: startOptions.sessionId,
				isResume: false,

				async doPromptTurn(turn: PlannerTurn): Promise<HarnessV1PromptControl> {
					if (closed) throw new Error("Atomic session is closed.");
					if (current) throw new Error("Atomic session already has an active turn.");
					let { text, images } = promptParts(turn.prompt);
					let agent = await prepare(turn);
					let structured = turn.responseFormat?.type === "json";
					let names = full
						? agent.getAllTools().map(tool => tool.name).filter(name =>
							!policy.withheld?.has(name)
							&& (FULL_PLANNER_TOOLS.has(name) || plannerTools.has(name)
								|| policy.hostNames.includes(name))
						)
						: policy.hostNames;
					let expected = structured ? [...names, ATOMIC_RESULT_TOOL_NAME] : names;
					agent.setActiveToolsByName(expected);
					if (!sameNames(agent.getActiveToolNames(), expected)) {
						throw new ToolBoundaryError(
							`Atomic active tools do not match the turn: ${
								agent.getActiveToolNames().join(", ")
							}.`,
						);
					}
					if (full) full.activeTools = names;
					policy.structured = structured;
					policy.systemPrompt = turnSystemPrompt(turn.instructions, turn.responseFormat);
					policy.result = undefined;

					let run: Run = {
						emit: turn.emit,
						pending: new Map(),
						blocks: new Map(),
						inputs: new Map(),
						stopped: false,
						stop: () => {
							if (run.stopped) return;
							run.stopped = true;
							for (let resolve of run.pending.values()) {
								resolve({ output: "The turn was aborted.", isError: true });
							}
							run.pending.clear();
							void bounded(agent.abort(), "Atomic abort timed out.").catch(() => {});
						},
						begun: Promise.withResolvers<void>(),
						steer: async text => {
							// A message given as the turn opens waits for Atomic to begin its prompt.
							if (!run.stopped && current === run && !agent.isStreaming) {
								await bounded(run.begun.promise, "Atomic turn did not begin.");
							}
							// Atomic would start a turn of its own for a message it is given while idle, and
							// Chopin never starts one it did not ask for.
							if (run.stopped || current !== run || !agent.isStreaming) {
								throw new Error("The turn is not running.");
							}
							await bounded(
								agent.steer(text, undefined, { expandPromptTemplates: false }),
								"Atomic steering timed out.",
							);
						},
						done: Promise.resolve(),
					};
					current = run;
					run.done = (async () => {
						try {
							if (!run.stopped) {
								run.emit({ type: "stream-start", modelId: agent.model?.id });
								await agent.agent.waitForIdle();
								if (full && turn.context && !run.stopped) {
									await agent.sendCustomMessage(
										{ customType: "chopin.turn_context", content: turn.context, display: false },
										{ triggerTurn: false },
									);
								}
								if (!run.stopped) {
									await agent.prompt(text, {
										expandPromptTemplates: !!full,
										...(images.length ? { images } : {}),
									});
								}
							}
							if (run.failure) throw run.failure;
							if (run.stopped) return;
							if (run.last?.stopReason === "error" || run.last?.stopReason === "aborted") {
								throw replyFailure(run.last, agent.model, Date.now());
							}
							if (structured) {
								if (!policy.result) {
									throw new Error("Atomic turn ended without a structured result.");
								}
								let id = crypto.randomUUID();
								run.emit({ type: "text-start", id });
								run.emit({ type: "text-delta", id, delta: JSON.stringify(policy.result.value) });
								run.emit({ type: "text-end", id });
							}
							let recorded = run.last?.usage;
							let inputTotal = (recorded?.input ?? 0) + (recorded?.cacheRead ?? 0)
								+ (recorded?.cacheWrite ?? 0);
							let outputTotal = recorded?.output ?? 0;
							let hasUsage = inputTotal + outputTotal > 0;
							let turnUsage = hasUsage
								? {
									inputTokens: {
										total: inputTotal,
										noCache: recorded?.input ?? 0,
										cacheRead: recorded?.cacheRead ?? 0,
										cacheWrite: recorded?.cacheWrite ?? 0,
									},
									outputTokens: {
										total: outputTotal,
										text: outputTotal,
										reasoning: 0,
									},
								}
								: ZERO_USAGE;
							if (hasUsage && agent.model?.contextWindow && agent.model.contextWindow > 0) {
								run.emit({
									type: "raw",
									rawValue: {
										type: "context-window",
										contextWindow: agent.model.contextWindow,
									},
								});
							}
							if (full) await saveEntries();
							run.emit({
								type: "finish-step",
								finishReason: { unified: "stop", raw: undefined },
								usage: turnUsage,
							});
							run.emit({
								type: "finish",
								finishReason: { unified: "stop", raw: undefined },
								totalUsage: turnUsage,
							});
						} finally {
							if (current === run) current = undefined;
							run.begun.resolve();
						}
					})();
					listen(run, turn.abortSignal);
					return control(run);
				},

				async doContinueTurn(turn): Promise<HarnessV1PromptControl> {
					let run = current;
					if (!run) throw unsupported("continuing a turn that is no longer running");
					run.emit = turn.emit;
					listen(run, turn.abortSignal);
					return control(run);
				},

				async doCompact() {
					throw unsupported("compaction");
				},
				async doSuspendTurn() {
					throw unsupported("suspending a turn");
				},
				doDetach: stopped,
				doStop: stopped,
				async doDestroy() {
					await (closed ??= close());
				},
			};
			open.add(handle);
			return handle;
		},

		async catalog(defaultModel) {
			return atomicCatalog(await (runtime ??= createRuntime(settings)), settings, defaultModel);
		},

		async commands(cwd) {
			return sessionCommands(await (runtime ??= createRuntime(settings)), settings, cwd);
		},

		async shutdown() {
			await Promise.allSettled([...open].map(session => session.doDestroy()));
		},
	};
}
