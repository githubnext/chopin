import { expect, spyOn, test } from "bun:test";
import { HOST_SANDBOX, hostSandbox } from "./testing/host-sandbox";
import * as Permission from "./permission";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serveWork } from "./connection";
import { createOutput } from "./output";
import { processesIn } from "./processes";
import { checkouts } from "./checkouts";
import { runWork } from "./run";
import { AgentStore } from "./machine-store";
import { startAiRelay } from "./ai-relay";
import { connectors, git, lockWorkspace, startFailures } from "./workspace";
import { ConnectorError, remote } from "./mcp";
import { machineAiLaunch, register } from "./machine";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { clockTime } from "@chopin/protocol/provider-wait";
import { isFixedReason } from "@chopin/protocol/agent-failure";
import { BOT, STARTER, testGitHubToken } from "./testing/github-grant";
import { ended } from "./testing/ended";
import { githubRefusal, STOPPED } from "./told-chopin";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/** Run one implementation claim against a fixture repository and record connector calls. */
async function run(
	build: {
		kind?: "rebuild";
		live?: boolean;
		/** As Chopin claims a build whose document has no choice unless given; undefined sends none. */
		modelChoice?: { model?: string; thinkingLevel?: string } | undefined;
		/** As a Chopin that takes a failed build's `retryAt` claims one. */
		takesRetryAt?: true;
	},
	flags: string[],
	respond: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => unknown =
		() => ({}),
	signal = new AbortController().signal,
	options: Partial<Parameters<typeof runWork>[3]> = {},
	/** Looks at the checkout and the base dir once the run has ended, before they are removed. */
	inspect?: (paths: { root: string; state: string; id: string }) => Promise<void>,
) {
	let root = await mkdtemp(join(tmpdir(), "chopin-rebuild-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-rebuild-state-"));
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		/** Calls as sent, and with report identity metadata omitted for lifecycle assertions. */
		let sent: Array<[string, Record<string, unknown>]> = [];
		let calls: Array<[string, Record<string, unknown>]> = [];
		let api = {
			call: async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
				sent.push([name, args]);
				let { idempotencyKey: _key, documentId: _document, ...rest } = args;
				calls.push([name, rest]);
				return respond(name, args, signal);
			},
		} as unknown as Awaited<ReturnType<typeof remote>>;
		let id = crypto.randomUUID();
		let documentId = crypto.randomUUID();
		await runWork(api, "implementation", {
			documentId,
			build: {
				id,
				...(build.kind ? { kind: build.kind } : {}),
				repositoryId: "R_repo",
				checkout: { repository: "org/repo", commit: git(root, "rev-parse", "HEAD") },
			},
			live: build.live,
			title: "Margin landing page",
			runToken: "token",
			...("modelChoice" in build
				? build.modelChoice ? { modelChoice: build.modelChoice } : {}
				: { modelChoice: {} }),
			...(build.takesRetryAt ? { takesRetryAt: true } : {}),
		}, {
			sandbox: HOST_SANDBOX,
			checkouts: checkouts({ directory: state, registered: { "org/repo": root } }),
			directory: state,
			command: [
				process.execPath,
				new URL("./testing/fake-implementer.ts", import.meta.url).pathname,
				...flags,
			],
			url: "http://127.0.0.1:1",
			signal,
			heartbeatMs: 20,
			github: request => testGitHubToken(request.folder),
			...options,
		});
		await inspect?.({ root, state, id });
		return { id, documentId, calls, sent, branches: git(root, "branch", "--list", "chopin/*") };
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
}

test("a rebuild runs on a detached worktree with the rebuild prompt", async () => {
	let { id, calls, branches } = await run({ kind: "rebuild" }, ["--rebuild"]);
	expect(calls.filter(([name]) => name !== "renew_implementation_build")).toEqual([
		["report_implementation_build", {
			id,
			state: "running",
			session: "implementation-acp-session",
		}],
		["report_implementation_build", { id, state: "stopped" }],
	]);
	expect(branches).toBe("");
});

test("a rebuild whose report landed stops renewing and exits cleanly", async () => {
	let { id, calls } = await run(
		{ kind: "rebuild" },
		["--rebuild", "--slow"],
		name => name === "renew_implementation_build" ? { accepted: true, state: "stopped" } : {},
	);
	expect(calls.filter(([name]) => name === "renew_implementation_build")).toHaveLength(1);
	expect(calls.at(-1)).toEqual(["report_implementation_build", { id, state: "stopped" }]);
});

test("the controller keeps the claimed document on every rebuild renewal and status report", async () => {
	let { documentId, sent } = await run({ kind: "rebuild" }, ["--rebuild", "--slow"]);
	expect(sent.some(([name]) => name === "renew_implementation_build")).toBe(true);
	for (let [, args] of sent) expect(args.documentId).toBe(documentId);
});

test("a build's agent has no time limit: it works on until it ends its turn or someone stops it", async () => {
	let abort = new AbortController();
	setTimeout(() => abort.abort(), 900);
	// An investigation given this limit would have been stopped long before the build was.
	let { id, calls } = await run({}, ["--hang"], () => ({}), abort.signal, {
		investigationLimitMs: 100,
	});
	let reports = calls.filter(([name]) => name === "report_implementation_build");
	// Stopped by the person at the terminal, never for running too long.
	expect(reports.at(-1)).toEqual([
		"report_implementation_build",
		{ id, state: "failed", error: STOPPED },
	]);
	expect(JSON.stringify(calls)).not.toContain("so chopin stopped it");
});

test("a living document's first build gets a prompt without verification or revision", async () => {
	let { id, calls } = await run({ live: true }, ["--live"]);
	expect(calls.filter(([name]) => name !== "renew_implementation_build").at(-1)).toEqual([
		"report_implementation_build",
		{ id, state: "stopped" },
	]);
});

test.skipIf(process.platform === "win32")(
	"the agent runs with the --env connect saved",
	async () => {
		let file = join(await mkdtemp(join(tmpdir(), "chopin-env-")), "seen");
		let implementer = new URL("./testing/fake-implementer.ts", import.meta.url).pathname;
		let { calls } = await run({ live: true }, [], undefined, undefined, {
			command: [
				"/bin/sh",
				"-c",
				'printf %s "$SOME_FLAG" > "$0"; exec "$1" "$2" --live',
				file,
				process.execPath,
				implementer,
			],
			env: { SOME_FLAG: "from connect" },
		});
		expect(calls.findLast(([name]) => name !== "renew_implementation_build")?.[1])
			.toMatchObject({ state: "stopped" });
		expect(await readFile(file, "utf8")).toBe("from connect");
	},
);

test("a build's agent is handed Chopin's MCP bridge with Chopin's origin as its microVM reaches it", async () => {
	let file = join(await mkdtemp(join(tmpdir(), "chopin-servers-")), "servers");
	let sandbox = hostSandbox({
		reached: value => value.replace("http://127.0.0.1:1", "http://host.chopin.internal:1"),
	});
	await run({ live: true }, ["--live"], undefined, undefined, {
		sandbox,
		env: { CHOPIN_TEST_SERVERS: file },
	});
	let servers = JSON.parse(await readFile(file, "utf8")) as Array<
		{ name: string; env: Array<{ name: string; value: string }> }
	>;
	let bridge = servers.find(server => server.name === "chopin-implementation");
	expect(bridge?.env.find(variable => variable.name === "CHOPIN_BRIDGE_ORIGIN")?.value).toBe(
		"http://host.chopin.internal:1",
	);
});

test.each([true, false])(
	"an investigation (spike=%s) uploads an image from its own repository through its run's bridge, and none from outside it",
	async spike => {
		let root = await mkdtemp(join(tmpdir(), "chopin-spike-"));
		let state = await mkdtemp(join(tmpdir(), "chopin-spike-state-"));
		let received: Array<[string, Record<string, unknown>]> = [];
		let terminal = captured();
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.headers.get("authorization") !== "Bearer run-token") {
					return new Response(null, { status: 401 });
				}
				let server = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				server.setRequestHandler(ListToolsRequestSchema, () => ({
					tools: [
						"upload_investigation_image",
						spike ? "submit_spike_result" : "submit_investigation_result",
					].map(name => ({
						name,
						inputSchema: { type: "object" as const },
					})),
				}));
				server.setRequestHandler(CallToolRequestSchema, request => {
					received.push([request.params.name, request.params.arguments ?? {}]);
					return { content: [{ type: "text", text: "{}" }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			},
		});
		try {
			git(root, "init");
			git(root, "config", "user.name", "Fixture");
			git(root, "config", "user.email", "fixture@example.test");
			git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
			await writeFile(join(root, "source.txt"), "committed");
			git(root, "add", ".");
			git(root, "commit", "-m", "fixture");
			let calls: string[] = [];
			let api = {
				call: async (name: string) => {
					calls.push(name);
					return {};
				},
			} as unknown as Awaited<ReturnType<typeof remote>>;
			let id = crypto.randomUUID();
			await runWork(api, "experiment", {
				spike,
				passage: "We are not sure a CSS-only fade-in on the heading works without JavaScript.",
				generation: 1,
				runToken: "run-token",
				input: {
					id,
					documentId: crypto.randomUUID(),
					brief: "Prototype the passage",
					source: {
						repositoryId: "R_repo",
						repository: "org/repo",
						commit: git(root, "rev-parse", "HEAD"),
					},
					context: "",
					requester: "a",
					authorizer: "a",
				},
			}, {
				sandbox: HOST_SANDBOX,
				checkouts: checkouts({ directory: state, registered: { "org/repo": root } }),
				directory: state,
				command: [
					process.execPath,
					new URL("./testing/fake-agent.ts", import.meta.url).pathname,
					spike ? "--spike" : "--images",
				],
				url: `http://127.0.0.1:${chopin.port}`,
				signal: new AbortController().signal,
				output: terminal.output,
				github: request => testGitHubToken(request.folder),
			});
			expect(terminal.out()).toContain(
				spike
					? "› Prototyping We are not sure a CSS-only fade-in on the heading works without JavaScript.\n"
					: "› Investigating Prototype the passage\n",
			);
			expect(calls.filter(name => name !== "renew_experiment"), terminal.err()).toEqual([
				"complete_experiment",
			]);
			expect(received.map(([name]) => name)).toEqual([
				"upload_investigation_image",
				spike ? "submit_spike_result" : "submit_investigation_result",
			]);
			expect(received[0][1]).toEqual({ data: "iVBORw0KGgo=", mimeType: "image/png" });
		} finally {
			await chopin.stop(true);
			await rm(root, { recursive: true, force: true });
			await rm(state, { recursive: true, force: true });
		}
	},
);

test("Ctrl-C reports the build stopped from the terminal before the run ends", async () => {
	let controller = new AbortController();
	let { id, calls } = await run({}, ["--hang"], name => {
		// Abort once the agent session is reported running, as Ctrl-C mid-turn does.
		if (name === "report_implementation_build" && !controller.signal.aborted) {
			setTimeout(() => controller.abort(), 50);
		}
		return {};
	}, controller.signal);
	expect(calls.filter(([name]) => name !== "renew_implementation_build").at(-1)).toEqual([
		"report_implementation_build",
		{ id, state: "failed", error: STOPPED },
	]);
});

/**
 * A fake Chopin connector endpoint over MCP, whose tools may take as long as they like. While
 * `forgot` says so, it refuses every request as a restarted server refuses a connection it forgot.
 */
function chopin(tool: (name: string) => unknown, forgot = () => false) {
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (forgot()) return Response.json({ error: "connection-unavailable" }, { status: 409 });
			let mcp = new Server({ name: "fake-chopin", version: "1" }, { capabilities: { tools: {} } });
			mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
			mcp.setRequestHandler(CallToolRequestSchema, async request => ({
				content: [{ type: "text", text: JSON.stringify(await tool(request.params.name) ?? {}) }],
			}));
			let transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await mcp.connect(transport);
			return transport.handleRequest(request);
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

test("Ctrl-C ends a run at once while its heartbeat hangs on the server", async () => {
	let release = Promise.withResolvers<void>();
	let server = chopin(name => name === "renew_implementation_build" ? release.promise : {});
	let api = await remote(server.url, "token");
	let controller = new AbortController();
	let interrupted = 0;
	try {
		let { id, calls } = await run(
			{},
			["--hang"],
			(name, args, signal) => {
				if (name === "renew_implementation_build" && !interrupted) {
					interrupted = performance.now() + 100;
					setTimeout(() => controller.abort(), 100);
				}
				return api.call(name, args, signal);
			},
			controller.signal,
			{ heartbeatMs: 20 },
		);
		expect(performance.now() - interrupted).toBeLessThan(1000);
		expect(calls.at(-1)).toEqual(["report_implementation_build", {
			id,
			state: "failed",
			error: STOPPED,
		}]);
	} finally {
		release.resolve();
		await api.close();
		await server.stop();
	}
});

test("Ctrl-C ends a run at once while a report waits on Chopin", async () => {
	let controller = new AbortController();
	let interrupted = 0;
	let { id, calls } = await run(
		{},
		["--hang"],
		(name, args, signal) => {
			if (name === "report_implementation_build" && args.state === "running") {
				interrupted = performance.now() + 50;
				setTimeout(() => controller.abort(), 50);
				return hanging(signal);
			}
			return {};
		},
		controller.signal,
		{ heartbeatMs: 10_000 },
	);
	expect(performance.now() - interrupted).toBeLessThan(1000);
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: STOPPED,
	}]);
});

