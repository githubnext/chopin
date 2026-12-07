import { expect, jest, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { HOST_SANDBOX, hostSandbox } from "./testing/host-sandbox";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type AgentFailure, checkAgent, runAgent } from "./acp";
import { serveLocalBridge } from "./local-bridge";
import type { Sandbox, Spawned } from "./sandbox";

test.skipIf(!process.env.CHOPIN_TEST_ACP_COMMAND)(
	"a real ACP agent calls the supplied authenticated implementation tool",
	async () => {
		let cwd = await mkdtemp(join(tmpdir(), "chopin-acp-contract-"));
		let calls: string[] = [];
		let bridge = serveLocalBridge(async () => {
			let server = new Server({ name: "build-contract", version: "1" }, {
				capabilities: { tools: {} },
			});
			server.setRequestHandler(ListToolsRequestSchema, () => ({
				tools: [{
					name: "read_implementation",
					description: "Read the authorized implementation plan.",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
				}],
			}));
			server.setRequestHandler(CallToolRequestSchema, request => {
				calls.push(request.params.name);
				return { content: [{ type: "text", text: "ACP build bridge passed. Stop now." }] };
			});
			return server;
		});
		try {
			let stop = await runAgent({
				sandbox: HOST_SANDBOX,
				command: JSON.parse(process.env.CHOPIN_TEST_ACP_COMMAND!),
				cwd,
				prompt: "Call read_implementation from the supplied MCP server once, then stop. "
					+ "Do not use other tools or edit files.",
				mcpServers(http) {
					return [{
						name: `chopin-contract-${crypto.randomUUID()}`,
						...(http
							? {
								type: "http" as const,
								url: bridge.url,
								headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }],
							}
							: {
								command: process.execPath,
								args: [fileURLToPath(new URL("./testing/mcp-proxy.ts", import.meta.url))],
								env: [
									{ name: "CHOPIN_SMOKE_URL", value: bridge.url },
									{ name: "CHOPIN_SMOKE_TOKEN", value: bridge.token },
								],
							}),
					}];
				},
				signal: AbortSignal.timeout(60_000),
				onUpdate: () => {},
				permission: async request =>
					request.options.find(option => option.kind === "allow_once")?.optionId,
			});
			expect(stop).toBe("end_turn");
			expect(calls).toEqual(["read_implementation"]);
		} finally {
			await bridge.close();
			await rm(cwd, { recursive: true, force: true });
		}
	},
	70_000,
);

test("a generic ACP process receives a cwd and produces protocol updates", async () => {
	let updates: unknown[] = [];
	let stop = await runAgent({
		sandbox: HOST_SANDBOX,
		command: [process.execPath, fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url))],
		cwd: process.cwd(),
		prompt: "Investigate",
		mcpServers: [],
		signal: new AbortController().signal,
		onUpdate: value => updates.push(value),
		permission: async () => undefined,
	});
	expect(stop).toBe("end_turn");
	expect(updates).toHaveLength(1);
});

test("the agent's name and version come from its ACP initialize answer, at a check or a run", async () => {
	let command = [
		process.execPath,
		fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
	];
	let checked: unknown[] = [];
	expect(
		await checkAgent(command, {
			sandbox: HOST_SANDBOX,
			cwd: process.cwd(),
			env: process.env,
			onInfo: info => checked.push(info),
		}),
	).toBeUndefined();
	let ran: unknown[] = [];
	await runAgent({
		sandbox: HOST_SANDBOX,
		command,
		cwd: process.cwd(),
		prompt: "Investigate",
		mcpServers: [],
		signal: new AbortController().signal,
		onUpdate: () => {},
		permission: async () => undefined,
		onInfo: info => ran.push(info),
	});
	// The title, as people know it, rather than the package name.
	expect(checked).toEqual([{ name: "Fake Agent", version: "1.2.3" }]);
	expect(ran).toEqual(checked);
});

/**
 * Runs a build's turn on the fake agent, which offers models and thinking levels as Atomic's ACP
 * agent does unless `flags` say otherwise, with `choice` from its document (undefined where Chopin
 * sent none; `build` false for work that isn't a build): what the turn ran on, and what the
 * connector said of it.
 */
