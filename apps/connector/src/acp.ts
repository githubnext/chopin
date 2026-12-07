import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type {
	McpServer,
	RequestPermissionRequest,
	SessionConfigOption,
	SessionNotification,
} from "@agentclientprotocol/sdk";
import type { Chat } from "@chopin/protocol";
import { retryAtAfter } from "@chopin/protocol/provider-wait";
import type { FailureFacts } from "@chopin/protocol/agent-failure";
import { buildLevel, buildModel, modelWords } from "./build-model";
import { PROCESSES, stopBackend } from "./planner";
import { signalProcessGroup } from "./processes";
import type { GuestRepository } from "./launch-spec";
import { type NoRoom, type OutOfMemory, type Sandbox, spawnIn } from "./sandbox";
import { type LaunchLines, launchLines } from "./launch-lines";
import { mxcError, mxcWords } from "./mxc-error";
import { shownText } from "./terminal-text";
import { wholeExit } from "./windows-exit";
import { checkedHow } from "@chopin/protocol/planner-start";
import { VERSION } from "./version";
import { timedOut } from "./told-chopin";
import { atMost, background, later } from "./background";
import {
	CHOPIN_USES_META,
	GITHUB_TOOLS,
	HOSTED_SERVICES,
	parseHostedUses,
	RELAY_GIT,
} from "./hosted-services";

export { CHOPIN_USES_META, GITHUB_TOOLS, HOSTED_SERVICES, parseHostedUses, RELAY_GIT };

/** How long a stopped agent's process group has to exit before it is killed. */
const AGENT_STOP = { ...PROCESSES, graceMs: 1000 };

export type AgentOptions = {
	command: string[];
	cwd: string;
	prompt: string | ((relocate: (path: string) => string) => string);
	mcpServers:
		| McpServer[]
		| ((http: boolean, relocate: (path: string) => string) => McpServer[]);
	signal: AbortSignal;
	onSession?: (id: string) => Promise<void>;
	onUpdate: (value: SessionNotification) => void;
	permission: (request: RequestPermissionRequest) => Promise<string | undefined>;
	stderr?: (chunk: string) => void;
	/** Added to the agent's environment, such as Git configuration that refuses pushes. */
	env?: Record<string, string>;
	/**
	 * Called once the agent has a session, or with how it ended and the first line of its stderr
	 * when it fails before one.
	 */
	onStart?: (failure?: AgentFailure) => void;
	/** Called with the agent's name and version once it has answered initialize with them. */
	onInfo?: (info: AgentInfo) => void;
	/**
	 * A build's: the model and thinking level chosen in its document's Chat (`choice`, undefined
	 * where Chopin sent none), which its session runs where the agent offers them (see
	 * `build-model.ts`). `said` hears what it runs and why, each name and reason in it `masked`
	 * before it is cut short.
	 */
	model?: {
		choice: Chat.ModelChoice | undefined;
		said: (text: string) => void;
		masked?: (text: string) => string;
		/** Hears the chosen model once the session runs it, Chopin's choice and not the agent's own. */
		chosen?: (model: string) => void;
	};
	/** Where the agent starts: a sandbox of its own. */
	sandbox: Sandbox;
	/** What it may write beside its worktree, and its own files in the connector's state directory. */
	writable?: string[];
	own?: string[];
	/**
	 * The agent's own state directory, for a run handed AI grants: nothing of the machine's agent
	 * setup reaches it, in its environment or on disk (see `Launch.agentHome`).
	 */
	agentHome?: string;
	/** The repository its guest clones and works in (see `Launch.repository`). */
	repository?: GuestRepository;
	/** How long the agent's turn may run before it is stopped; no limit unless said. */
	limitMs?: number;
	/** What it is, as `chopin status` names it while it waits for room (see `Launch.what`). */
	what?: string;
};

/** An agent stopped because its turn ran past its limit (`AgentOptions.limitMs`). */
export class AgentTimedOut extends Error {
	constructor(readonly limitMs: number) {
		super(timedOut(limitMs));
	}
}

/**
 * The agent refused a request of the run's, or failed its turn, and said why: in its JSON-RPC
 * error's words, which stay on the machine, and with what its error's data tells of the failure
 * (`facts`): when its model's provider said to try again (from atomic-acp's `data.retryAfterMs`)
 * and the provider's HTTP status. Its data's provider and model are never taken: an agent can name
 * a provider anything, credentials included, so the run names them from Chopin's own launch.
 */