test("Ctrl-C ends a run at once while its agent is still starting", async () => {
	let file = join(await mkdtemp(join(tmpdir(), "chopin-starting-")), "started");
	process.env.CHOPIN_TEST_STARTING = file;
	let controller = new AbortController();
	try {
		let settled = false;
		let running = run({}, ["--slow-start"], () => ({}), controller.signal, {
			heartbeatMs: 10_000,
		}).finally(() => settled = true);
		// The agent has the connector's initialize request and will not answer it.
		while (!settled && !await Bun.file(file).exists()) await Bun.sleep(10);
		let interrupted = performance.now();
		controller.abort();
		let { id, calls } = await running;
		expect(performance.now() - interrupted).toBeLessThan(1000);
		expect(calls.at(-1)).toEqual(["report_implementation_build", {
			id,
			state: "failed",
			error: STOPPED,
		}]);
	} finally {
		delete process.env.CHOPIN_TEST_STARTING;
		await rm(dirname(file), { recursive: true, force: true });
	}
});

test("Ctrl-C waits at most five seconds for its stop report to reach Chopin", async () => {
	let controller = new AbortController();
	let interrupted = 0;
	await run(
		{},
		["--hang"],
		(name, args, signal) => {
			if (args.state === "running") {
				interrupted = performance.now() + 50;
				setTimeout(() => controller.abort(), 50);
			}
			return args.state === "failed" ? hanging(signal) : {};
		},
		controller.signal,
		{ heartbeatMs: 10_000 },
	);
	expect(performance.now() - interrupted).toBeGreaterThanOrEqual(4900);
	expect(performance.now() - interrupted).toBeLessThan(6500);
}, 10_000);

function captured() {
	let out = "";
	let err = "";
	let output = createOutput({ write: text => out += text }, { write: text => err += text }, {});
	return { output, out: () => out, err: () => err };
}

test("a rebuild's job line says it builds changes for the document", async () => {
	let terminal = captured();
	await run({ kind: "rebuild" }, ["--rebuild"], () => ({}), undefined, { output: terminal.output });
	expect(terminal.out()).toContain("› Building changes for Margin landing page\n");
});

/** Runs a build whose claim carries `modelChoice` on the fake agent offering models; what it ran on and said. */
async function modelBuild(
	modelChoice: { model?: string; thinkingLevel?: string } | undefined,
	env: Record<string, string> = {},
) {
	let dir = await mkdtemp(join(tmpdir(), "chopin-run-model-"));
	let ran = join(dir, "ran.json");
	let terminal = captured();
	try {
		await run({ modelChoice }, [], () => ({}), undefined, {
			output: terminal.output,
			command: [
				process.execPath,
				new URL("./testing/fake-agent.ts", import.meta.url).pathname,
				"--models",
			],
			env: { CHOPIN_TEST_RAN: ran, ...env },
		});
		return { ran: JSON.parse(await readFile(ran, "utf8")), out: terminal.out() };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("a build's agent runs the model its claim carries from its document's Chat, and its terminal says which applies", async () => {
	let chosen = await modelBuild({ model: "github-copilot/claude-opus-5.5", thinkingLevel: "high" });
	expect(chosen.ran).toEqual({ model: "github-copilot/claude-opus-5.5", level: "high" });
	expect(chosen.out).toContain(
		"  The build runs github-copilot/claude-opus-5.5 at thinking level high, as chosen in its document's Chat.\n",
	);
	let none = await modelBuild({});
	expect(none.ran).toEqual({ model: "github-copilot/gpt-6.1-sol", level: "medium" });
	expect(none.out).toContain(
		"  The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: its document has no model choice.\n",
	);
	// A claim from a Chopin that sends no choice.
	let unsent = await modelBuild(undefined);
	expect(unsent.ran).toEqual({ model: "github-copilot/gpt-6.1-sol", level: "medium" });
	expect(unsent.out).toContain(
		"  The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: Chopin didn't send a model choice.\n",
	);
});

test("a build's model line shows a chosen name on one line, without terminal escapes, the run's secrets or more than 200 characters of it", async () => {
	// A Planner's catalog may list any name, and it is shown on the machine of whoever builds.
	let secret = "deploy-key-0123456789";
	let model = `\u001b[31mplanner/\u001b[0mmodel ${secret}\nInjected line\r\u0007${
		"x".repeat(5_000)
	}`;
	let { ran, out } = await modelBuild({ model }, { DEPLOY_KEY: secret });
	expect(ran).toEqual({ model: "github-copilot/gpt-6.1-sol", level: "medium" });
	expect(out).toContain(
		"  The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: "
			+ `planner/model [redacted] Injected line ${
				"x".repeat(160)
			}…, chosen in its document's Chat, `
			+ "isn't one of the models its agent offers on this run's AI accounts.\n",
	);
	expect(out).not.toContain(secret);
	expect(out).not.toContain("\u001b");
	expect(out).not.toContain("\r");
});

/** The model line of a build whose chosen model, shown as `field`, its agent doesn't offer. */
function unoffered(field: string) {
	return "  The build runs github-copilot/gpt-6.1-sol at thinking level medium, its agent's default: "
		+ `${field}, chosen in its document's Chat, isn't one of the models its agent offers on this `
		+ "run's AI accounts.\n";
}

test("a secret in a chosen name is masked before the name is cut short, even across the cut or split by terminal escapes", async () => {
	let secret = "SECRETVALUE-0123456789";
	// Characters 196 to 217: cut first, its first four would show.
	let across = await modelBuild({ model: `${"a".repeat(195)}${secret}` }, { DEPLOY_KEY: secret });
	expect(across.out).toContain(unoffered(`${"a".repeat(195)}[red…`));
	expect(across.out).not.toContain("SECR");
	// Split by an escape the name loses, at the same place.
	let split = await modelBuild(
		{ model: `${"a".repeat(195)}SECRET\u001b[0mVALUE-0123456789` },
		{ DEPLOY_KEY: secret },
	);
	expect(split.out).toContain(unoffered(`${"a".repeat(195)}[red…`));
	expect(split.out).not.toContain("SECR");
});

test("Ctrl-C prints that the run stopped from the connector terminal, not a failure", async () => {
	let controller = new AbortController();
	let terminal = captured();
	await run(
		{},
		["--hang"],
		name => {
			if (name === "report_implementation_build" && !controller.signal.aborted) {
				setTimeout(() => controller.abort(), 50);
			}
			return {};
		},
		controller.signal,
		{ output: terminal.output },
	);
	expect(terminal.out()).toContain("› Building Margin landing page\n");
	expect(terminal.out()).toContain("✗ Stopped from the connector terminal.");
	expect(terminal.err()).toBe("");
});

test("an agent that cancelled its own turn reads as stopped, not as a failure", async () => {
	let terminal = captured();
	let { id, calls } = await run({}, ["--self-cancel"], () => ({}), undefined, {
		output: terminal.output,
	});
	expect(calls.filter(([name]) => name !== "renew_implementation_build").at(-1)).toEqual([
		"report_implementation_build",
		{ id, state: "failed", error: STOPPED },
	]);
	expect(terminal.out()).toContain("✗ Stopped from the connector terminal.");
	expect(terminal.err()).not.toContain("Agent stopped: cancelled");
});

/** What the fake implementer saw as its turn began, recorded in a file. */
type Seen = { prompt: string; cwd: string; head: string; branch: string; alternates: string };

/** Records what the fake implementer saw (see `Seen`), through a file. */
async function seeing<T>(body: (seen: () => Promise<Seen>) => T) {
	let file = join(await mkdtemp(join(tmpdir(), "chopin-seen-")), "seen.json");
	process.env.CHOPIN_TEST_SEEN = file;
	try {
		return await body(async () => JSON.parse(await readFile(file, "utf8")));
	} finally {
		delete process.env.CHOPIN_TEST_SEEN;
		await rm(dirname(file), { recursive: true, force: true });
	}
}

test.each([
	["a build", {}, [] as string[]],
	["a living document's first build", { live: true }, ["--live"]],
	["a rebuild", { kind: "rebuild" as const }, ["--rebuild"]],
])(
	"%s tells the agent its repository, a clone of its own in its microVM, and where to add worktrees",
	async (_name, build, flags) => {
		await seeing(async seen => {
			await run(build, flags, undefined, undefined, {}, async () => {
				let { prompt, cwd } = await seen();
				let work = HOST_SANDBOX.work;
				expect(cwd).toBe(join(work, "repo"));
				expect(prompt).toContain(
					`Your repository is ${join(work, "repo")}, a clone of its own in this machine's microVM.`,
				);
				expect(prompt).toContain(
					`For extra worktrees, as for concurrent PRs, add them with \`git worktree add\` inside ${work}.`,
				);
				expect(prompt).toContain(
					"Everything in the microVM, uncommitted changes included, is gone",
				);
				// Pull requests it opens are drafts; it never merges.
				expect(prompt).toContain(
					flags.includes("--rebuild")
						? "open one draft pull request (`gh pr create --draft`) only for an outstanding task"
						: "Open small reviewable draft pull requests (`gh pr create --draft`)",
				);
				expect(prompt).toMatch(/Never merge/);
				// A task that needs no code change is completed as such, never with an empty pull request.
				if (!flags.includes("--rebuild")) {
					expect(prompt).toContain(
						"If a task needs no code change, open no pull request: call complete_task with noChange",
					);
				}
			});
		});
	},
);

test.skipIf(process.platform === "win32")(
	"a build's agent works in a clone of its own at the run's commit, on its branch, reading the checkout's objects, and leaves nothing in the person's repository",
	async () => {
		await seeing(seen =>
			run({}, [], undefined, undefined, {}, async ({ root, id }) => {
				let { cwd, head, branch, alternates } = await seen();
				expect(cwd).not.toBe(root);
				expect(head).toBe(git(root, "rev-parse", "HEAD"));
				expect(branch).toBe(`chopin/implement-${id.slice(0, 8)}`);
				// Its objects are the checkout's, read where they are; nothing is copied or written there.
				expect(await realpath((await readFile(join(cwd, alternates), "utf8")).trim())).toBe(
					await realpath(join(root, ".git", "objects")),
				);
				expect(
					git(root, "worktree", "list", "--porcelain").split("\n")
						.filter(line => line.startsWith("worktree ")),
				).toHaveLength(1);
				expect(git(root, "branch", "--list", "chopin/*")).toBe("");
			})
		);
	},
);

/** What fetch rejects with when Chopin cannot be reached. */
function unreachable() {
	return Object.assign(new TypeError("Unable to connect."), { code: "ConnectionRefused" });
}

test("a network drop mid-run keeps the agent running and delivers its completion once back", async () => {
	let renewals = 0;
	let reports = 0;
	let { id, documentId, sent } = await run(
		{ kind: "rebuild" },
		["--rebuild", "--slow"],
		(name, args) => {
			// Chopin is unreachable for the first three heartbeats and the first completion report.
			if (name === "renew_implementation_build" && ++renewals <= 3) throw unreachable();
			if (name === "report_implementation_build" && args.state === "stopped" && ++reports <= 1) {
				throw unreachable();
			}
			return {};
		},
		undefined,
		{ random: () => 0.01 },
	);
	expect(renewals).toBeGreaterThan(3);
	let reported = sent.filter(([name]) => name === "report_implementation_build");
	expect(reported).toEqual([
		["report_implementation_build", {
			id,
			documentId,
			state: "running",
			session: "implementation-acp-session",
			idempotencyKey: expect.any(String),
		}],
		["report_implementation_build", {
			id,
			documentId,
			state: "stopped",
			idempotencyKey: expect.any(String),
		}],
		["report_implementation_build", {
			id,
			documentId,
			state: "stopped",
			idempotencyKey: expect.any(String),
		}],
	]);
	// The retry is the same report, so Chopin can tell it from a second one.
	let [running, stopped, retried] = reported.map(([, args]) => args.idempotencyKey);
	expect(retried).toBe(stopped);
	expect(stopped).not.toBe(running);
});

test("a build keeps its agent through a server restart and its heartbeat is heard soon after", async () => {
	let abort = new AbortController();
	let renewals: Array<Record<string, unknown>> = [];
	let started = performance.now();
	let { documentId, calls } = await run(
		{},
		["--hang"],
		(name, args) => {
			if (name !== "renew_implementation_build") return {};
			renewals.push(args);
			// Chopin is down for eight heartbeats, then forgets the connection the connector had.
			if (renewals.length <= 8) throw unreachable();
			if (renewals.length === 9) {
				throw new ConnectorError("connection-unavailable", "connection-unavailable");
			}
			// It carries on with the build; the person then stops the agent from the terminal.
			abort.abort();
			return { accepted: true };
		},
		abort.signal,
		{ random: () => 0.999 },
	);
	// Retries wait no longer than a heartbeat apart, rather than backing off for minutes, so a
	// restarted Chopin hears the build again within its window.
	expect(performance.now() - started).toBeLessThan(4000);
	expect(renewals).toHaveLength(10);
	// Each heartbeat names the document, so a restarted Chopin can find the build again.
	expect(renewals.every(args => args.documentId === documentId)).toBe(true);
	expect(calls.at(-1)?.[1]).toMatchObject({ state: "failed", error: STOPPED });
});

test("a run out of reach says it is still trying at most every 10 seconds, then how long it was", async () => {
	let terminal = captured();
	let abort = new AbortController();
	// The fake clock moves four seconds with each heartbeat.
	let clock = 0;
	let renewals = 0;
	let down = false;
	let token = "chopin_r_secretsecretsecretsecret";
	await run(
		{},
		["--hang"],
		name => {
			if (name === "renew_implementation_build") {
				clock += 4000;
				renewals++;
				// Chopin answers the first heartbeat, then nothing for eleven, then answers again.
				down = renewals > 1 && renewals <= 12;
				if (renewals === 11) {
					throw new StreamableHTTPError(502, `Bad gateway for Bearer ${token}`);
				}
				if (renewals === 13) abort.abort();
			}
			if (down) throw unreachable();
			return { accepted: true };
		},
		abort.signal,
		{ random: () => 0.01, now: () => clock, output: terminal.output },
	);
	let lines = terminal.out().split("\n").filter(line => /Chopin/.test(line));
	expect(lines).toEqual([
		"  … Lost contact with Chopin. The agent keeps working; reports wait until it is back.",
		"  … Still trying to reach Chopin (attempt 3, 12 s, ConnectionRefused), the run keeps going.",
		"  … Still trying to reach Chopin (attempt 6, 24 s, ConnectionRefused), the run keeps going.",
		"  … Still trying to reach Chopin (attempt 9, 36 s, HTTP 502), the run keeps going.",
		"  ✓ Back in contact with Chopin after 44 s.",
	]);
	expect(terminal.out() + terminal.err()).not.toContain(token);
});

/**
 * A build served as `chopin connect` serves it, each connection registering this machine and
 * then opening MCP, against a fake Chopin whose tools may take as long as they like. `gateway`
 * answers a request instead of Chopin when it returns a response, as a proxy in front of a Chopin
 * that went away does. Serving ends when `abort` aborts; work polls after the first offer go to
 * `tool` and then wait.
 */
async function connected(options: {
	tool: (name: string, args: Record<string, unknown>) => unknown;
	/**
	 * Answers each work poll after the build was offered; by default the poll is told to `tool`,
	 * then waits.
	 */
	poll?: () => Promise<unknown>;
	gateway?: (request: Request, name?: string) => Response | undefined;
	flags: string[];
	/** More of the claim, such as `live` for a living document's first build. */
	claim?: Record<string, unknown>;
	abort: AbortController;
	runOptions?: Partial<Parameters<typeof runWork>[3]>;
}) {
	let root = await mkdtemp(join(tmpdir(), "chopin-connected-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-connected-state-"));
	let id = crypto.randomUUID();
	let offered = false;
	let registrations = 0;
	let terminal = captured();
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let message = await request.clone().json().catch(() => undefined) as
				| { params?: { name?: string } }
				| undefined;
			let answer = options.gateway?.(request, message?.params?.name);
			if (answer) return answer;
			if (new URL(request.url).pathname === "/api/connector/connections") {
				return Response.json({ token: `connection-${++registrations}` });
			}
			let mcp = new Server({ name: "fake-chopin", version: "1" }, { capabilities: { tools: {} } });
			mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
			mcp.setRequestHandler(CallToolRequestSchema, async request => {
				let name = request.params.name;
				let args = request.params.arguments ?? {};
				// The work poll offers the build once, then hears of any later poll and waits.
				let value: unknown = name === "wait_for_work"
					? offered
						? options.poll
							? await options.poll()
							: (await options.tool(name, args), await new Promise(() => {}))
						: (offered = true, { id, kind: "implementation" })
					: name === "claim_implementation_build"
					? {
						build: {
							id,
							repositoryId: "R_repo",
							checkout: { repository: "org/repo", commit: git(root, "rev-parse", "HEAD") },
						},
						documentId: "document",
						runToken: "run-token",
						// As Chopin claims a build whose document has no model choice.
						modelChoice: {},
						...options.claim,
					}
					: await options.tool(name, args);
				return { content: [{ type: "text", text: JSON.stringify(value ?? {}) }] };
			});
			let transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await mcp.connect(transport);
			return transport.handleRequest(request);
		},
	});
	let url = `http://127.0.0.1:${server.port}`;
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		let signal = options.abort.signal;
		await serveWork({
			connect: async signal => {
				let registration = await register(
					url,
					"machine-token",
					{ label: "box", checkouts: [] },
					signal,
				);
				return remote(url, registration.token, signal);
			},
			signal,
			output: terminal.output,
			random: () => 0.01,
			run: (api, kind, claim) =>
				runWork(api, kind, claim, {
					sandbox: HOST_SANDBOX,
					checkouts: checkouts({ directory: state, registered: { "org/repo": root } }),
					directory: state,
					command: [
						process.execPath,
						new URL("./testing/fake-implementer.ts", import.meta.url).pathname,
						...options.flags,
					],
					url,
					signal,
					output: terminal.output,
					heartbeatMs: 20,
					random: () => 0.01,
					github: request => testGitHubToken(request.folder),
					...options.runOptions,
				}),
		});
		return { registrations, out: terminal.out };
	} finally {
		await server.stop(true);
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
}