async function chosen(
	choice: { model?: string; thinkingLevel?: string } | undefined,
	flags = ["--models"],
	build = true,
) {
	let dir = await mkdtemp(join(tmpdir(), "chopin-acp-model-"));
	let said: string[] = [];
	try {
		await runAgent({
			sandbox: HOST_SANDBOX,
			command: [
				process.execPath,
				fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
				...flags,
			],
			cwd: process.cwd(),
			prompt: "Build",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			env: { CHOPIN_TEST_RAN: join(dir, "ran.json") },
			...(build ? { model: { choice, said: (text: string) => void said.push(text) } } : {}),
		});
		return { ran: JSON.parse(await readFile(join(dir, "ran.json"), "utf8")), said };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("a build's agent runs the model and thinking level chosen in its document's Chat", async () => {
	expect(await chosen({ model: "github-copilot/claude-opus-5.5", thinkingLevel: "xhigh" }))
		.toEqual({
			ran: { model: "github-copilot/claude-opus-5.5", level: "xhigh" },
			said: [
				"The build runs github-copilot/claude-opus-5.5 at thinking level xhigh, as chosen in its document's Chat.",
			],
		});
	// A model chosen with no level runs at its own.
	expect(await chosen({ model: "github-copilot/claude-opus-5.5" })).toEqual({
		ran: { model: "github-copilot/claude-opus-5.5", level: "medium" },
		said: [
			"The build runs github-copilot/claude-opus-5.5 at thinking level medium, as chosen in its document's Chat.",
		],
	});
});

test("a build whose document has no model choice runs its agent's default and says so", async () => {
	expect(await chosen({})).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: its document has no model choice.",
		],
	});
	// A Chopin that sends no choice at all, from before builds ran one, is not said to have none.
	expect(await chosen(undefined)).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: Chopin didn't send a model choice.",
		],
	});
	// Work that is not a build has no document choice to run, and says nothing.
	expect(await chosen(undefined, ["--models"], false)).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [],
	});
});

test("a chosen model the run's AI accounts don't offer runs the agent's default, at the default's own level", async () => {
	expect(await chosen({ model: "anthropic/claude-opus-5-5", thinkingLevel: "high" })).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: anthropic/claude-opus-5-5, chosen in its document's Chat, isn't one of the models its agent offers on this run's AI accounts.",
		],
	});
	// An agent that refuses the switch runs its own, and the connector says why in its words.
	let refused = (flag: string) =>
		chosen({ model: "github-copilot/claude-opus-5.5", thinkingLevel: "high" }, ["--models", flag]);
	let opening =
		"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: github-copilot/claude-opus-5.5, chosen in its document's Chat, couldn't be set:";
	expect(await refused("--refuse-models")).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [`${opening} That model isn't available.`],
	});
	// atomic-acp's own refusal of a model it doesn't know puts its words in the error's data.
	expect((await refused("--refuse-models=words")).said).toEqual([
		`${opening} Unknown modelId: github-copilot/claude-opus-5.5.`,
	]);
	expect((await refused("--refuse-models=bare")).said).toEqual([`${opening} Busy.`]);
	// An agent that offers no choice of model runs its own.
	expect(await chosen({ model: "github-copilot/claude-opus-5.5" }, [])).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs its agent's default model: github-copilot/claude-opus-5.5, chosen in its document's Chat, isn't one of the models its agent offers on this run's AI accounts.",
		],
	});
});

test("a thinking level chosen in the document's Chat carries over to the build where the model that runs offers it", async () => {
	// Chosen alone: the agent's default model at that level.
	expect(await chosen({ thinkingLevel: "high" })).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "high" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level high, its agent's default model at the level chosen in its document's Chat.",
		],
	});
	// A level the model that runs doesn't offer leaves it at its own.
	expect(await chosen({ model: "github-copilot/gpt-6.1-sol", thinkingLevel: "xhigh" })).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, as chosen in its document's Chat, at its own level: it offers no thinking level xhigh.",
		],
	});
	expect(await chosen({ thinkingLevel: "xhigh" })).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: it offers no thinking level xhigh, the level chosen in its document's Chat.",
		],
	});
});

/**
 * A build's start on the fake agent with `flags`, choosing a model it offers, stopped by `abort`
 * when given: how it ended, what was said of its model, and whether Chopin would have heard its
 * session start.
 */