export class AgentFailed extends Error {
	constructor(message: string, readonly facts: FailureFacts = {}) {
		super(message);
	}

	get retryAt(): number | undefined {
		return this.facts.retryAt;
	}
}

/** An agent's own JSON-RPC error as an `AgentFailed`; any other error as it is. */
function agentFailure(error: unknown, now: number): unknown {
	if (!(error instanceof RequestError) || !error.message) return error;
	let data = (error.data ?? {}) as Record<string, unknown>;
	let retryAt = retryAtAfter(data.retryAfterMs, now);
	let status = data.status;
	return new AgentFailed(error.message, {
		...retryAt !== undefined ? { retryAt } : {},
		...typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
			? { status }
			: {},
	});
}

/** A coding agent as it names itself in its ACP initialize answer, with any hosted services it declared. */
export type AgentInfo = { name: string; version?: string; uses?: string[] };

export function agentUses(answer: unknown): string[] {
	let response = answer as {
		agentInfo?: { name?: unknown; title?: unknown };
		_meta?: unknown;
	} | undefined;
	let meta = response?._meta;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
	if (!(CHOPIN_USES_META in meta)) return [];
	let info = response?.agentInfo;
	let label = typeof info?.title === "string" && info.title
		? info.title
		: typeof info?.name === "string" && info.name
		? info.name
		: undefined;
	return parseHostedUses((meta as Record<string, unknown>)[CHOPIN_USES_META], label);
}

/** The agent's title (as people know it), else its name, its version, and any declared hosted services. */
export function agentInfo(answer: unknown): AgentInfo | undefined {
	let response = answer as {
		agentInfo?: { name?: unknown; title?: unknown; version?: unknown };
	};
	let info = response?.agentInfo;
	let name = typeof info?.title === "string" && info.title ? info.title : info?.name;
	if (typeof name !== "string" || !name) return undefined;
	let uses = agentUses(answer);
	return {
		name,
		...(typeof info?.version === "string" ? { version: info.version } : {}),
		...(uses.length ? { uses } : {}),
	};
}

/**
 * How an agent that failed to start ended, the first line of its stderr, and what its stderr said
 * of why, its launcher's own words first (see `launchLines`).
 */
export type AgentFailure = { how: string; stderr?: string; heard?: LaunchLines };

/**
 * A failed agent's stderr line as a message shows it: where its sandbox couldn't start it, MXC's
 * error in full (`mxcWords`, up to 2,000 characters), else the line, cut to 200.
 */
export function failureWords(line: string, masked: (text: string) => string) {
	let first = line.split("\n")[0]!;
	let error = mxcError(first);
	return error
		? shownText(mxcWords(error), { limit: 2000, masked })
		: shownText(first, { limit: 200, masked });
}

/**
 * Start `command` in its own process group and connect `app` to it over ACP. The connection
 * closes when the agent exits. `failure` says how one that failed to start ended, and `stop`
 * stops it and everything it started, resolving once they are gone.
 */