// The outage waits for the agent's session, which a busy runner can be slow to start.
test(
	"a run behind a gateway answering 502 with no body says HTTP 502 while it retries",
	async () => {
		let abort = new AbortController();
		// The fake clock moves four seconds with each request the gateway refuses.
		let clock = 0;
		let reported = false;
		let refused = 0;
		let down = false;
		let { out } = await connected({
			flags: ["--hang"],
			abort,
			runOptions: { now: () => clock },
			tool(name) {
				if (name === "report_implementation_build") reported = true;
				if (name !== "renew_implementation_build") return {};
				// Chopin goes away only once it has heard the agent's session, so every request it
				// refuses is a heartbeat's: a session report retried during the outage would move the
				// clock too. Once it is back the run ends.
				if (refused) abort.abort();
				else if (reported) down = true;
				return { accepted: true };
			},
			// A proxy such as Caddy answers for a Chopin that went away with 502 and Content-Length
			// 0, both the heartbeat on the open connection and each registration that follows.
			gateway(request, name) {
				let registering = new URL(request.url).pathname === "/api/connector/connections";
				if (!down || !registering && name !== "renew_implementation_build") return;
				clock += 4000;
				if (++refused === 8) down = false;
				return new Response(null, { status: 502 });
			},
		});
		let lines = out().split("\n").filter(line => /Chopin/.test(line));
		expect(lines).toEqual([
			"  … Lost the connection to Chopin during a run (HTTP 502). Registering this machine again; "
			+ "the agent keeps working.",
			"  … Lost contact with Chopin. The agent keeps working; reports wait until it is back.",
			"  … Still trying to reach Chopin (attempt 3, 12 s, HTTP 502), the run keeps going.",
			"  … Still trying to reach Chopin (attempt 6, 24 s, HTTP 502), the run keeps going.",
			"  ✓ Registered this machine with Chopin again; the run goes on.",
			"  ✓ Back in contact with Chopin after 28 s.",
		]);
	},
	10_000,
);

test("a heartbeat in flight when a run finishes is cancelled without losing the connection", async () => {
	let abort = new AbortController();
	let heartbeat = Promise.withResolvers<void>();
	let finished = Promise.withResolvers<void>();
	let polls = 0;
	let { registrations, out } = await connected({
		flags: ["--live"],
		claim: { live: true },
		abort,
		tool(name, args) {
			// Chopin is slow to answer a heartbeat, which is still in flight as the run finishes.
			if (name === "renew_implementation_build") {
				heartbeat.resolve();
				return new Promise(() => {});
			}
			if (name === "report_implementation_build" && args.state === "stopped") {
				return heartbeat.promise.then(() => {
					finished.resolve();
					return { accepted: true };
				});
			}
			return {};
		},
		// The poll out during the run answers once it is over; the connector then polls again.
		async poll() {
			if (++polls === 1) {
				await finished.promise;
				await Bun.sleep(50);
				return {};
			}
			abort.abort();
			return new Promise(() => {});
		},
	});
	let lines = out().split("\n").filter(line => /Chopin|Finished/.test(line));
	expect(lines).toEqual(["  ✓ Finished"]);
	// The next poll went over the same connection rather than registering this machine again.
	expect(registrations).toBe(1);
});

test("a run out of reach for its whole grace period stops its agent", async () => {
	let { id, calls } = await run(
		{},
		["--hang"],
		name => {
			if (name === "renew_implementation_build") throw unreachable();
			return {};
		},
		undefined,
		{ random: () => 0.01, graceMs: 150 },
	);
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: "Chopin was out of reach for 0 seconds.",
	}]);
});

/** A call that never answers, as a request to a server that went away mid-response; only aborts. */
function hanging(signal?: AbortSignal) {
	return new Promise((_, reject) => {
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

/**
 * A fake Chopin that goes out of reach at the run's first heartbeat, which it refuses as an
 * unreachable server does, and stays out of reach for every later call but the run's failure
 * report: each gets `during`. The agent's session report may arrive during the outage, and
 * answering it would rightly tell the run Chopin is back and clear the grace period being timed.
 */
function outage(during: (signal?: AbortSignal) => unknown) {
	let times = { lost: 0, failed: 0 };
	let respond = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
		if (args.state === "failed") {
			times.failed = performance.now();
			return {};
		}
		if (times.lost) return during(signal);
		if (name !== "renew_implementation_build") return {};
		times.lost = performance.now();
		throw unreachable();
	};
	return { times, respond };
}

test("the grace period stops the agent on time while a retry waits longer than it", async () => {
	let { times, respond } = outage(() => {
		throw unreachable();
	});
	await run({}, ["--hang"], respond, undefined, { random: () => 0.999, graceMs: 100 });
	// The first retry would wait about a second; the agent stops when the grace period ends.
	expect(times.failed - times.lost).toBeGreaterThanOrEqual(90);
	expect(times.failed - times.lost).toBeLessThan(400);
});

test("the grace period stops the agent on time while a heartbeat hangs in flight", async () => {
	let { times, respond } = outage(hanging);
	let { calls } = await run({}, ["--hang"], respond, undefined, {
		random: () => 0.01,
		graceMs: 100,
	});
	// Timed from the loss, which is when the grace period starts, to the end of the run.
	expect(performance.now() - times.lost).toBeLessThan(1500);
	expect(calls.at(-1)?.[1]).toMatchObject({
		state: "failed",
		error: "Chopin was out of reach for 0 seconds.",
	});
});

test("a run Chopin has ended stops its agent at once", async () => {
	let { id, calls } = await run({}, ["--hang"], name => {
		if (name === "renew_implementation_build") {
			throw new ConnectorError("build-inactive", "build-inactive: build-inactive");
		}
		return {};
	});
	expect(calls.filter(([name]) => name === "renew_implementation_build")).toHaveLength(1);
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: "Chopin ended this run (build-inactive).",
	}]);
});

/** The run's journal, read before the run's folders are removed. */
function journalOf(into: { value?: Record<string, unknown> }) {
	return async ({ state, id }: { state: string; id: string }) => {
		into.value = JSON.parse(await readFile(join(state, "runs", `${id}.json`), "utf8"));
	};
}

/** How Chopin answers a renewal of the run: at once, or after `delayMs`, or by refusing. */
type Renewal = { answer?: Record<string, unknown>; refuse?: Error; delayMs?: number };

