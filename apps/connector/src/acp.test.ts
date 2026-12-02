import { expect, jest, test } from "bun:test";
import { HOST_SANDBOX } from "./testing/host-sandbox";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { checkAgent, runAgent } from "./acp";
import { serveLocalBridge } from "./local-bridge";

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
		command: [process.execPath, new URL("./testing/fake-agent.ts", import.meta.url).pathname],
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
	let command = [process.execPath, new URL("./testing/fake-agent.ts", import.meta.url).pathname];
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
 * agent does unless `flags` say otherwise, with `choice` from its document: what the turn ran on,
 * and what the connector said of it.
 */
async function chosen(
	choice: { model?: string; thinkingLevel?: string } | undefined,
	flags = ["--models"],
) {
	let dir = await mkdtemp(join(tmpdir(), "chopin-acp-model-"));
	let said: string[] = [];
	try {
		await runAgent({
			sandbox: HOST_SANDBOX,
			command: [
				process.execPath,
				new URL("./testing/fake-agent.ts", import.meta.url).pathname,
				...flags,
			],
			cwd: process.cwd(),
			prompt: "Build",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			env: { CHOPIN_TEST_RAN: join(dir, "ran.json") },
			...(choice ? { model: choice } : {}),
			onModel: text => said.push(text),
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
	// Work that is not a build has no document choice to run, and says nothing.
	expect(await chosen(undefined)).toEqual({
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
	// An agent that refuses the switch runs its own, and the connector says why.
	let refused = await chosen({ model: "github-copilot/claude-opus-5.5", thinkingLevel: "high" }, [
		"--models",
		"--refuse-models",
	]);
	expect(refused).toEqual({
		ran: { model: "github-copilot/gpt-6.1-sol", level: "medium" },
		said: [
			"The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: github-copilot/claude-opus-5.5, chosen in its document's Chat, couldn't be set: That model isn't available.",
		],
	});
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

test("ACP cancellation finishes the active turn through the standard protocol", async () => {
	let abort = new AbortController();
	let stop = await runAgent({
		sandbox: HOST_SANDBOX,
		command: [
			process.execPath,
			new URL("./testing/fake-agent.ts", import.meta.url).pathname,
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

test.skipIf(process.platform === "win32")(
	"an agent that exits before its session reports how, and one that starts says so",
	async () => {
		let starts: unknown[] = [];
		let options = {
			cwd: process.cwd(),
			prompt: "Investigate",
			mcpServers: [],
			signal: new AbortController().signal,
			onUpdate: () => {},
			permission: async () => undefined,
			onStart: (failure?: unknown) => void starts.push(failure),
		};
		let failed = await runAgent({
			sandbox: HOST_SANDBOX,
			...options,
			command: ["/bin/sh", "-c", "echo 'agent: no credentials' >&2; exit 127"],
		}).catch(error => error);
		expect(failed).toBeInstanceOf(Error);
		expect(starts).toEqual([{ how: "exit 127", stderr: "agent: no credentials" }]);
		await runAgent({
			sandbox: HOST_SANDBOX,
			...options,
			command: [process.execPath, new URL("./testing/fake-agent.ts", import.meta.url).pathname],
		});
		expect(starts).toEqual([{ how: "exit 127", stderr: "agent: no credentials" }, undefined]);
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
			onStart: (failure?: unknown) => void starts.push(failure),
		}).catch(error => error);
		expect(failed).toBeInstanceOf(Error);
		expect(starts).toEqual([{ how: "exit 127", stderr: "agent: no credentials" }]);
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
			new URL("./testing/fake-agent.ts", import.meta.url).pathname,
			"--hold",
		],
		cwd: process.cwd(),
		prompt: "Prove it",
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