function startAgent(
	app: ClientApp,
	command: string[],
	cwd: string,
	env: NodeJS.ProcessEnv | undefined,
	stderr: ((chunk: string) => void) | undefined,
	where: Pick<
		AgentOptions,
		"sandbox" | "writable" | "own" | "agentHome" | "repository" | "what"
	>,
) {
	// Every coding agent, a run's or its start check's, is sized as a build.
	let child = spawnIn(where.sandbox, {
		kind: "build",
		...(where.what ? { what: where.what } : {}),
		command,
		cwd,
		env: env ?? process.env,
		stdin: "pipe",
		...(where.writable ? { writable: where.writable } : {}),
		...(where.own ? { own: where.own } : {}),
		...(where.agentHome ? { agentHome: where.agentHome } : {}),
		...(where.repository ? { repository: where.repository } : {}),
	});
	let kill = (signal: NodeJS.Signals = "SIGTERM") => {
		try {
			// A launch in a Windows session ends with its session.
			if (child.stopSession) {
				background(
					"stop an agent's session",
					child.stopSession(signal === "SIGKILL" ? 0 : AGENT_STOP.graceMs),
				);
			} else if (process.platform !== "win32" && child.pid !== undefined) {
				signalProcessGroup(child.pid, signal);
			} else child.kill(signal);
		} catch { /* Process may have already exited. */ }
	};
	let head = "";
	/** Its stderr's last words, where a Windows launch's launcher names its whole exit code. */
	let recent = "";
	let heard = launchLines();
	child.stderr.on("data", chunk => {
		if (head.length < 4096) head += String(chunk);
		recent = (recent + String(chunk)).slice(-4096);
		heard.hear(String(chunk));
		stderr?.(String(chunk));
	});
	/** Set once the machine's pool had no room for it in time, so it never started. */
	let noRoom: NoRoom | undefined;
	child.once("no-room", (error: NoRoom) => noRoom = error);
	/** Set once its machine ended it because the pool's memory ran out, before its exit is heard. */
	let outOfMemory: OutOfMemory | undefined;
	child.once("out-of-memory", (error: OutOfMemory) => outOfMemory = error);
	let ended: string | undefined;
	let exited = new Promise(resolve => {
		child.once("error", error => resolve(ended ??= error.message));
		child.once(
			"exit",
			(code, signal) => resolve(ended ??= signal ? `signal ${signal}` : `exit ${code}`),
		);
	});
	// "exit" can come before the last of its stderr is read; "close" follows once that stream ends.
	let closed = new Promise(resolve => {
		child.once("error", resolve);
		child.once("close", resolve);
	});
	let connection = app.connect(ndJsonStream(
		Writable.toWeb(child.stdin!),
		Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
	));
	child.once("error", error => connection.close(error));
	child.once("exit", () => connection.close(new Error("ACP agent exited.")));
	// Its sandbox may wait for room in the machine's pool first, which no start deadline counts.
	let booted = new Promise<void>(resolve => {
		child.once("workload", () => resolve());
		child.once("exit", () => resolve());
		child.once("error", () => resolve());
	});
	return {
		connection,
		/** Resolves once its sandbox has started the agent, or it ended first. */
		booted,
		/** Why it never started, where the machine's pool had no room for it in time. */
		noRoom: () => noRoom,
		/** Why it ended, where its machine ended it because the pool's memory ran out. */
		outOfMemory: () => outOfMemory,
		/** Resolves once its exit is heard, or a second has passed. */
		exit: () => atMost(exited, 1000),
		/** Translates a sandbox path into the concrete path the started agent process sees on disk. */
		relocate: (value: string) => child.relocate?.(value) ?? value,
		kill,
		async failure(error: unknown): Promise<AgentFailure> {
			// Its exit, and the rest of its stderr, may come just after the failure they caused. A
			// process it left holding stderr open is not waited on past a second.
			await atMost(exited.then(() => closed), 1000);
			// Bun keeps only an exit code's low byte: in a Windows session, the session helper's
			// launcher names the rest last, words only (see `wholeExit`), which aren't its why.
			let whole = ended === undefined ? undefined : wholeExit(
				ended,
				recent.split("\n").map(text => text.trim()).filter(Boolean),
				where.sandbox.report.engine === "windows" ? "win32" : "linux",
			);
			if (whole) heard.forget(whole.line);
			let line = head.split("\n").map(text => text.trim()).find(text =>
				text && text !== whole?.line
			);
			return {
				how: whole
					? checkedHow(whole.how) ?? whole.how
					: ended ?? (error instanceof Error ? error.message : String(error)),
				...(line ? { stderr: line } : {}),
				// Where the machine's pool had no room for it, what it "printed" is the connector's own
				// words about the machine, which name other launches: none of it is its own to tell.
				...(noRoom ? {} : { heard }),
			};
		},
		/**
		 * SIGTERM to its process group, then SIGKILL after a second unless the whole group has
		 * gone, even when the agent itself exited first; on Windows `taskkill /T /F`.
		 */
		async stop() {
			connection.close();
			// On Windows an exited agent's process id may already belong to another process, unless
			// it ran in a Windows session whose cleanup (`stopSession`) must still finish.
			if (
				process.platform === "win32"
				&& !child.stopSession
				&& (child.exitCode !== null || child.signalCode !== null)
			) {
				return;
			}
			await stopBackend(child, AGENT_STOP);
		},
	};
}

function initialize(connection: ReturnType<ClientApp["connect"]>) {
	return connection.agent.request("initialize", {
		protocolVersion: PROTOCOL_VERSION,
		clientInfo: { name: "chopin", version: VERSION },
		clientCapabilities: {},
	});
}

/**
 * Start the agent with `env` as its whole environment and ask it to initialize, then stop it.
 * Undefined once it answers within `timeoutMs`; otherwise how it failed. `onInfo` hears the name
 * and version it answered with. It starts in `sandbox` when given one. The two start checks that
 * come before any run, `--install-service`'s and a connect's before the machine is paired,
 * give none: they are not runs, and nothing from Chopin reaches the agent.
 */