/**
 * A build whose agent calls its model, as every agent does to finish its turn (a rebuild after
 * report_rebuild), through Chopin's proxy, which refuses the call as one for an ended launch. Chopin
 * answers each renewal of the run as `renewal` says. The heartbeat is too slow to ask first unless
 * `heartbeatMs` says otherwise; `expiresAt` sets when the launch is due for renewal.
 */
async function launchEnded(options: {
	build?: { kind?: "rebuild"; takesRetryAt?: true };
	flags: string[];
	renewal: Renewal;
	heartbeatMs?: number;
	expiresInMs?: number;
	/** Each later launch the run asks for, as the renewal of the first one. */
	renewLaunch?: () => Promise<never>;
}) {
	let terminal = captured();
	let journal: { value?: Record<string, unknown> } = {};
	let refused = 0;
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname === "/api/v1/ai/launch") {
				return Response.json({ state: "ended" });
			}
			refused++;
			return Response.json({ error: { type: "chopin_proxy", code: "launch-ended" } }, {
				status: 401,
			});
		},
	});
	let launches = 0;
	try {
		let { id, calls } = await run(
			options.build ?? { kind: "rebuild" },
			options.flags,
			async name => {
				if (name !== "renew_implementation_build") return { accepted: true };
				let { answer, refuse, delayMs } = options.renewal;
				if (delayMs) await Bun.sleep(delayMs);
				if (refuse) throw refuse;
				return answer;
			},
			undefined,
			{
				output: terminal.output,
				heartbeatMs: options.heartbeatMs ?? 60_000,
				renewFloorMs: 0,
				ai: {
					launch: async () => {
						if (launches++ && options.renewLaunch) return await options.renewLaunch();
						return {
							launch: `chopin_launch_${launches}`,
							// Far from its deadline unless said, so its end is no renewal.
							expiresAt: Date.now() + (options.expiresInMs ?? 3_600_000),
							providers: [{
								provider: "openai",
								baseUrl: `http://127.0.0.1:${chopin.port}/api/v1/ai/openai/v1`,
								placeholder: "chopin_ai_run",
								keyVariable: "OPENAI_API_KEY",
							}],
							withheld: [],
						};
					},
					end: async () => {},
				},
			},
			journalOf(journal),
		);
		return { id, calls, terminal, journal: journal.value, refused };
	} finally {
		await chopin.stop(true);
	}
}

const LANDED = { answer: { accepted: true, state: "stopped" } };
const ENDED = "Chopin ended this run's access to its AI models.";

/** A run's reports and renewals, but for the first report that it is running. */
function reportsOf(calls: Array<[string, Record<string, unknown>]>) {
	return calls.filter(([, args]) => args.state !== "running");
}

test("a rebuild whose AI launch ended as its report landed finishes, however the agent's last turn ended", async () => {
	// An agent whose refused model call fails its turn, one that ends it as usual, and Chopin
	// answering the question slowly, after the agent's turn failed.
	for (
		let [flags, renewal] of [
			[[], LANDED],
			[["--end-turn"], LANDED],
			[[], { ...LANDED, delayMs: 150 }],
		] as Array<[string[], Renewal]>
	) {
		let name = `${flags} ${renewal.delayMs ?? 0}`;
		let { id, calls, terminal, journal, refused } = await launchEnded({
			flags: ["--rebuild", "--last-model-call", ...flags],
			renewal,
		});
		expect(refused, name).toBe(1);
		expect(reportsOf(calls), name).toEqual([
			["renew_implementation_build", { id, progress: "Preparing checkout" }],
			["report_implementation_build", { id, state: "stopped" }],
		]);
		expect(journal, name).toMatchObject({ outcome: { state: "finished" } });
		expect(terminal.out(), name).toContain("  ✓ Finished\n");
		expect(terminal.err(), name).toBe("");
	}
});

test("a landed rebuild's agent still at its turn is cancelled, and the rebuild finishes", async () => {
	let { id, calls, journal } = await launchEnded({
		flags: ["--rebuild", "--last-model-call", "--wait-after-call"],
		renewal: LANDED,
	});
	expect(reportsOf(calls).at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "stopped",
	}]);
	expect(journal).toMatchObject({ outcome: { state: "finished" } });
});

test("a rebuild whose landing the heartbeat heard first asks Chopin nothing more when its launch ends", async () => {
	let { id, calls, journal } = await launchEnded({
		flags: ["--rebuild", "--slow", "--last-model-call"],
		renewal: LANDED,
		heartbeatMs: 20,
	});
	expect(reportsOf(calls)).toEqual([
		["renew_implementation_build", { id, progress: "Preparing checkout" }],
		["report_implementation_build", { id, state: "stopped" }],
	]);
	expect(journal).toMatchObject({ outcome: { state: "finished" } });
});

test("a rebuild whose AI launch ended before its report landed fails, saying so, however Chopin answers and the turn ends", async () => {
	for (
		let [flags, renewal] of [
			[[], { answer: { accepted: true } }],
			// Chopin answers only after the agent's turn ended as usual, or refuses, or can't be reached.
			[["--end-turn"], { answer: { accepted: true }, delayMs: 150 }],
			[["--end-turn"], { refuse: new ConnectorError("build-inactive", "build-inactive: gone") }],
			[["--end-turn"], { refuse: new TypeError("fetch failed"), delayMs: 150 }],
		] as Array<[string[], Renewal]>
	) {
		let name = `${flags} ${JSON.stringify(renewal)}`;
		let { id, calls, terminal, journal } = await launchEnded({
			flags: ["--rebuild", "--last-model-call", ...flags],
			renewal,
		});
		expect(calls.at(-1), name).toEqual(["report_implementation_build", {
			id,
			state: "failed",
			error: ENDED,
		}]);
		expect(journal, name).toMatchObject({ outcome: { state: "failed", error: ENDED } });
		expect(terminal.err(), name).toContain(`✗ Failed: ${ENDED}`);
	}
});

test("a build whose AI launch ended says why, and nothing of a wait its agent's last turn ended on", async () => {
	let { id, calls } = await launchEnded({
		build: { takesRetryAt: true },
		flags: ["--model-call", "--refused-wait"],
		renewal: LANDED,
	});
	expect(reportsOf(calls)).toEqual([
		["report_implementation_build", { id, state: "failed", error: ENDED }],
	]);
});

test("a first build whose AI launch ends fails at once, asking Chopin nothing", async () => {
	let { id, calls } = await launchEnded({
		build: {},
		flags: ["--model-call", "--end-turn"],
		renewal: LANDED,
	});
	expect(reportsOf(calls)).toEqual([
		["report_implementation_build", { id, state: "failed", error: ENDED }],
	]);
	// Only a rebuild lands by its report: a first build's heartbeat that heard otherwise changes nothing.
	let heard = await launchEnded({
		build: {},
		flags: ["--model-call", "--slow", "--end-turn"],
		renewal: LANDED,
		heartbeatMs: 20,
	});
	expect(heard.calls.at(-1)).toEqual(["report_implementation_build", {
		id: heard.id,
		state: "failed",
		error: ENDED,
	}]);
});

test("a rebuild whose launch Chopin refused to renew, after its report landed, finishes", async () => {
	let { id, calls, journal } = await launchEnded({
		flags: ["--hang"],
		renewal: LANDED,
		// Due for renewal at once, which Chopin refuses for good: the launch ended with the run.
		expiresInMs: 200,
		renewLaunch: () => Promise.reject(new ConnectorError("launch-ended", "launch-ended: ended")),
	});
	expect(reportsOf(calls)).toEqual([
		["renew_implementation_build", { id, progress: "Preparing checkout" }],
		["report_implementation_build", { id, state: "stopped" }],
	]);
	expect(journal).toMatchObject({ outcome: { state: "finished" } });
});

test("a rebuild a person stopped in Chopin, heard as its launch ends, reads as stopped", async () => {
	let { calls, terminal, journal } = await launchEnded({
		flags: ["--rebuild", "--last-model-call"],
		renewal: {
			refuse: new ConnectorError("build-stopped", "build-stopped: Stopped in Chopin by @ana."),
		},
	});
	expect(terminal.out()).toContain("  ✗ Stopped in Chopin by @ana.\n");
	expect(terminal.err()).toBe("");
	expect(journal).toMatchObject({
		outcome: { state: "stopped", reason: "Stopped in Chopin by @ana." },
	});
	// Chopin ended the build itself, so there is nothing to report back.
	expect(calls.at(-1)?.[0]).toBe("renew_implementation_build");
});

test("a rebuild that ends while its relay still asks Chopin about its launch asks nothing more once it has ended", async () => {
	// The machine's relay, shared by its runs, outlives this one.
	let shared = startAiRelay();
	let asked = Promise.withResolvers<void>();
	let answer = Promise.withResolvers<void>();
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/api/v1/ai/launch") {
				return Response.json({ error: { type: "chopin_proxy", code: "launch-ended" } }, {
					status: 401,
				});
			}
			asked.resolve();
			await answer.promise;
			return Response.json({ state: "ended" });
		},
	});
	let terminal = captured();
	let ended = false;
	let late: string[] = [];
	try {
		await run(
			{ kind: "rebuild" },
			["--abandon-model-call"],
			name => {
				if (ended) late.push(name);
				return { accepted: true };
			},
			undefined,
			{
				sandbox: { ...HOST_SANDBOX, aiRelay: shared },
				heartbeatMs: 60_000,
				output: terminal.output,
				ai: {
					launch: async () => ({
						launch: "chopin_launch_run",
						expiresAt: Date.now() + 3_600_000,
						providers: [{
							provider: "openai",
							baseUrl: `http://127.0.0.1:${chopin.port}/api/v1/ai/openai/v1`,
							placeholder: "chopin_ai_run",
							keyVariable: "OPENAI_API_KEY",
						}],
						withheld: [],
					}),
					end: async () => {},
				},
			},
		);
		ended = true;
		let said = terminal.out();
		await asked.promise;
		answer.resolve();
		await Bun.sleep(200);
		expect(late).toEqual([]);
		expect(terminal.out()).toBe(said);
	} finally {
		answer.resolve();
		await shared.close();
		await chopin.stop(true);
	}
});

const LIMITED = "Its AI provider's rate limit was reached (HTTP 429).";

test("a build whose agent's provider asked for a longer wait than it makes tells Chopin only why and when, and its terminal the agent's words", async () => {
	let terminal = captured();
	let journal: { value?: Record<string, unknown> } = {};
	let before = Date.now();
	let { id, calls } = await run(
		{ takesRetryAt: true },
		["--rate-limited=1200"],
		() => ({}),
		undefined,
		{ output: terminal.output },
		journalOf(journal),
	);
	let report = calls.at(-1)!;
	expect(report).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: LIMITED,
		retryAt: expect.any(Number),
	}]);
	let retryAt = report[1].retryAt as number;
	expect(retryAt).toBeGreaterThanOrEqual(before + 1_200_000);
	expect(retryAt).toBeLessThanOrEqual(Date.now() + 1_200_000);
	// The machine's terminal and journal say when, on its own clock, and what the agent said,
	// without Atomic's retry limit, which nobody in Chopin can change.
	let said = `${LIMITED} Try again at ${clockTime(retryAt, Date.now())}. `
		+ "Its agent said: Provider rate limit reached (HTTP 429).";
	expect(terminal.err()).toContain(`✗ Failed: ${said}`);
	expect(journal.value).toMatchObject({ outcome: { state: "failed", error: said } });
});

test("a Chopin that takes no time for a failed build is told when to try again in its words, as a time in UTC", async () => {
	let before = Date.now();
	let { id, calls } = await run({}, ["--rate-limited=1200"]);
	let error = calls.at(-1)![1].error as string;
	expect(calls.at(-1)).toEqual(["report_implementation_build", { id, state: "failed", error }]);
	let at = /^(.+) Try again at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.$/.exec(error);
	expect(at?.[1]).toBe(LIMITED);
	expect(Date.parse(at![2]!)).toBeGreaterThanOrEqual(before + 1_200_000);
	expect(Date.parse(at![2]!)).toBeLessThanOrEqual(Date.now() + 1_200_000);
	expect(isFixedReason(error)).toBe(true);
});