async function switching(flags: string[], abort?: (switching: string) => Promise<void>) {
	let dir = await mkdtemp(join(tmpdir(), "chopin-acp-switch-"));
	let stop = new AbortController();
	let said: string[] = [];
	let sessions: string[] = [];
	try {
		let started = runAgent({
			sandbox: HOST_SANDBOX,
			command: [
				process.execPath,
				fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
				"--models",
				...flags,
			],
			cwd: process.cwd(),
			prompt: "Build",
			mcpServers: [],
			signal: stop.signal,
			onUpdate: () => {},
			permission: async () => undefined,
			env: { CHOPIN_TEST_SWITCHING: join(dir, "switching") },
			model: {
				choice: { model: "github-copilot/claude-opus-5.5" },
				said: text => void said.push(text),
			},
			onSession: async id => void sessions.push(id),
		}).then(stop => ({ stop }), (error: Error) => ({ error: error.message }));
		await abort?.(join(dir, "switching")).then(() => stop.abort());
		return { ended: await started, said, sessions };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("an agent that exits while it switches models fails the build's start, with no model said and no session reported", async () => {
	expect(await switching(["--crash-models"])).toEqual({
		// Its output may end before its exit is seen.
		ended: { error: expect.stringMatching(/^ACP (agent exited\.|connection closed)$/) },
		said: [],
		sessions: [],
	});
});

test("a build stopped while its agent switches models says nothing of its model and never reports its session", async () => {
	let ended = await switching(["--slow-models"], async file => {
		while (!(await readFile(file).then(() => true, () => false))) await Bun.sleep(20);
	});
	expect(ended).toEqual({ ended: { error: "Investigation cancelled." }, said: [], sessions: [] });
});

test("ACP cancellation finishes the active turn through the standard protocol", async () => {
	let abort = new AbortController();
	let stop = await runAgent({
		sandbox: HOST_SANDBOX,
		command: [
			process.execPath,
			fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
			"--hold",
		],
		cwd: process.cwd(),
		prompt: "Wait",
		mcpServers: [],
		signal: abort.signal,
		onUpdate: () => abort.abort(),
		permission: async () => undefined,
	});
	expect(stop).toBe("cancelled");
});

/** An agent's failure to start as a run hears it: how it ended, and what it printed of why. */
function seen(failure?: AgentFailure) {
	return failure && { how: failure.how, stderr: failure.stderr, lines: failure.heard?.lines() };
}

const NO_CREDENTIALS = {
	how: "exit 127",
	stderr: "agent: no credentials",
	lines: [{ source: "backend", text: "agent: no credentials" }],
};

test.skipIf(process.platform === "win32")(
	"an agent that exits before its session reports how and what it printed, and one that starts says so",
	async () => {
		let starts: unknown[] = [];
		let options = {
			cwd: process.cwd(),
			prompt: "Investigate",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			onStart: (failure?: AgentFailure) => void starts.push(seen(failure)),
		};
		let failed = await runAgent({
			sandbox: HOST_SANDBOX,
			...options,
			command: ["/bin/sh", "-c", "echo 'agent: no credentials' >&2; exit 127"],
		}).catch(error => error);
		expect(failed).toBeInstanceOf(Error);
		expect(starts).toEqual([NO_CREDENTIALS]);
		await runAgent({
			sandbox: HOST_SANDBOX,
			...options,
			command: [
				process.execPath,
				fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
			],
		});
		expect(starts).toEqual([NO_CREDENTIALS, undefined]);
	},
);

test.skipIf(process.platform === "win32")(
	"an agent that exits before its stderr reaches us still reports what it printed",
	async () => {
		let starts: unknown[] = [];
		// The agent exits at once; a process it left behind prints after the exit.
		let failed = await runAgent({
			sandbox: HOST_SANDBOX,
			command: ["/bin/sh", "-c", "(sleep 0.3; echo 'agent: no credentials' >&2) & exit 127"],
			cwd: process.cwd(),
			prompt: "Investigate",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			onStart: (failure?: AgentFailure) => void starts.push(seen(failure)),
		}).catch(error => error);
		expect(failed).toBeInstanceOf(Error);
		expect(starts).toEqual([NO_CREDENTIALS]);
	},
);

test.skipIf(process.platform === "win32")(
	"an agent in a Windows session that ends before its session reports its whole exit code, which the session helper's launcher names last",
	async () => {
		let options = {
			cwd: process.cwd(),
			prompt: "Investigate",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			// Bun keeps only the low byte, 5; the helper names 0xC0000005 last on stderr, on a line of its
			// own after the agent's unfinished last line, as it writes it.
			command: [
				"/bin/sh",
				"-c",
				"printf 'agent: it crashed' >&2; printf '\\nchopin-session-helper: exit 3221225477\\n' >&2; exit 5",
			],
		};
		let windows: unknown[] = [];
		await runAgent({
			sandbox: hostSandbox({ report: { engine: "windows" } }),
			...options,
			onStart: (failure?: AgentFailure) => void windows.push(seen(failure)),
		}).catch(() => {});
		expect(windows).toEqual([{
			how: "exit 3221225477 (0xC0000005)",
			stderr: "agent: it crashed",
			lines: [{ source: "backend", text: "agent: it crashed" }],
		}]);
		// Outside a Windows session no launcher names a code: the line is the program's own.
		let elsewhere: unknown[] = [];
		await runAgent({
			sandbox: HOST_SANDBOX,
			...options,
			onStart: (failure?: AgentFailure) => void elsewhere.push(seen(failure)),
		}).catch(() => {});
		expect(elsewhere).toEqual([{
			how: "exit 5",
			stderr: "agent: it crashed",
			lines: [
				{ source: "backend", text: "agent: it crashed" },
				{ source: "backend", text: "chopin-session-helper: exit 3221225477" },
			],
		}]);
	},
);

/**
 * Runs the holding fake agent's turn with timers faked from the moment its session starts, moves
 * the clock five hours on, and says whether the turn was stopped for running too long by then.
 */
async function heldFiveHours(limitMs?: number) {
	let abort = new AbortController();
	let started = Promise.withResolvers<void>();
	let turn = runAgent({
		sandbox: HOST_SANDBOX,
		command: [
			process.execPath,
			fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
			"--hold",
		],
		cwd: process.cwd(),
		prompt: "Build it",
		mcpServers: [],
		signal: abort.signal,
		onUpdate: () => {},
		permission: async () => undefined,
		onSession: async () => {
			jest.useFakeTimers();
			started.resolve();
		},
		...(limitMs === undefined ? {} : { limitMs }),
	}).then(stop => ({ stop }), (error: Error) => ({ error: error.message }));
	await started.promise;
	// The turn's own clock starts right after its session does.
	for (let i = 0; i < 10; i++) await Promise.resolve();
	try {
		jest.advanceTimersByTime(5 * 60 * 60 * 1000);
	} finally {
		jest.useRealTimers();
	}
	let early = await Promise.race([turn, Bun.sleep(200).then(() => "still working" as const)]);
	abort.abort();
	await turn;
	return early;
}

test.skipIf(process.platform === "win32")(
	"an agent given no limit keeps its turn however long it works, and one given a limit is stopped at it",
	async () => {
		expect(await heldFiveHours()).toBe("still working");
		expect(await heldFiveHours(4 * 60 * 60 * 1000)).toEqual({
			error: "Its agent ran for 4 hours, so chopin stopped it.",
		});
	},
);

/** Runs an in-memory ACP turn with a custom fake child PID, cancels it past the SIGKILL grace timer, and observes process.kill calls. */
async function cancelInMemoryAgent(pid: number | undefined) {
	let killCalls: Array<[number, string | number | undefined]> = [];
	let processKill = spyOn(process, "kill").mockImplementation((target, signal) => {
		killCalls.push([target, signal]);
		if (signal === "SIGTERM" || signal === 0) {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		}
		return true;
	});
	let childKill = mock((_signal?: NodeJS.Signals) => true);
	let abort = new AbortController();
	let promptStarted = Promise.withResolvers<void>();
	let finishPrompt = Promise.withResolvers<void>();
	let child:
		| (EventEmitter & {
			stdin: PassThrough;
			stdout: PassThrough;
			stderr: PassThrough;
			pid: number | undefined;
			exitCode: number | null;
			signalCode: NodeJS.Signals | null;
			kill: typeof childKill;
		})
		| undefined;
	let sandbox: Sandbox = {
		report: { engine: "mxc" },
		work: process.cwd(),
		bridge: { command: process.execPath, args: [] },
		spawn() {
			let stdin = new PassThrough();
			let stdout = new PassThrough();
			let stderr = new PassThrough();
			let app = new AgentApp()
				.onRequest("initialize", () => ({
					protocolVersion: PROTOCOL_VERSION,
					agentInfo: { name: "in-memory", version: "1.0.0" },
					agentCapabilities: {},
				}))
				.onRequest("session/new", () => ({ sessionId: "in-memory-session" }))
				.onRequest("session/prompt", async () => {
					promptStarted.resolve();
					await finishPrompt.promise;
					return { stopReason: "cancelled" as const };
				})
				.onNotification("session/cancel", () => {});
			app.connect(ndJsonStream(
				Writable.toWeb(stdout),
				Readable.toWeb(stdin) as unknown as ReadableStream<Uint8Array>,
			));
			child = Object.assign(new EventEmitter(), {
				stdin,
				stdout,
				stderr,
				pid,
				exitCode: null as number | null,
				signalCode: null as NodeJS.Signals | null,
				kill: childKill,
			});
			queueMicrotask(() => child!.emit("workload"));
			return child as unknown as Spawned;
		},
		close: async () => {},
	};

	let endFakeChild = () => {
		if (!child || child.exitCode !== null) return;
		child.exitCode = 0;
		child.emit("exit", 0, null);
		child.stdin.end();
		child.stdout.end();
		child.stderr.end();
		child.emit("close", 0, null);
	};

	let settled: Promise<unknown> = Promise.resolve();
	try {
		let turn = runAgent({
			sandbox,
			command: ["fake-acp"],
			cwd: process.cwd(),
			prompt: "Hold",
			mcpServers: [],
			signal: abort.signal,
			onUpdate: () => {},
			permission: async () => undefined,
		});
		settled = turn.catch(() => {});
		let early = turn.then(
			stop => {
				throw new Error(`ACP turn ended before session/prompt (${stop})`);
			},
			error => {
				throw new Error(`ACP turn failed before session/prompt: ${error}`);
			},
		);
		early.catch(() => {});
		await Promise.race([
			promptStarted.promise,
			early,
			Bun.sleep(5_000).then(() => {
				throw new Error("timed out waiting for in-memory ACP session/prompt");
			}),
		]);
		jest.useFakeTimers();
		try {
			abort.abort();
			jest.advanceTimersByTime(3_000);
		} finally {
			jest.useRealTimers();
		}
		finishPrompt.resolve();
		endFakeChild();
		await settled;
		return { killCalls, childKillCalls: childKill.mock.calls };
	} finally {
		jest.useRealTimers();
		finishPrompt.resolve();
		abort.abort();
		endFakeChild();
		await settled;
		processKill.mockRestore();
	}
}

test.skipIf(process.platform === "win32")(
	"cancelling an ACP agent never signals invalid process groups, and still signals valid groups",
	async () => {
		let safePid = process.pid === 9_999_999 ? 9_999_997 : 9_999_999;
		for (let badPid of [-42, -9_999_999, 2.5, Number.NaN, 0x8000_0000]) {
			let result = await cancelInMemoryAgent(badPid);
			expect(result.killCalls, `pid=${badPid}`).toEqual([]);
			expect(result.childKillCalls, `pid=${badPid}`).toEqual([]);
		}

		let noPid = await cancelInMemoryAgent(undefined);
		expect(noPid.killCalls).toEqual([]);
		expect(noPid.childKillCalls).toEqual([["SIGKILL"], ["SIGTERM"]]);

		let valid = await cancelInMemoryAgent(safePid);
		expect(valid.killCalls).toEqual([
			[-safePid, "SIGKILL"],
			[-safePid, "SIGTERM"],
		]);
		expect(valid.childKillCalls).toEqual([]);
	},
);

test("checkAgent awaits stopSession even when a session agent exits before stop runs", async () => {
	let releaseStopSession = Promise.withResolvers<void>();
	let stopSessionCalled = Promise.withResolvers<void>();
	let stopSessionDone = false;
	let sessionSandbox: Sandbox = {
		report: { engine: "windows" },
		work: process.cwd(),
		bridge: { command: process.execPath, args: [] },
		spawn() {
			let stdin = new PassThrough();
			let stdout = new PassThrough();
			let stderr = new PassThrough();
			let child = Object.assign(new EventEmitter(), {
				stdin,
				stdout,
				stderr,
				pid: 9_999_991,
				exitCode: null as number | null,
				signalCode: null as NodeJS.Signals | null,
				kill: () => true,
				stopSession: async () => {
					stopSessionCalled.resolve();
					await releaseStopSession.promise;
					stopSessionDone = true;
				},
			});
			setTimeout(() => {
				child.emit("workload");
				child.exitCode = 1;
				child.emit("exit", 1, null);
				stdout.end();
				stderr.end();
				child.emit("close", 1, null);
			}, 10);
			return child as unknown as Spawned;
		},
		close: async () => {},
	};
	let finished = false;
	let checking = checkAgent(["atomic-acp"], {
		sandbox: sessionSandbox,
		cwd: process.cwd(),
		env: {},
	}).then(result => {
		finished = true;
		return result;
	});
	await Promise.race([
		stopSessionCalled.promise,
		Bun.sleep(1_000).then(() => {
			throw new Error("stopSession was not called after agent exit");
		}),
	]);
	await Bun.sleep(40);
	expect(finished).toBe(false);
	expect(stopSessionDone).toBe(false);
	releaseStopSession.resolve();
	let failure = await checking;
	expect(failure?.how).toBe("exit 1");
	expect(finished).toBe(true);
	expect(stopSessionDone).toBe(true);
});

test("runAgent relocates session/new cwd, MCP bridge root, and prompt paths via the started launch", async () => {
	let seenCwd: string | undefined;
	let seenBridgeRoot: string | undefined;
	let seenPrompt: string | undefined;
	let realWork = "C:\\ProgramData\\chopin\\launches\\01\\work";
	let relocatePath = (value: string) =>
		value.replace(/^C:[\\/]chopin-work/i, realWork).replaceAll("/", "\\");

	let sandbox: Sandbox = {
		report: { engine: "windows" },
		work: "C:\\chopin-work",
		bridge: { command: "node.exe", args: ["bridge.mjs"] },
		spawn() {
			let stdin = new PassThrough();
			let stdout = new PassThrough();
			let stderr = new PassThrough();
			let child: EventEmitter & {
				stdin: PassThrough;
				stdout: PassThrough;
				stderr: PassThrough;
				pid: number;
				exitCode: number | null;
				signalCode: NodeJS.Signals | null;
				kill: () => boolean;
				stopSession: () => Promise<void>;
				relocate: (path: string) => string;
			};
			let app = new AgentApp()
				.onRequest("initialize", () => ({
					protocolVersion: PROTOCOL_VERSION,
					agentInfo: { name: "in-memory-win", version: "1.0.0" },
					agentCapabilities: {},
				}))
				.onRequest("session/new", ({ params }) => {
					seenCwd = params.cwd;
					let bridge = params.mcpServers[0];
					if (bridge && "env" in bridge) {
						seenBridgeRoot = bridge.env?.find(entry => entry.name === "CHOPIN_BRIDGE_ROOT")?.value;
					}
					return { sessionId: "win-relocate-session" };
				})
				.onRequest("session/prompt", ({ params }) => {
					seenPrompt = params.prompt.map(block => "text" in block ? block.text : "").join("\n");
					return { stopReason: "end_turn" as const };
				});
			app.connect(ndJsonStream(
				Writable.toWeb(stdout),
				Readable.toWeb(stdin) as unknown as ReadableStream<Uint8Array>,
			));
			child = Object.assign(new EventEmitter(), {
				stdin,
				stdout,
				stderr,
				pid: 9_999_993,
				exitCode: null as number | null,
				signalCode: null as NodeJS.Signals | null,
				kill: () => true,
				stopSession: async () => {
					if (child.exitCode !== null) return;
					child.exitCode = 0;
					child.emit("exit", 0, null);
					stdout.end();
					stderr.end();
					child.emit("close", 0, null);
				},
				relocate: relocatePath,
			});
			queueMicrotask(() => child.emit("workload"));
			return child as unknown as Spawned;
		},
		close: async () => {},
	};

	let stop = await runAgent({
		sandbox,
		command: ["atomic-acp"],
		cwd: "C:\\chopin-work/Hello-World",
		prompt: relocate =>
			`Repo=${relocate("C:\\chopin-work/Hello-World")} Extras=${relocate("C:\\chopin-work")}`,
		mcpServers: (_http, relocate) => [{
			name: "chopin-investigation",
			command: "node.exe",
			args: ["bridge.mjs"],
			env: [{ name: "CHOPIN_BRIDGE_ROOT", value: relocate("C:\\chopin-work/Hello-World") }],
		}],
		signal: new AbortController().signal,
		onUpdate: () => {},
		permission: async () => undefined,
	});
	expect(stop).toBe("end_turn");
	expect(seenCwd).toBe(`${realWork}\\Hello-World`);
	expect(seenBridgeRoot).toBe(`${realWork}\\Hello-World`);
	expect(seenPrompt).toBe(`Repo=${realWork}\\Hello-World Extras=${realWork}`);
});