export async function checkAgent(
	command: string[],
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs?: number;
		onInfo?: (info: AgentInfo) => void;
		onUses?: (uses: string[]) => void;
		/** Stops the agent at once, as a failure. */
		signal?: AbortSignal;
		sandbox: Sandbox;
	},
): Promise<AgentFailure | undefined> {
	let timeoutMs = options.timeoutMs ?? 10_000;
	let agent: ReturnType<typeof startAgent>;
	try {
		agent = startAgent(
			new ClientApp(),
			command,
			options.cwd,
			options.env,
			undefined,
			{ sandbox: options.sandbox, what: "the agent's start check" },
		);
	} catch (error) {
		return { how: error instanceof Error ? error.message : String(error) };
	}
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	background(
		"time an agent's start",
		agent.booted.then(() => {
			if (finished) return;
			deadline = later(
				"give up on an agent's start",
				timeoutMs,
				() =>
					agent.connection.close(
						new Error(`no answer to ACP initialize within ${timeoutMs / 1000}s`),
					),
			);
		}),
	);
	let abort = () => agent.connection.close(new Error("stopped"));
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.signal?.aborted) abort();
	try {
		let initialized = await initialize(agent.connection);
		let uses = agentUses(initialized);
		let info = agentInfo(initialized);
		if (info) options.onInfo?.(info);
		options.onUses?.(uses);
		return undefined;
	} catch (error) {
		return await agent.failure(error);
	} finally {
		finished = true;
		clearTimeout(deadline);
		options.signal?.removeEventListener("abort", abort);
		await agent.stop();
	}
}

/** A select of the session's configuration, found by its category: what it offers and holds now. */
function select(configOptions: SessionConfigOption[] | null | undefined, category: string) {
	let found = configOptions?.find(option => option.category === category);
	if (found?.type !== "select") return;
	let values = found.options.flatMap(entry =>
		"group" in entry ? entry.options.map(option => option.value) : [entry.value]
	);
	return { id: found.id, values, current: found.currentValue };
}

/**
 * An agent's own words for an error it answered: its JSON-RPC error's data where that is words (as
 * atomic-acp's `invalidParams` gives them) or their `details` (as a thrown error becomes), else its
 * message.
 */
function agentWords(error: unknown) {
	let data = (error as { data?: unknown } | null | undefined)?.data;
	let details = typeof data === "string"
		? data
		: (data as { details?: unknown } | null | undefined)?.details;
	let words = typeof details === "string" && details
		? details
		: error instanceof Error
		? error.message
		: String(error);
	return words.replace(/[.\s]+$/, "");
}

/**
 * Has the session run the model and thinking level its build's document chose where the agent
 * offers them, and says what it runs and why. A switch the agent refuses leaves its own; an agent
 * or connection that went meanwhile fails the run, as at any other request.
 */
async function useChoice(
	connection: ReturnType<ClientApp["connect"]>,
	sessionId: string,
	configOptions: SessionConfigOption[] | null | undefined,
	{ choice: sent, masked, chosen }: NonNullable<AgentOptions["model"]>,
): Promise<string> {
	let set = async (configId: string, value: string) =>
		(await connection.agent.request("session/set_config_option", { sessionId, configId, value }))
			.configOptions;
	/** The agent's refusal of a switch, on a connection still open. */
	let refusal = (error: unknown) => {
		if (!(error instanceof RequestError) || connection.signal.aborted) throw error;
		return agentWords(error);
	};
	let choice = sent ?? {};
	let models = select(configOptions, "model");
	let { model, why } = buildModel(choice, models?.values ?? [], models?.current);
	let refused: { model?: string; level?: string } = {};
	if (models && model !== undefined && model !== models.current) {
		try {
			configOptions = await set(models.id, model);
		} catch (error) {
			refused.model = refusal(error);
			model = models.current;
			why = "unavailable";
		}
	}
	let levels = select(configOptions, "thought_level");
	let level = buildLevel(choice, why, levels?.values ?? [], levels?.current);
	if (levels && level !== undefined && level !== levels.current) {
		try {
			await set(levels.id, level);
		} catch (error) {
			refused.level = refusal(error);
			level = levels.current;
		}
	}
	if (why === "chosen" && sent?.model !== undefined) chosen?.(sent.model);
	return modelWords(sent, { model, level, why }, refused, masked);
}