test("a provider's words for a failed turn never reach Chopin, whatever credentials they hold", async () => {
	// Fakes, each in a shape a provider's error may echo: a key, Basic credentials, a token in
	// escaped JSON and a private key.
	let secrets = [
		["sk", "proj", "abcdefghijklmnop0123"].join("-"),
		"dXNlcjpteXNlY3JldA==",
		"tokSecretNoDigits",
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9",
	];
	let deploy = "deploy-secret-value-1234";
	let terminal = captured();
	let { id, calls, sent } = await run({}, ["--failed-with-secret"], () => ({}), undefined, {
		env: { DEPLOY_KEY: deploy, CHOPIN_TEST_SECRETS: JSON.stringify(secrets) },
		output: terminal.output,
	});
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: "Its AI provider refused the sign-in or key it was given (HTTP 401).",
	}]);
	let payload = JSON.stringify(sent);
	for (let secret of [...secrets, deploy]) expect(payload).not.toContain(secret);
	// The agent's words stay on this machine, in its terminal, with what it knows to be secret masked.
	expect(terminal.err()).toContain("Its agent said: 401: {");
	expect(terminal.err()).not.toContain(deploy);
});

test("a failed build names the provider and model Chopin gave it, never those its agent names", async () => {
	let failed = async (
		modelChoice: { model?: string },
		ai?: Partial<Parameters<typeof runWork>[3]>,
	) => {
		let { calls, sent } = await run({ modelChoice }, [], () => ({}), undefined, {
			command: [
				process.execPath,
				new URL("./testing/fake-agent.ts", import.meta.url).pathname,
				"--models",
				"--rate-limited",
			],
			...ai,
		});
		let payload = JSON.stringify(sent);
		expect(payload).not.toContain("agentPass999");
		expect(payload).not.toContain("agent-named-model-secret");
		return calls.at(-1)?.[1].error;
	};
	// The model chosen in the document's Chat, which the build ran.
	expect(await failed({ model: "github-copilot/claude-opus-5.5" })).toStartWith(
		"Its AI provider's rate limit was reached (HTTP 429, github-copilot/claude-opus-5.5).",
	);
	// The agent's own default: only the one provider the launch granted.
	let granted = {
		ai: {
			launch: async () => ({
				launch: "chopin_launch_run",
				expiresAt: Date.now() + 3_600_000,
				providers: [{
					provider: "github-copilot" as const,
					baseUrl: "http://127.0.0.1:9/api/v1/ai/github-copilot",
					placeholder: "chopin_ai_run",
					keyVariable: "COPILOT_GITHUB_TOKEN",
				}],
				withheld: [],
			}),
			end: async () => {},
		},
	};
	expect(await failed({}, granted)).toStartWith(
		"Its AI provider's rate limit was reached (HTTP 429, github-copilot).",
	);
	expect(await failed({})).toStartWith("Its AI provider's rate limit was reached (HTTP 429).");
});

test("a build whose agent's model reached its output limit says so", async () => {
	let { id, calls } = await run({}, ["--max-tokens"]);
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: "Its agent's model reached the most it may write in one reply.",
	}]);
});

test("a build whose agent's model refused to go on says so", async () => {
	let { id, calls } = await run({}, ["--refusal"]);
	expect(calls.at(-1)).toEqual(["report_implementation_build", {
		id,
		state: "failed",
		error: "Its agent's model refused to go on.",
	}]);
});

test("a build a person stopped in Chopin says who stopped it, as a stop and not a failure", async () => {
	let terminal = captured();
	let journal: { value?: Record<string, unknown> } = {};
	let { calls } = await run(
		{},
		["--hang"],
		name => {
			if (name === "renew_implementation_build") {
				throw new ConnectorError("build-stopped", "build-stopped: Stopped in Chopin by @ana.");
			}
			return {};
		},
		undefined,
		{ output: terminal.output },
		journalOf(journal),
	);
	expect(terminal.out()).toContain("  ✗ Stopped in Chopin by @ana.\n");
	expect(terminal.err()).toBe("");
	// Chopin ended the build itself, so there is nothing to report back.
	expect(calls.at(-1)?.[0]).toBe("renew_implementation_build");
	expect(journal.value).toMatchObject({
		state: "finished",
		outcome: { state: "stopped", reason: "Stopped in Chopin by @ana." },
	});
});

test("a build whose agent blocked a task says it is blocked and why, not Finished", async () => {
	let terminal = captured();
	let journal: { value?: Record<string, unknown> } = {};
	await run(
		{ live: true },
		["--live"],
		name =>
			name === "report_implementation_build"
				? {
					accepted: true,
					ending: { kind: "blocked", task: "Prove it", reason: "Missing source: the files" },
				}
				: {},
		undefined,
		{ output: terminal.output },
		journalOf(journal),
	);
	expect(terminal.out()).toContain(
		"  ✗ Blocked: “Prove it” is blocked: Missing source: the files.\n",
	);
	expect(terminal.out()).not.toContain("Finished");
	expect(journal.value).toMatchObject({
		outcome: { state: "blocked", reason: "“Prove it” is blocked: Missing source: the files" },
	});
});

test("a build that delivered names its pull requests when it finishes", async () => {
	let terminal = captured();
	let url = "https://github.com/org/repo/pull/7";
	await run(
		{ live: true },
		["--live"],
		name =>
			name === "report_implementation_build"
				? { accepted: true, ending: { kind: "finished", pullRequests: [url], tasks: 1 } }
				: {},
		undefined,
		{ output: terminal.output },
	);
	expect(terminal.out()).toContain(`  ✓ Finished: 1 task, ${url}\n`);
});

test("a build that goes beside others names its document on each of its lines", async () => {
	let terminal = captured();
	let url = "https://github.com/org/repo/pull/8";
	await run(
		{ live: true },
		["--live"],
		name =>
			name === "report_implementation_build"
				? { accepted: true, ending: { kind: "finished", pullRequests: [url], tasks: 1 } }
				: {},
		undefined,
		{ output: terminal.output, alongside: () => true },
	);
	let lines = terminal.out().split("\n").filter(Boolean);
	expect(lines[0]).toBe("Margin landing page │ › Building Margin landing page");
	expect(lines).toContain(`Margin landing page │   ✓ Finished: 1 task, ${url}`);
	expect(lines.every(line => line.startsWith("Margin landing page │ "))).toBe(true);
});

test("a build whose agent fails to start is kept by its run, until an agent of a later run starts", async () => {
	let base = await mkdtemp(join(tmpdir(), "chopin-run-failures-"));
	let release = await lockWorkspace(base, base);
	try {
		let failures = startFailures(base, base);
		let failed = await run({}, ["--fail-start"], () => ({}), undefined, { failures });
		let kept = (await connectors(base))[0]?.failures;
		expect(kept).toEqual([expect.objectContaining({ kind: "agent", run: failed.id })]);
		await run({ live: true }, ["--live"], () => ({}), undefined, { failures });
		expect((await connectors(base))[0]?.failures).toBeUndefined();
	} finally {
		await release();
		await rm(base, { recursive: true, force: true });
	}
});

test("a build Chopin forgot by restarting stops saying so", async () => {
	let { calls } = await run({}, ["--hang"], name => {
		if (name === "renew_implementation_build") {
			throw new ConnectorError(
				"server-restarted",
				"server-restarted: Chopin restarted, so this build ended.",
			);
		}
		return {};
	});
	expect(calls.at(-1)?.[1].error).toBe("Chopin restarted, so it ended this run.");
});

test(
	"a build carries agent activity on its heartbeat and stops when Chopin cancels it",
	async () => {
		let abort = new AbortController();
		let timer = setTimeout(() => abort.abort(), 15_000);
		try {
			let { calls } = await run({}, ["--hang", "--activity"], (name, args) => {
				if (name === "renew_implementation_build" && args.progress === "Running server tests") {
					throw new ConnectorError("build-inactive", "build-inactive");
				}
				return {};
			}, abort.signal);
			expect(
				calls.some(([name, args]) =>
					name === "renew_implementation_build" && args.progress === "Running server tests"
				),
			).toBe(true);
			expect(calls.at(-1)?.[1].error).toBe("Chopin ended this run (build-inactive).");
		} finally {
			clearTimeout(timer);
		}
	},
	20_000,
);

test("a build's activity names a shell command's step without the command", async () => {
	let abort = new AbortController();
	let timer = setTimeout(() => abort.abort(), 15_000);
	try {
		let { calls } = await run({}, ["--hang", "--activity", "--command-activity"], (name, args) => {
			if (name === "renew_implementation_build" && args.progress === "Running a command") {
				throw new ConnectorError("build-inactive", "build-inactive");
			}
			return {};
		}, abort.signal);
		let progress = calls
			.filter(([name]) => name === "renew_implementation_build")
			.map(([, args]) => args.progress);
		expect(progress).toContain("Running a command");
		expect(progress.join("\n")).not.toContain("sleep");
	} finally {
		clearTimeout(timer);
	}
}, 20_000);