/** One protocol implementation; agent-specific launch arguments belong to local configuration. */
export async function runAgent(options: AgentOptions): Promise<string> {
	if (options.signal.aborted) throw new Error("Investigation cancelled.");
	if (!options.command[0]) throw new Error("An ACP command is required.");
	let app = new ClientApp()
		.onNotification("session/update", ({ params }) => options.onUpdate(params))
		.onRequest("session/request_permission", async ({ params: request }) => {
			let id = await options.permission(request);
			return {
				outcome: id && !options.signal.aborted && request.options.some(option =>
						option.optionId === id
					)
					? { outcome: "selected" as const, optionId: id }
					: { outcome: "cancelled" as const },
			};
		});
	let agent = startAgent(
		app,
		options.command,
		options.cwd,
		// A run's agent starts from nothing of the connector's environment: all of it comes in `env`.
		{ ...options.env },
		options.stderr,
		{
			sandbox: options.sandbox,
			...(options.writable ? { writable: options.writable } : {}),
			...(options.own ? { own: options.own } : {}),
			...(options.agentHome ? { agentHome: options.agentHome } : {}),
			...(options.repository ? { repository: options.repository } : {}),
			...(options.what ? { what: options.what } : {}),
		},
	);
	let { connection } = agent;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	background(
		"time an agent's start",
		agent.booted.then(() => {
			if (finished || sessionId) return;
			deadline = later(
				"give up on an agent's start",
				30_000,
				() => connection.close(new Error("ACP initialization timed out.")),
			);
		}),
	);
	let sessionId: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancel = () => {
		// Without a session there is no turn to wind down, so the agent's start is abandoned at once
		// rather than waited on; the finally below stops the agent.
		if (!sessionId) {
			connection.close(new Error("Investigation cancelled."));
			return;
		}
		background(
			"cancel an agent's turn",
			connection.agent.notify("session/cancel", { sessionId }).catch(() => {}),
		);
		timer = later("stop an agent that didn't wind down", 3000, () => {
			agent.kill("SIGKILL");
			connection.close();
		});
	};
	options.signal.addEventListener("abort", cancel, { once: true });
	/** What failed the run, said once the agent is stopped. */
	let failed: { error: unknown } | undefined;
	try {
		let initialized = await initialize(connection);
		if (initialized.protocolVersion !== PROTOCOL_VERSION) {
			throw new Error("Unsupported ACP version.");
		}
		let info = agentInfo(initialized);
		if (info) options.onInfo?.(info);
		let session = await connection.agent.request("session/new", {
			cwd: agent.relocate(options.cwd),
			mcpServers: typeof options.mcpServers === "function"
				? options.mcpServers(
					initialized.agentCapabilities?.mcpCapabilities?.http === true,
					agent.relocate,
				)
				: options.mcpServers,
		});
		sessionId = session.sessionId;
		options.onStart?.();
		let said = options.model
			&& await useChoice(connection, sessionId, session.configOptions, options.model);
		// A run stopped meanwhile says nothing of the session, and Chopin never hears it running.
		if (options.signal.aborted) throw new Error("Investigation cancelled.");
		if (said) options.model?.said(said);
		await options.onSession?.(sessionId);
		clearTimeout(deadline);
		let limit = options.limitMs;
		if (limit !== undefined) {
			deadline = later(
				"end an agent's turn at its limit",
				limit,
				() => connection.close(new AgentTimedOut(limit)),
			);
		}
		if (options.signal.aborted) {
			cancel();
			throw new Error("Investigation cancelled.");
		}
		let prompt = typeof options.prompt === "function"
			? options.prompt(agent.relocate)
			: options.prompt;
		let response = await connection.agent.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: prompt }],
		});
		return response.stopReason;
	} catch (error) {
		if (!sessionId && !options.signal.aborted && options.onStart) {
			options.onStart(await agent.failure(error));
		}
		failed = { error };
	} finally {
		finished = true;
		options.signal.removeEventListener("abort", cancel);
		if (timer) clearTimeout(timer);
		clearTimeout(deadline);
		await agent.stop();
	}
	// What its machine said of its end is heard as it exits, which can come after its output ended and
	// failed the run: so a pool with no room for it in time, or whose memory ran out under it, is said
	// so once it is stopped and its exit heard, not as an agent's failure.
	await agent.exit();
	throw agent.outOfMemory() ?? agent.noRoom() ?? agentFailure(failed!.error, Date.now());
}