test("activity follows tool updates after a permission is answered", async () => {
	let descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	let question = spyOn(Permission, "ask").mockResolvedValue("1");
	let abort = new AbortController();
	let timer = setTimeout(() => abort.abort(), 15_000);
	try {
		let { calls } = await run(
			{},
			["--hang", "--activity", "--permission-activity"],
			(name, args) => {
				if (name === "renew_implementation_build" && args.progress === "Checking test results") {
					throw new ConnectorError("build-inactive", "build-inactive");
				}
				return {};
			},
			abort.signal,
		);
		expect(question).toHaveBeenCalledTimes(1);
		expect(
			calls.some(([name, args]) =>
				name === "renew_implementation_build" && args.progress === "Checking test results"
			),
		).toBe(true);
	} finally {
		clearTimeout(timer);
		question.mockRestore();
		if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
}, 20_000);

test("a run whose connection a restarted server forgot stops its agent and the connector", async () => {
	let root = await mkdtemp(join(tmpdir(), "chopin-forgotten-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-forgotten-state-"));
	let id = crypto.randomUUID();
	let offered = false;
	let restartedAt = 0;
	let server = chopin(name => {
		if (name === "wait_for_work") {
			if (offered) return new Promise(() => {});
			offered = true;
			return { id, kind: "implementation" };
		}
		if (name === "claim_implementation_build") {
			return {
				build: {
					id,
					repositoryId: "R_repo",
					checkout: { repository: "org/repo", commit: git(root, "rev-parse", "HEAD") },
				},
				runToken: "run-token",
			};
		}
		// The server restarts after the first heartbeat and forgets this connection's token.
		if (name === "renew_implementation_build") restartedAt ||= performance.now();
		return {};
	}, () => restartedAt > 0);
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		let stream = { isTTY: false, write: () => {} };
		let output = createOutput(stream, stream, {});
		let signal = new AbortController().signal;
		await expect(serveWork({
			connect: () => remote(server.url, "token"),
			signal,
			output,
			random: () => 0.01,
			run: (api, kind, claim) =>
				runWork(api, kind, claim, {
					sandbox: HOST_SANDBOX,
					checkouts: checkouts({ directory: state, registered: { "org/repo": root } }),
					directory: state,
					command: [
						process.execPath,
						new URL("./testing/fake-implementer.ts", import.meta.url).pathname,
						"--hang",
					],
					url: server.url,
					signal,
					output,
					github: request => testGitHubToken(request.folder),
					heartbeatMs: 20,
					random: () => 0.01,
					forgetMs: 300,
				}),
		})).rejects.toThrow("Chopin no longer recognizes this connection (it may have restarted).");
		expect(performance.now() - restartedAt).toBeLessThan(1500);
		expect(await processesIn(join(state, "runs", id))).toEqual([]);
	} finally {
		await server.stop();
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
});

/**
 * A machine whose own GitHub setup is all decoys, as design calls for: a HOME with gh logged in as
 * two other accounts, a credential helper, SSH rewrites, an identity and signing of its own, an SSH
 * key; GH_TOKEN, GITHUB_TOKEN and an SSH agent in the environment; and a `gh` and `ssh` first on
 * PATH that note it when anything reaches them other than through the launch's own gh
 * configuration. Restores everything on `restore`.
 */
async function decoyMachine(scratch: string) {
	let home = join(scratch, "home");
	let tripwire = join(scratch, "tripwire");
	await mkdir(join(home, ".config", "gh"), { recursive: true });
	await writeFile(
		join(home, ".config", "gh", "hosts.yml"),
		"github.com:\n    users:\n        decoy-active:\n            oauth_token: decoy-active-token\n"
			+ "        decoy-other:\n            oauth_token: decoy-other-token\n"
			+ "    oauth_token: decoy-active-token\n    user: decoy-active\n",
	);
	await mkdir(join(home, ".ssh"));
	await writeFile(join(home, ".ssh", "id_ed25519"), "decoy key\n", { mode: 0o600 });
	await writeFile(
		join(home, ".gitconfig"),
		[
			"[user]",
			"\tname = Decoy Person",
			"\temail = decoy@example.test",
			"[commit]",
			"\tgpgsign = true",
			"[gpg]",
			"\tprogram = /bin/false",
			"[credential]",
			`\thelper = "!f() { echo helper >> '${tripwire}'; echo password=decoy-helper; }; f"`,
			'[url "git@github.com:"]',
			"\tinsteadOf = https://github.com/",
			"\tpushInsteadOf = https://github.com/",
			"",
		].join("\n"),
	);
	let bin = join(scratch, "bin");
	await mkdir(bin);
	// gh as an agent runs it: a call through the launch's configuration records the token it holds
	// and its arguments; anything else is a call that reached the machine's own gh.
	await writeFile(
		join(bin, "gh"),
		`#!/bin/sh
if [ -n "$GH_TOKEN$GITHUB_TOKEN" ] || [ -z "$GH_CONFIG_DIR" ] || [ "$GH_CONFIG_DIR" = "${home}/.config/gh" ]; then
	echo "gh $*" >> '${tripwire}'; exit 1
fi
token=$(sed -n 's/^    oauth_token: "\\(.*\\)"$/\\1/p' "$GH_CONFIG_DIR/hosts.yml")
printf '%s\\n' "$token" "$@" > '${join(scratch, "gh")}'
`,
		{ mode: 0o755 },
	);
	await writeFile(join(bin, "ssh"), `#!/bin/sh\necho "ssh $*" >> '${tripwire}'\nexit 255\n`, {
		mode: 0o755,
	});
	let names = [
		"HOME",
		"PATH",
		"GH_TOKEN",
		"GITHUB_TOKEN",
		"SSH_AUTH_SOCK",
		"GIT_CONFIG_GLOBAL",
		"GIT_ASKPASS",
	] as const;
	let saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
	process.env.HOME = home;
	process.env.PATH = `${bin}:${process.env.PATH}`;
	process.env.GH_TOKEN = "decoy-env";
	process.env.GITHUB_TOKEN = "decoy-env";
	process.env.SSH_AUTH_SOCK = join(scratch, "agent.sock");
	process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
	process.env.GIT_ASKPASS = join(bin, "ssh");
	return {
		home,
		/** What reached the machine's own gh, credential helper or SSH, one line each. */
		tripped: async () => existsSync(tripwire) ? (await readFile(tripwire, "utf8")).trim() : "",
		restore() {
			for (let [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		},
	};
}

/** A Chopin that issues a GitHub App installation token for runs, and a token for its tools. */
function issuingChopin(token: string, answer?: () => Response) {
	let asked: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let { pathname } = new URL(request.url);
			if (pathname === "/api/connector/mcp-token") {
				return Response.json({ token: "chopin_mcp_run", expiresAt: Date.now() + 3_600_000 });
			}
			if (pathname !== "/api/connector/github-token") return new Response(null, { status: 404 });
			asked.push(await request.json());
			return answer?.() ?? Response.json({
				token,
				expiresAt: Date.now() + 3_600_000,
				kind: "installation",
				identity: BOT,
				starter: STARTER,
			});
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => server.stop(true) };
}

test.skipIf(process.platform === "win32")(
	"a build's agent reaches GitHub only with the token Chopin issued for it, commits as Chopin's App for the person who started it, and nothing of the machine's own GitHub setup is used",
	async () => {
		let token = `ghs_${"R".repeat(36)}`;
		let chopin = issuingChopin(token);
		let scratch = await mkdtemp(join(tmpdir(), "chopin-github-run-"));
		let machine = await decoyMachine(scratch);
		let seen = join(scratch, "github.json");
		process.env.CHOPIN_TEST_GITHUB = seen;
		let written = "";
		let capture = {
			write: (chunk: string | Uint8Array) => {
				written += String(chunk);
				return true;
			},
		};
		try {
			let { id, documentId } = await run({}, ["--github"], undefined, undefined, {
				url: chopin.url,
				machine: `chopin_m_${"M".repeat(43)}`,
				github: undefined,
				output: createOutput(capture, capture, {}),
			}, async ({ state }) => {
				// The tokens were the run's alone, and go with it.
				let runs = join(state, "runs");
				let left = await readdir(runs);
				for (let name of left.filter(name => name.endsWith(".tokens"))) {
					expect(await readdir(join(runs, name))).toEqual([]);
				}
			});
			expect(chopin.asked).toEqual([{
				repository: "org/repo",
				purpose: "run",
				run: id,
				document: documentId,
			}]);
			let github = JSON.parse(await readFile(seen, "utf8"));
			let bot = `${BOT.name} <${BOT.email}>`;
			expect(github).toEqual({
				GH_TOKEN: null,
				GITHUB_TOKEN: null,
				SSH_AUTH_SOCK: null,
				GIT_SSH_COMMAND: "false",
				starter: [STARTER.login, STARTER.name, STARTER.email],
				githubFile: token,
				mcpFile: "chopin_mcp_run",
				// Made as the App, and not signed, whatever the machine's Git configuration says.
				commit: `${bot}|${bot}|N`,
				credential: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n`,
				gh: 0,
				// The checkout's origin is an SSH address, and the machine rewrites https to SSH too:
				// the agent's fetches and pushes still go over https, where the token is used.
				fetch: "https://github.com/org/repo.git",
				push: "https://github.com/org/repo.git",
			});
			expect((await readFile(join(scratch, "gh"), "utf8")).split("\n")).toEqual([
				token,
				"pr",
				"create",
				"--draft",
				"--title",
				"Task one",
				"",
			]);
			expect(await machine.tripped()).toBe("");
			expect(written).not.toContain(token);
		} finally {
			machine.restore();
			delete process.env.CHOPIN_TEST_GITHUB;
			chopin.stop();
			await rm(scratch, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a run Chopin refuses a GitHub token never starts its agent, says why naming the repository, and never falls back to the machine's own login",
	async () => {
		for (let code of ["repository-forbidden", "app-cannot-push", "starter-cannot-push"]) {
			let chopin = issuingChopin(
				"unused",
				() => Response.json({ error: code, message: "refused" }, { status: 403 }),
			);
			let scratch = await mkdtemp(join(tmpdir(), "chopin-github-refused-"));
			let machine = await decoyMachine(scratch);
			let started = join(scratch, "started");
			let terminal = captured();
			try {
				let { id, calls } = await run({}, [], undefined, undefined, {
					url: chopin.url,
					machine: `chopin_m_${"M".repeat(43)}`,
					github: undefined,
					output: terminal.output,
					command: ["/bin/sh", "-c", `touch '${started}'`],
				});
				expect(existsSync(started)).toBe(false);
				let failed = calls.find(([name, args]) =>
					name === "report_implementation_build" && args.state === "failed"
				);
				expect(failed).toEqual(["report_implementation_build", {
					id,
					state: "failed",
					error: githubRefusal(code, "org/repo"),
				}]);
				expect(githubRefusal(code, "org/repo")).toContain("org/repo");
				expect(terminal.err()).toContain(githubRefusal(code, "org/repo"));
				expect(await machine.tripped()).toBe("");
			} finally {
				machine.restore();
				chopin.stop();
				await rm(scratch, { recursive: true, force: true });
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a prototype run in a registered checkout fetches its commit with the machine's token, for that fetch alone: the person's credential helper never runs and the agent is given no token",
	async () => {
		let token = `ghu_${"S".repeat(36)}`;
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/api/connector/github-token") {
					return new Response(null, { status: 404 });
				}
				expect(await request.json()).toMatchObject({ repository: "org/repo", purpose: "run" });
				return Response.json({ token, expiresAt: Date.now() + 8 * 3_600_000, identity: BOT });
			},
		});
		let scratch = await mkdtemp(join(tmpdir(), "chopin-spike-token-"));
		let state = join(scratch, "state");
		let real = Bun.which("git")!;
		let plain = (cwd: string, ...args: string[]) => {
			let result = spawnSync(real, [
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgsign=false",
				...args,
			], { cwd, encoding: "utf8" });
			if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
			return result.stdout.trim();
		};
		// The repository's private remote, which has a commit the person's checkout has not fetched.
		let upstream = join(scratch, "upstream");
		let root = join(scratch, "checkout");
		await mkdir(upstream);
		plain(upstream, "init", "-q", "-b", "main");
		await writeFile(join(upstream, "source.txt"), "one");
		plain(upstream, "add", ".");
		plain(upstream, "commit", "-qm", "one");
		plain(scratch, "clone", "-q", upstream, root);
		plain(root, "remote", "set-url", "origin", "git@github.com:org/repo.git");
		await writeFile(join(upstream, "source.txt"), "two");
		plain(upstream, "commit", "-qam", "two");
		let commit = plain(upstream, "rev-parse", "HEAD");
		expect(spawnSync(real, ["cat-file", "-e", commit], { cwd: root }).status).not.toBe(0);
		// A git that stands in for GitHub's private HTTPS remote: a fetch of origin succeeds only
		// when the credentials Git would send are the machine's token, as a 401 would otherwise
		// refuse it, and it records what it was shown.
		let bin = join(scratch, "bin");
		await mkdir(bin);
		let shown = join(scratch, "shown");
		await writeFile(
			join(bin, "git"),
			`#!/bin/sh
if [ "$1" = fetch ] && [ "$2" = origin ]; then
	filled=$(printf 'protocol=https\nhost=github.com\n\n' | "${real}" credential fill 2>/dev/null) || {
		echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2
		exit 128
	}
	printf '%s\n' "$filled" > "${shown}"
	case "$filled" in
		*"password=${token}"*) ;;
		*) echo "fatal: Authentication failed for 'https://github.com/org/repo.git/'" >&2; exit 128 ;;
	esac
	shift 2
	GIT_ALLOW_PROTOCOL=file exec "${real}" fetch "${upstream}" "$@"
fi
exec "${real}" "$@"
`,
			{ mode: 0o755 },
		);
		// The person's own credential helper, which a connector's git must never run.
		let helper = join(scratch, "helper-ran");
		let global = join(scratch, "gitconfig");
		await writeFile(
			global,
			`[credential]\n\thelper = "!f() { touch '${helper}'; echo username=person; echo password=theirs; }; f"\n`,
		);
		let seen = join(scratch, "agent");
		let saved = {
			GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
			PATH: process.env.PATH,
			GH_TOKEN: process.env.GH_TOKEN,
			GITHUB_TOKEN: process.env.GITHUB_TOKEN,
		};
		process.env.GIT_CONFIG_GLOBAL = global;
		process.env.PATH = `${bin}:${process.env.PATH}`;
		delete process.env.GH_TOKEN;
		delete process.env.GITHUB_TOKEN;
		let terminal = captured();
		let calls: string[] = [];
		let api = {
			call: async (name: string) => {
				calls.push(name);
				return {};
			},
		} as unknown as Awaited<ReturnType<typeof remote>>;
		try {
			await runWork(api, "experiment", {
				spike: true,
				passage: "We are not sure a CSS-only fade-in on the heading works without JavaScript.",
				generation: 1,
				runToken: "run-token",
				input: {
					id: crypto.randomUUID(),
					documentId: crypto.randomUUID(),
					brief: "Prototype the passage",
					source: { repositoryId: "R_repo", repository: "org/repo", commit },
					context: "",
					requester: "a",
					authorizer: "a",
				},
			}, {
				sandbox: HOST_SANDBOX,
				checkouts: checkouts({ directory: state, registered: { "org/repo": root } }),
				directory: state,
				// What the agent has when it starts: its environment, and the folder its tokens are in.
				command: [
					"/bin/sh",
					"-c",
					`{ printf 'GH_TOKEN=%s\\nGITHUB_TOKEN=%s\\n' "$GH_TOKEN" "$GITHUB_TOKEN"; `
					+ `printf 'tokens=%s\\n' "$(ls "$PWD.tokens" | tr '\\n' ' ')"; } > "$0"; exec "$1" "$2" --no-result`,
					seen,
					process.execPath,
					new URL("./testing/fake-agent.ts", import.meta.url).pathname,
				],
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				signal: new AbortController().signal,
				output: terminal.output,
			});
			expect(terminal.err()).toBe("");
			expect(calls.filter(name => name !== "renew_experiment")).toEqual(["complete_experiment"]);
			// The commit is in the person's checkout now, fetched with what Git was shown.
			expect(spawnSync(real, ["cat-file", "-e", commit], { cwd: root }).status).toBe(0);
			expect((await readFile(shown, "utf8")).split("\n")).toEqual(
				expect.arrayContaining(["username=x-access-token", `password=${token}`]),
			);
			expect(existsSync(helper)).toBe(false);
			// The agent never pushes and is given no token: not in its environment, nor on disk.
			expect(await readFile(seen, "utf8")).toBe("GH_TOKEN=\nGITHUB_TOKEN=\ntokens=\n");
		} finally {
			for (let [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await chopin.stop(true);
			await rm(scratch, { recursive: true, force: true });
		}
	},
);

test("a run Chopin hands no AI grant starts its agent on the owner's setup, as before", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-ai-none-"));
	let report = join(folder, "report.json");
	try {
		let asked: string[] = [];
		await run({}, [], undefined, undefined, {
			command: [process.execPath, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
			env: {
				AI_AGENT_REPORT: report,
				OPENAI_API_KEY: "sk-owner",
				ATOMIC_CODING_AGENT_DIR: "/owner",
			},
			ai: {
				launch: async run => void asked.push(run),
				end: async () => {},
			},
		});
		expect(asked).toEqual(["token"]);
		let { env } = JSON.parse(await readFile(report, "utf8"));
		expect(env.OPENAI_API_KEY).toBe("sk-owner");
		expect(env.ATOMIC_CODING_AGENT_DIR).toBe("/owner");
		expect(env.OPENAI_BASE_URL).toBeUndefined();
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run handed AI grants gives its agent stand-ins through the relay and its own state, and ends the launch", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-ai-granted-"));
	let report = join(folder, "report.json");
	let seen: Array<{ path: string; launch: string | null; authorization: string | null }> = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			seen.push({
				path: new URL(request.url).pathname,
				launch: request.headers.get("x-chopin-launch"),
				authorization: request.headers.get("authorization"),
			});
			return Response.json({ choices: [{ message: { content: "relayed" } }] });
		},
	});
	let ended: string[] = [];
	try {
		await run({}, [], undefined, undefined, {
			command: [process.execPath, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
			env: {
				AI_AGENT_REPORT: report,
				OPENAI_API_KEY: "sk-owner",
				ANTHROPIC_API_KEY: "sk-ant-owner",
			},
			ai: {
				launch: async () => ({
					launch: "chopin_launch_run",
					expiresAt: Date.now() + 60_000,
					providers: [{
						provider: "openai",
						baseUrl: `http://127.0.0.1:${chopin.port}/api/v1/ai/openai/v1`,
						placeholder: "chopin_ai_run",
						keyVariable: "OPENAI_API_KEY",
					}],
					withheld: [],
				}),
				end: async launch => void ended.push(launch),
			},
		});
		let { env, answer, state } = JSON.parse(await readFile(report, "utf8"));
		expect(answer).toMatchObject({
			status: 200,
			body: { choices: [{ message: { content: "relayed" } }] },
		});
		expect(seen).toEqual([{
			path: "/api/v1/ai/openai/v1/chat/completions",
			launch: "chopin_launch_run",
			authorization: "Bearer chopin_ai_run",
		}]);
		expect(env.OPENAI_API_KEY).toBe("chopin_ai_run");
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.ATOMIC_CODING_AGENT_DIR).toEndWith(".agent/atomic");
		expect(JSON.stringify({ env, state })).not.toContain("chopin_launch_run");
		expect(ended).toEqual(["chopin_launch_run"]);
	} finally {
		await chopin.stop(true);
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run on people's AI accounts keeps its agent's sessions in a login of its own to its repository's database, ended with it", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-run-store-"));
	let report = join(folder, "report.json");
	let adapter = join(folder, "adapter");
	await mkdir(adapter, { recursive: true });
	await writeFile(join(adapter, "postgres.js"), "export default {};\n");
	let database = `r_${"c".repeat(40)}`;
	let login = `${database}_00000000000000aa`;
	let asked: unknown[] = [];
	let ended: unknown[] = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path.startsWith("/api/v1/ai/")) {
				return Response.json({ choices: [{ message: { content: "relayed" } }] });
			}
			let body = await request.json();
			expect(request.headers.get("authorization")).toBe("Bearer chopin_m_token");
			if (path === "/api/connector/repository-store/end") {
				ended.push(body);
				return Response.json({ ended: true });
			}
			asked.push(body);
			return Response.json({
				url: `postgresql://${login}@db.example.com:5432/${database}?sslmode=verify-full`,
				password: "the-run-database-password",
				login,
				expiresAt: Date.now() + 3_600_000,
				validMs: 3_600_000,
			});
		},
	});
	// Named as Atomic's ACP command is, so the connector writes it Atomic's settings too.
	let atomic = join(folder, "atomic-acp");
	await writeFile(
		atomic,
		`#!/bin/sh\nexec ${process.execPath} ${
			new URL("./testing/ai-agent.ts", import.meta.url).pathname
		}\n`,
	);
	await chmod(atomic, 0o755);
	try {
		await run({}, [], undefined, undefined, {
			command: [atomic],
			env: { AI_AGENT_REPORT: report },
			agentStore: new AgentStore(
				{ url: "postgresql://m_1@db.example.com:5432/m_1", password: "the-machine-password" },
				adapter,
				{ url: `http://127.0.0.1:${chopin.port}`, machine: "chopin_m_token" },
			),
			ai: {
				launch: async () => ({
					launch: "chopin_launch_run",
					expiresAt: Date.now() + 60_000,
					providers: [{
						provider: "openai",
						baseUrl: `http://127.0.0.1:${chopin.port}/api/v1/ai/openai/v1`,
						placeholder: "chopin_ai_run",
						keyVariable: "OPENAI_API_KEY",
					}],
					withheld: [],
				}),
				end: async () => {},
			},
		});
		let { env, state } = JSON.parse(await readFile(report, "utf8")) as {
			env: Record<string, string>;
			state: Record<string, string>;
		};
		let settings = JSON.parse(state[join(env.ATOMIC_CODING_AGENT_DIR!, "settings.json")]!);
		// The run's own wait on a provider's rate limit is kept beside its sessions' database.
		expect(settings.retry).toEqual({ provider: { maxRetryDelayMs: 600_000 } });
		expect(settings.storage.options.url).toBe(
			`postgresql://${login}@db.example.com:5432/${database}?sslmode=verify-full`,
		);
		expect(state[settings.storage.secrets.password.file]).toBe("the-run-database-password");
		expect(JSON.stringify(state)).not.toContain("the-machine-password");
		expect(asked).toEqual([{ run: "token" }]);
		expect(ended).toEqual([{ login }]);
	} finally {
		await chopin.stop(true);
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run Chopin answers has no AI account to run on starts no agent, and ends in Chopin's words", async () => {
	let answers: Array<[string, () => Response]> = [
		[
			NO_AI_ACCOUNT_RUN,
			() => Response.json({ error: "no-ai-account", message: NO_AI_ACCOUNT_RUN }, { status: 409 }),
		],
		[
			AI_ACCOUNT_UNCHECKED_RUN,
			() =>
				Response.json({ error: "no-ai-account", message: AI_ACCOUNT_UNCHECKED_RUN }, {
					status: 409,
				}),
		],
		// A Chopin that hands out a launch with no provider at all says the same, in the same words.
		[
			NO_AI_ACCOUNT_RUN,
			() =>
				Response.json({
					providers: [],
					withheld: [{ provider: "github-copilot", reason: "no-copilot-access" }],
				}),
		],
		[
			AI_ACCOUNT_UNCHECKED_RUN,
			() =>
				Response.json({
					providers: [],
					withheld: [{ provider: "github-copilot", reason: "copilot-unavailable" }],
				}),
		],
	];
	for (let [words, answer] of answers) {
		let folder = await mkdtemp(join(tmpdir(), "chopin-ai-refused-"));
		let report = join(folder, "report.json");
		let chopin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
		let origin = `http://127.0.0.1:${chopin.port}`;
		try {
			let { calls } = await run({}, [], undefined, undefined, {
				command: [process.execPath, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
				env: { AI_AGENT_REPORT: report, OPENAI_API_KEY: "sk-owner" },
				ai: {
					launch: (run, signal) => machineAiLaunch(origin, "chopin_m_machine", run, signal),
					end: async () => {},
				},
			});
			expect(existsSync(report), words).toBe(false);
			expect(calls.filter(([name]) => name === "report_implementation_build"), words).toEqual([[
				"report_implementation_build",
				{ id: expect.any(String), state: "failed", error: words },
			]]);
		} finally {
			await chopin.stop(true);
			await rm(folder, { recursive: true, force: true });
		}
	}
});

test("a run whose AI launch can't be prepared now, or whose document ended first, starts no agent and says why", async () => {
	for (
		let [answer, error] of [
			[
				() => Response.json({ error: "unavailable" }, { status: 503 }),
				"Chopin couldn't give this run its AI models now. Start it again in a moment.",
			],
			[
				() =>
					Response.json({
						error: "launch-ended",
						message: "This run's document or machine ended before it could start.",
					}, { status: 409 }),
				// Chopin's own words stay on this machine's terminal: it is told only a sentence it writes.
				"Chopin couldn't give this run its AI models, so it didn't start.",
			],
		] as const
	) {
		let folder = await mkdtemp(join(tmpdir(), "chopin-ai-busy-"));
		let report = join(folder, "report.json");
		let chopin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
		let origin = `http://127.0.0.1:${chopin.port}`;
		try {
			let { calls } = await run({}, [], undefined, undefined, {
				command: [process.execPath, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
				env: { AI_AGENT_REPORT: report },
				ai: {
					launch: (run, signal) => machineAiLaunch(origin, "chopin_m_machine", run, signal),
					end: async () => {},
				},
			});
			expect(existsSync(report), error).toBe(false);
			expect(calls.filter(([name]) => name === "report_implementation_build"), error).toEqual([[
				"report_implementation_build",
				{ id: expect.any(String), state: "failed", error },
			]]);
		} finally {
			await chopin.stop(true);
			await rm(folder, { recursive: true, force: true });
		}
	}
});

test("an agent that reads no provider's variables lists each granted provider's models with only the base URL and key Chopin published together, Copilot included", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-ai-pairs-"));
	let report = join(folder, "report.json");
	// Named as Atomic's ACP command is, so the connector writes it a models.json too.
	let atomic = join(folder, "atomic-acp");
	await writeFile(
		atomic,
		`#!/bin/sh\nexec ${process.execPath} ${
			new URL("./testing/ai-agent.ts", import.meta.url).pathname
		}\n`,
	);
	await chmod(atomic, 0o755);
	let seen: Array<{ path: string; key: string | null; launch: string | null }> = [];
	let service = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let key = request.headers.get("x-api-key")
				?? request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
			seen.push({
				path: new URL(request.url).pathname,
				key,
				launch: request.headers.get("x-chopin-launch"),
			});
			let valid = key?.startsWith("chopin_ai_")
				&& request.headers.get("x-chopin-launch") === "chopin_launch_pairs";
			return valid
				? Response.json({ data: [{ id: "model" }] })
				: Response.json({ error: "refused" }, { status: 401 });
		},
	});
	let base = `http://127.0.0.1:${service.port}/api/v1/ai`;
	let grant = {
		"github-copilot": {
			provider: "github-copilot" as const,
			baseUrl: `${base}/github-copilot`,
			placeholder: "chopin_ai_copilot",
			keyVariable: "COPILOT_GITHUB_TOKEN",
		},
		anthropic: {
			provider: "anthropic" as const,
			baseUrl: `${base}/anthropic`,
			placeholder: "chopin_ai_anthropic",
			keyVariable: "ANTHROPIC_API_KEY",
		},
	};
	try {
		for (
			let [name, command, providers] of [
				["generic, Copilot only", [process.execPath], [grant["github-copilot"]]],
				["generic, with Anthropic", [process.execPath], [grant["github-copilot"], grant.anthropic]],
				["Atomic", [atomic], [grant["github-copilot"], grant.anthropic]],
			] as const
		) {
			seen.length = 0;
			let list = providers.map(value => value.provider).join(",");
			await run({}, [], undefined, undefined, {
				command: command.length === 1 && command[0] === atomic
					? [atomic]
					: [...command, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
				env: { AI_AGENT_REPORT: report, AI_AGENT_LIST: list },
				ai: {
					launch: async () => ({
						launch: "chopin_launch_pairs",
						expiresAt: Date.now() + 60_000,
						providers: [...providers],
						withheld: [],
					}),
					end: async () => {},
				},
			});
			let { listed, env } = JSON.parse(await readFile(report, "utf8"));
			for (let provider of providers) {
				expect(listed[provider.provider], `${name}: ${provider.provider}`).toEqual({
					status: 200,
					body: { data: [{ id: "model" }] },
				});
			}
			expect(seen.map(value => value.path).toSorted(), name).toEqual(
				providers.map(value =>
					value.provider === "anthropic"
						? "/api/v1/ai/anthropic/v1/models"
						: "/api/v1/ai/github-copilot/models"
				).toSorted(),
			);
			expect(seen.every(value => value.launch === "chopin_launch_pairs"), name).toBe(true);
			// The launch's own credential stays in the relay: never in what the agent was given.
			expect(JSON.stringify(env), name).not.toContain("chopin_launch_pairs");
			await rm(report, { force: true });
		}
	} finally {
		await service.stop(true);
		await rm(folder, { recursive: true, force: true });
	}
});

test(
	"a long build keeps pushing, calling its model and Chopin's tools across many renewals of every credential it holds",
	async () => {
		let folder = await mkdtemp(join(tmpdir(), "chopin-long-build-"));
		let report = join(folder, "report.json");
		/** How long each credential Chopin hands out lasts: a few of the agent's rounds. */
		let life = 600;
		let issued = { github: new Map<string, number>(), mcp: new Map<string, number>() };
		let launches = new Map<string, { expiresAt: number; placeholder: string; ended: boolean }>();
		let counts = { github: 0, mcp: 0, launch: 0 };
		let revocation = ended("GitHub tokens weren't revoked");
		let launchEnds = ended("AI launches weren't ended");
		let origin = "";
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let { pathname } = new URL(request.url);
				let good = (map: Map<string, number>, value: string) => (map.get(value) ?? 0) > Date.now();
				if (pathname === "/api/connector/github-token") {
					let token = `ghs_${String(++counts.github).padStart(36, "0")}`;
					issued.github.set(token, Date.now() + life);
					return Response.json({
						token,
						expiresAt: issued.github.get(token),
						kind: "installation",
						permissions: { contents: "write", pull_requests: "write", metadata: "read" },
						identity: BOT,
						starter: STARTER,
					});
				}
				if (pathname === "/api/connector/mcp-token") {
					let token = `chopin_mcp_${++counts.mcp}`;
					issued.mcp.set(token, Date.now() + life);
					return Response.json({ token, expiresAt: issued.mcp.get(token) });
				}
				if (pathname === "/api/connector/ai-launch") {
					let n = ++counts.launch;
					let launch = {
						expiresAt: Date.now() + life,
						placeholder: `chopin_ai_${n}`,
						ended: false,
					};
					launches.set(`launch_${n}`, launch);
					return Response.json({
						launch: `launch_${n}`,
						expiresAt: launch.expiresAt,
						providers: [{
							provider: "openai",
							baseUrl: `${origin}/api/v1/ai/openai/v1`,
							placeholder: launch.placeholder,
							keyVariable: "OPENAI_API_KEY",
						}],
						withheld: [],
					});
				}
				if (pathname === "/api/connector/ai-launch/end") {
					let { launch } = await request.json() as { launch: string };
					let held = launches.get(launch);
					if (held) {
						held.ended = true;
						launchEnds.add(launch);
					}
					return Response.json({ ended: !!held });
				}
				if (pathname === "/api/v1/ai/openai/v1/chat/completions") {
					let held = launches.get(request.headers.get("x-chopin-launch") ?? "");
					let live = held && !held.ended && held.expiresAt > Date.now()
						&& request.headers.get("authorization") === `Bearer ${held.placeholder}`;
					return live
						? Response.json({ choices: [{ message: { content: "ok" } }] })
						: Response.json({ error: { type: "chopin_proxy", code: "launch-ended" } }, {
							status: 401,
						});
				}
				if (pathname === "/push") {
					let token = (request.headers.get("authorization") ?? "").replace(/^token /, "");
					return new Response(null, { status: good(issued.github, token) ? 200 : 401 });
				}
				if (pathname === "/tools") {
					let token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
					return new Response(null, { status: good(issued.mcp, token) ? 200 : 401 });
				}
				return new Response(null, { status: 404 });
			},
		});
		origin = `http://127.0.0.1:${chopin.port}`;
		try {
			let { calls } = await run({}, [], undefined, undefined, {
				command: [
					process.execPath,
					new URL("./testing/long-build-agent.ts", import.meta.url).pathname,
				],
				env: {
					LONG_BUILD_REPORT: report,
					LONG_BUILD_CHECK: origin,
					LONG_BUILD_ROUNDS: "25",
					LONG_BUILD_EVERY: "100",
				},
				url: origin,
				machine: "chopin_m_machine",
				github: undefined,
				revokeGitHub: async token => revocation.add(token),
				renewFloorMs: 0,
				ai: {
					launch: (runToken, signal) =>
						machineAiLaunch(origin, "chopin_m_machine", runToken, signal),
					end: async launch => {
						await fetch(`${origin}/api/connector/ai-launch/end`, {
							method: "POST",
							body: JSON.stringify({ launch }),
						});
					},
				},
			});
			let rounds = JSON.parse(await readFile(report, "utf8")) as Array<Record<string, number>>;
			// Every round of a build that outlived each credential several times over succeeded.
			expect(rounds).toHaveLength(25);
			expect(
				rounds.filter(round => round.push !== 200 || round.model !== 200 || round.tools !== 200),
			)
				.toEqual([]);
			expect(counts.github).toBeGreaterThanOrEqual(4);
			expect(counts.mcp).toBeGreaterThanOrEqual(4);
			expect(counts.launch).toBeGreaterThanOrEqual(4);
			expect(calls.filter(([name]) => name === "report_implementation_build").at(-1)?.[1])
				.toMatchObject({ state: "stopped" });
			// Every GitHub token Chopin minted for the build that is still valid is revoked, and every AI
			// launch it handed out is ended: those a renewal on its way as the build ended brought back
			// too, which nothing waits for. Nothing is renewed after.
			let valid = [...issued.github].filter(([, expiresAt]) => expiresAt > Date.now() + 100);
			await revocation.of(valid.map(([token]) => token));
			await launchEnds.of([...launches.keys()]);
			let after = { ...counts };
			await Bun.sleep(life * 2);
			expect(counts).toEqual(after);
		} finally {
			await chopin.stop(true);
			await rm(folder, { recursive: true, force: true });
		}
	},
	30_000,
);

test(
	"a build stopped while its AI launch is being renewed ends the launch Chopin hands out then, without waiting for it",
	async () => {
		let controller = new AbortController();
		let renewing = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let ends = ended("AI launches weren't ended");
		let launch = (n: number) => ({
			launch: `chopin_launch_${n}`,
			// Renewed halfway through its life.
			expiresAt: Date.now() + 600,
			providers: [{
				provider: "openai" as const,
				baseUrl: "http://127.0.0.1:1/api/v1/ai/openai/v1",
				placeholder: `chopin_ai_${n}`,
				keyVariable: "OPENAI_API_KEY",
			}],
			withheld: [],
		});
		let asked = 0;
		let running = run({}, ["--hang"], () => ({}), controller.signal, {
			renewFloorMs: 0,
			ai: {
				launch: async (_run, signal) => {
					if (asked++ === 0) return launch(0);
					// Chopin hands the renewal's launch out at once, and is slow to send it; an abort drops
					// the answer, as fetch does.
					renewing.resolve();
					await Promise.race([
						answer.promise,
						new Promise((_, reject) =>
							signal.addEventListener("abort", () => reject(signal.reason))
						),
					]);
					return launch(1);
				},
				end: async value => ends.add(value),
			},
		});
		try {
			await renewing.promise;
			controller.abort();
			// The build stops while Chopin has yet to answer, and the launch it held is ended.
			let { id, calls } = await running;
			expect(calls.at(-1)).toEqual(["report_implementation_build", {
				id,
				state: "failed",
				error: STOPPED,
			}]);
			await ends.of(["chopin_launch_0"]);
			// Chopin's answer comes after: the launch in it is ended too.
			answer.resolve();
			await ends.of(["chopin_launch_1"]);
		} finally {
			answer.resolve();
		}
	},
	30_000,
);

test("a build whose agent has exited renews no credential and sends no heartbeat while its last report waits for Chopin", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-exited-"));
	let log: string[] = [];
	let attempts = 0;
	await run(
		{},
		[],
		(name, args) => {
			if (name === "renew_implementation_build") log.push("heartbeat");
			if (name === "report_implementation_build" && args.state === "stopped") {
				log.push("report");
				// Chopin is out of reach for the agent's last report, for a while.
				if (++attempts <= 5) throw unreachable();
			}
			return {};
		},
		undefined,
		{
			command: [process.execPath, new URL("./testing/ai-agent.ts", import.meta.url).pathname],
			env: { AI_AGENT_REPORT: join(folder, "report.json") },
			random: () => 0.01,
			github: async request => {
				let token = await testGitHubToken(request.folder);
				return {
					...token,
					stop: async () => {
						log.push("github stopped");
						await token.stop();
					},
				};
			},
			ai: {
				// Each launch lasts a fifth of a second, so it is due for renewal while the report waits.
				launch: async () => {
					log.push("launch");
					return {
						launch: `chopin_launch_${log.length}`,
						expiresAt: Date.now() + 200,
						providers: [{
							provider: "openai",
							baseUrl: "http://127.0.0.1:1/api/v1/ai/openai/v1",
							placeholder: "chopin_ai_run",
							keyVariable: "OPENAI_API_KEY",
						}],
						withheld: [],
					};
				},
				end: async () => void log.push("launch ended"),
			},
			renewFloorMs: 0,
		},
	).finally(() => rm(folder, { recursive: true, force: true }));
	expect(attempts).toBe(6);
	// Every credential was given up as the agent exited, before its report landed, and nothing was
	// renewed and no heartbeat sent from when it was first sent.
	let landed = log.lastIndexOf("report");
	expect(log.slice(0, landed)).toContain("github stopped");
	expect(log.slice(0, landed)).toContain("launch ended");
	expect(log.slice(log.indexOf("report")).filter(item => item === "launch" || item === "heartbeat"))
		.toEqual([]);
});

test("a permission question too long for the terminal shows its head, says how much more there is, and names a file of the owner's alone that holds all of it", async () => {
	let descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	let question = spyOn(Permission, "ask").mockResolvedValue("1");
	let terminal = captured();
	let abort = new AbortController();
	try {
		// What the file holds as the person is asked, while the run that wrote it goes on.
		let kept: { file: string; mode: number; folder: number; whole: string } | undefined;
		let asked = new Promise<void>(resolve =>
			question.mockImplementation(async () => {
				let file = terminal.out().match(/is in (\S+\.txt): read it before you answer/)?.[1] ?? "";
				kept = {
					file,
					mode: (await stat(file)).mode & 0o777,
					folder: (await stat(dirname(file))).mode & 0o777,
					whole: await readFile(file, "utf8"),
				};
				resolve();
				return "1";
			})
		);
		let running = run(
			{},
			["--hang", "--activity", "--permission-flood"],
			() => ({}),
			abort.signal,
			{
				output: terminal.output,
			},
		);
		await asked;
		abort.abort();
		await running;
		let shown = terminal.out();
		let prompt = shown.slice(shown.indexOf("  Allow execute: a long script?"));
		let all = prompt.split("\n");
		let lines = all.slice(0, all.findIndex(line => line.startsWith("  … ")) + 1);
		expect(lines).toHaveLength(100);
		expect(lines[0]).toBe("  Allow execute: a long script?");
		expect(lines[1]).toBe("    $ echo step 0");
		let more = lines.at(-1)!.match(
			/^  … 204 more lines not shown\. All of what the agent asks is in (\S+\.txt): read it before you answer\.$/,
		);
		expect(more, lines.at(-1)).not.toBeNull();
		expect(kept?.file).toBe(more![1]!);
		expect(kept?.file).toEndWith(".permissions/1.txt");
		expect(kept?.mode).toBe(0o600);
		expect(kept?.folder).toBe(0o700);
		expect(kept?.whole).toContain("  echo step 299\n  rm -rf ~/precious\n1. Allow once\n");
		expect(kept?.whole).not.toContain("\x1b");
	} finally {
		abort.abort();
		question.mockRestore();
		if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
});

test("a permission question shows the command and its options as the agent's own output is: the run's secrets masked, even split by an escape, and no escape left", async () => {
	let secret = "deploy-secret-value-1234";
	let descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	let question = spyOn(Permission, "ask").mockResolvedValue("1");
	let terminal = captured();
	let abort = new AbortController();
	try {
		let asked = new Promise<void>(resolve =>
			question.mockImplementation(async () => (resolve(), "1"))
		);
		let running = run(
			{},
			["--hang", "--activity", "--permission-secret"],
			() => ({}),
			abort.signal,
			{
				output: terminal.output,
				env: { DEPLOY_KEY: secret },
			},
		);
		await asked;
		abort.abort();
		await running;
		let shown = terminal.out() + terminal.err();
		expect(shown).toContain("$ deploy --key [redacted]");
		expect(shown).toContain("1. Allow deploy --key [redacted]");
		expect(shown).not.toContain(secret);
		expect(shown).not.toContain("\x1b");
		expect(shown).not.toContain("\x07");
	} finally {
		abort.abort();
		question.mockRestore();
		if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
});
