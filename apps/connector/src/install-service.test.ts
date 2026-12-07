import { afterAll, expect, test } from "bun:test";
import { hostRecipes, hostSandbox, SUPPORTED_HOST } from "./testing/host-sandbox";
import { machineRecipes } from "./machine-sandbox";
import { lstatSync, mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readConfig } from "./config";
import { shellWord } from "./images";
import { connect, type Injected } from "./main";
import type { StateAccess } from "./machine";
import type { Reach } from "./windows-acl";
import type { Outcome, ServiceHost } from "./service";

/**
 * `chopin connect`, with `--install-service` or serving work, in this process, against a fake
 * Chopin, with a service manager runner that records every call instead of running systemctl or
 * loginctl.
 */
let scratch = await mkdtemp(join(tmpdir(), "chopin-install-service-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const POOL_KEY = `chopin_pk_${"K".repeat(43)}`;

async function setup(
	answer: (line: string) => Partial<Outcome> | undefined,
	{ paired = true } = {},
) {
	let tools: string[] = [];
	let requests: string[] = [];
	/** Whether each sandbox opened, the connect's and the service check's, prunes its launches. */
	let pruning: Array<boolean | undefined> = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/api/connector/pairings") {
				let { key, pool } = await request.json() as { key?: string; pool?: boolean };
				return pool === true && key === POOL_KEY
					? Response.json({ token: `chopin_m_${"M".repeat(43)}` })
					: Response.json({ error: "pool-key-invalid" }, { status: 403 });
			}
			if (path === "/api/connector/connections") return Response.json({ token: "connection" });
			if (path !== "/connector/mcp") return new Response(null, { status: 404 });
			let server = new Server({ name: "fake-chopin", version: "1" }, {
				capabilities: { tools: {} },
			});
			server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
			server.setRequestHandler(CallToolRequestSchema, async call => {
				tools.push(call.params.name);
				if (call.params.name === "wait_for_work") await Bun.sleep(2000);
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
	let url = `http://127.0.0.1:${chopin.port}`;
	let home = await realpath(await mkdtemp(join(scratch, "home-")));
	let directory = join(home, "state");
	await mkdir(directory, { recursive: true });
	if (paired) {
		await writeFile(
			join(directory, "machine.json"),
			JSON.stringify({
				servers: { [url]: { token: `chopin_m_${"M".repeat(43)}`, label: "box", pool: true } },
			}),
		);
	}
	let bin = join(home, "bin");
	await mkdir(bin);
	// An agent that answers ACP initialize, as install's check needs.
	let fake = join(import.meta.dir, "testing", "fake-agent.ts");
	await writeFile(
		join(bin, "agent"),
		`#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(fake)}\n`,
		{
			mode: 0o755,
		},
	);
	/** A pool machine's connect: the one size it was made for, and no checkout. */
	let pool = ["--capability", "size:8", "--install-service"];
	let calls: string[] = [];
	let host: ServiceHost = {
		platform: "linux",
		home,
		user: "ada",
		env: { PATH: `${bin}:/usr/bin:/bin` },
		async run(command, args) {
			let line = [command, ...args].join(" ");
			calls.push(line);
			return { code: 0, stdout: "", stderr: "", ...answer(line) };
		},
		sleep: async () => {},
	};
	let saved = {
		CHOPIN_HOME: process.env.CHOPIN_HOME,
		CHOPIN_URL: process.env.CHOPIN_URL,
		PATH: process.env.PATH,
	};
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = url;
	// This shell finds the agent too, as connect checks before it pairs.
	process.env.PATH = `${bin}:${process.env.PATH}`;
	return {
		calls,
		tools,
		requests,
		pruning,
		home,
		directory,
		bin,
		run: (...flags: string[]) =>
			connect([...pool, ...flags, "--", "agent", "--acp"], {
				host,
				executable: "/opt/chopin/bin/chopin",
				support: SUPPORTED_HOST,
				recipes: hostRecipes,
				openSandbox: async options => {
					pruning.push(options.prune);
					return hostSandbox();
				},
			}),
		/** As `run`, with the real recipes and `openSandbox` making its sandboxes. */
		runWith: (openSandbox: NonNullable<Injected["openSandbox"]>, ...flags: string[]) =>
			connect([...pool, ...flags, "--", "agent", "--acp"], {
				host,
				executable: "/opt/chopin/bin/chopin",
				support: SUPPORTED_HOST,
				recipes: machineRecipes,
				openSandbox,
			}),
		/**
		 * A pool machine's connect that serves work until it stops, with what `injected` stands in
		 * for besides its service manager.
		 */
		serve: (injected: Omit<Injected, "host"> = {}) =>
			connect(["--capability", "size:8", "--", "agent", "--acp"], {
				executable: "/opt/chopin/bin/chopin",
				support: SUPPORTED_HOST,
				recipes: hostRecipes,
				openSandbox: async () => hostSandbox(),
				...injected,
				host,
			}),
		/** Until the connect asks Chopin for work. */
		async waiting() {
			for (let tries = 0; !tools.includes("wait_for_work"); tries++) {
				if (tries === 500) throw new Error("connect never asked Chopin for work");
				await Bun.sleep(20);
			}
		},
		/** As `run`, with `agent` as the ACP command instead. */
		runAgent: (...agent: string[]) =>
			connect([...pool, "--", ...agent], {
				host,
				executable: "/opt/chopin/bin/chopin",
				support: SUPPORTED_HOST,
				recipes: hostRecipes,
				openSandbox: async options => {
					pruning.push(options.prune);
					return hostSandbox();
				},
			}),
		async [Symbol.asyncDispose]() {
			for (let [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			delete process.env.CHOPIN_POOL_KEY;
			await chopin.stop(true);
		},
	};
}

function systemd(line: string): Partial<Outcome> | undefined {
	if (line.startsWith("loginctl show-user")) return { stdout: "yes\n" };
	if (line.startsWith("systemctl --user is-active")) return { code: 3, stdout: "inactive\n" };
	return undefined;
}

test.skipIf(process.platform === "win32")(
	"connect --install-service connects, saves, leaves asking for no work, then installs the service",
	async () => {
		await using machine = await setup(systemd);
		await machine.run();
		// Work it took would lease the machine for a launch it then left: the service asks for it.
		expect(machine.tools).toEqual(["disconnect_workspace"]);
		expect(machine.calls).toContain("systemctl --user enable --now chopin.service");
		let config = await readConfig(machine.directory);
		expect(config.service?.settings?.command).toEqual([join(machine.bin, "agent"), "--acp"]);
		expect(config.service?.executable).toBe("/opt/chopin/bin/chopin");
		// Its own connection let go of the checkout before the service took it.
		expect((await readdir(machine.directory)).filter(name => name.endsWith(".lock"))).toEqual([]);
		// The connect, which held the base dir, pruned what launches left; the service's check, beside
		// a service that may be running launches, removed nothing.
		expect(machine.pruning).toEqual([undefined, false]);
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"connect --install-service pairs with a key from the environment and writes it nowhere",
	async () => {
		await using machine = await setup(systemd, { paired: false });
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		await machine.run();
		expect(machine.calls).toContain("systemctl --user enable --now chopin.service");
		// Neither the agent the service starts nor anything after inherits it.
		expect(process.env.CHOPIN_POOL_KEY).toBeUndefined();
		let written = await Array.fromAsync(
			new Bun.Glob("**/*").scan({ cwd: machine.home, dot: true, onlyFiles: true }),
		);
		// The service definition, config.json, machine.json and the log are all under this home.
		expect(written).toContain(".config/systemd/user/chopin.service");
		for (let file of written) {
			let text = await Bun.file(join(machine.home, file)).text();
			expect(text, file).not.toContain(POOL_KEY);
		}
		expect(machine.calls.join("\n")).not.toContain(POOL_KEY);
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"connect --install-service ends with install's refusals, and keeps what connect saved",
	async () => {
		await using machine = await setup(line =>
			line.startsWith("systemctl --user show")
				? { code: 1, stderr: "Failed to connect to bus" }
				: systemd(line)
		);
		// An agent that can't start headless: the check refuses it, saying what to run once it starts.
		let fake = await Bun.file(join(machine.bin, "agent")).text();
		await writeFile(join(machine.bin, "agent"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
		let checked = await machine.run().catch(error => error);
		expect(checked.message).toContain("agent didn't answer ACP initialize");
		expect(checked.message).toContain("(exit 127)");
		expect(checked.message).toContain("then run chopin connect --install-service again");
		// One that starts gets as far as the service manager.
		await writeFile(join(machine.bin, "agent"), fake, { mode: 0o755 });
		let error = await machine.run().catch(error => error);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toContain("can't reach your systemd user manager");
		expect(error.message).toContain("Nothing was installed.");
		let config = await readConfig(machine.directory);
		expect(config.connect?.command).toEqual([join(machine.bin, "agent"), "--acp"]);
		expect(config.service).toBeUndefined();
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"connect --install-service checks the agent starts before it spends a pairing key",
	async () => {
		await using machine = await setup(systemd, { paired: false });
		// Signed out or broken: it never answers ACP initialize.
		await writeFile(join(machine.bin, "agent"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		let refused = await machine.run().catch(error => error);
		expect(refused.message).toContain("agent didn't answer ACP initialize (exit 3)");
		expect(refused.message).toContain("so nothing was paired");
		expect(machine.requests).toEqual([]);
		expect(machine.calls).toEqual([]);
		// Fixed, the same key pairs.
		await writeFile(
			join(machine.bin, "agent"),
			`#!/bin/sh\nexec ${shellWord(process.execPath)} ${
				shellWord(join(import.meta.dir, "testing", "fake-agent.ts"))
			}\n`,
			{ mode: 0o755 },
		);
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		await machine.run();
		expect(machine.requests[0]).toBe("/api/connector/pairings");
		expect(machine.calls).toContain("systemctl --user enable --now chopin.service");
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a known agent that won't start in its sandbox says so, before the key is spent",
	async () => {
		await using machine = await setup(systemd, { paired: false });
		await writeFile(
			join(machine.bin, "copilot"),
			"#!/bin/sh\necho 'Error: not logged in' >&2\nexit 1\n",
			{ mode: 0o755 },
		);
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		let refused = await machine.runAgent("copilot", "--acp").catch(error => error);
		expect(refused.message).toContain(
			"copilot didn't answer ACP initialize (exit 1: Error: not logged in)",
		);
		expect(refused.message).toContain("Check that it starts in its sandbox");
		expect(machine.requests).toEqual([]);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"an agent its sandbox couldn't start says MXC's whole error, before the key is spent",
	async () => {
		await using machine = await setup(systemd, { paired: false });
		// What wxc-exec prints, and exits with, when Windows can't start the agent in its session.
		let remediation = `Check that the agent user can read and run the program. ${
			"Then try again. ".repeat(12)
		}`.trim();
		let envelope = join(machine.bin, "mxc-error.json");
		await writeFile(
			envelope,
			JSON.stringify({
				error: {
					code: "backend_error",
					message: "Failed to launch the process in the isolated session.",
					operation: "IsoSessionOps.RunProcessWithOptionsAsync",
					nativeCode: "0x8007065f",
					remediation,
				},
			}),
		);
		await writeFile(join(machine.bin, "agent"), `#!/bin/sh\ncat ${envelope} >&2\nexit 255\n`, {
			mode: 0o755,
		});
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		let refused = await machine.run().catch(error => error);
		expect(refused.message).toContain(
			`agent didn't answer ACP initialize (exit 255: Failed to launch the process in the isolated session. (IsoSessionOps.RunProcessWithOptionsAsync: 0x8007065f, Win32 error 1631 ERROR_CREATE_FAILED) ${remediation}), so nothing was paired.`,
		);
		expect(machine.requests).toEqual([]);
	},
	30_000,
);

/**
 * The sandboxes of a connect whose tools a stand-in builds as each opens: what each opening was
 * asked to build, by install commands, with whether Chopin had heard of the machine yet. An opening
 * asked for an install in `failing` fails with the build's words.
 */
function toolsBy(requests: string[], failing: Record<string, string> = {}) {
	let builds: Array<{ installs: string[][]; connected: boolean }> = [];
	let openSandbox: NonNullable<Injected["openSandbox"]> = async options => {
		let installs = [...options.recipes.values()].map(recipe => recipe.install);
		builds.push({ installs, connected: requests.includes("/api/connector/connections") });
		let failure = installs.map(install => failing[install.join("\n")]).find(Boolean);
		if (failure) throw new Error(failure);
		return hostSandbox();
	};
	return { builds, openSandbox };
}

test.skipIf(process.platform === "win32")(
	"connect with a Planner command builds the agent's and the Planner's tools before Chopin hears of the machine, and the service's check builds them again",
	async () => {
		await using machine = await setup(systemd);
		let tools = toolsBy(machine.requests);
		await machine.runWith(
			tools.openSandbox,
			"--install",
			"npm install -g agent",
			"--planner-command",
			"my-planner",
			"--planner-install",
			"npm install -g my-planner",
		);
		expect(tools.builds[0]).toEqual({
			installs: [["npm install -g agent"], ["npm install -g my-planner"]],
			connected: false,
		});
		// The service's check opens on the same tools before it installs.
		expect(tools.builds.map(build => build.installs)).toEqual([
			[["npm install -g agent"], ["npm install -g my-planner"]],
			[["npm install -g agent"], ["npm install -g my-planner"]],
		]);
		expect(machine.requests).toContain("/api/connector/connections");
		expect(machine.calls).toContain("systemctl --user enable --now chopin.service");
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner's tools that don't build fail connect with the build's words, and nothing connects or is installed",
	async () => {
		await using machine = await setup(systemd);
		let tools = toolsBy(machine.requests, {
			"npm install -g my-planner":
				"Couldn't build my-planner's tools (exit 1):\nnpm error 404 'my-planner' is not in this registry.",
		});
		let failed = await machine.runWith(
			tools.openSandbox,
			"--install",
			"npm install -g agent",
			"--planner-command",
			"my-planner",
			"--planner-install",
			"npm install -g my-planner",
		).catch(error => error);
		expect(failed.message).toBe(
			"Couldn't build my-planner's tools (exit 1):\nnpm error 404 'my-planner' is not in this registry.",
		);
		expect(machine.requests).not.toContain("/api/connector/connections");
		expect(machine.calls).toEqual([]);
		expect((await readConfig(machine.directory)).connect).toBeUndefined();
	},
	20_000,
);

/** The process's listeners for what `connect` listens to while it serves. */
function listening() {
	return {
		SIGINT: process.listeners("SIGINT"),
		SIGTERM: process.listeners("SIGTERM"),
		uncaughtException: process.listeners("uncaughtException"),
		unhandledRejection: process.listeners("unhandledRejection"),
	};
}

/**
 * Whether `serving` ended within 10 s, and how. A stop that doesn't end it would leave it serving
 * past the test.
 */
function ended(serving: Promise<void>) {
	return Promise.race([
		serving.then(() => "returned", (error: unknown) => error),
		Bun.sleep(10_000).then(() => "still serving"),
	]);
}

/**
 * The listeners `connect` adds on `SIGINT` while it serves (`serving`), and once it ended, those of
 * them still there and how many it added after them: once a stop began, a second Ctrl-C that ends
 * chopin at once, which stays until its process ends. Its own are gone by then.
 */
function onSigint(before: ReturnType<typeof listening>) {
	let serving = process.listeners("SIGINT").filter(listener => !before.SIGINT.includes(listener));
	return {
		serving,
		/** Its own still there and what a stop added since it served, both then taken away. */
		after() {
			let now = process.listeners("SIGINT");
			let left = serving.filter(listener => now.includes(listener));
			let added = now.filter(listener =>
				!before.SIGINT.includes(listener) && !serving.includes(listener)
			);
			// Both go, so a listener left behind fails this test alone, never ends the next one's run.
			for (let listener of [...left, ...added]) process.removeListener("SIGINT", listener);
			return { left, added: added.length };
		},
	};
}

for (
	let [signal, as] of [["SIGTERM", "its service stopping or restarting"], [
		"SIGINT",
		"a Ctrl-C",
	]] as const
) {
	test.skipIf(process.platform === "win32")(
		`connect stops serving on ${signal}, as ${as} sends it, tells Chopin, and leaves nothing listening`,
		async () => {
			await using machine = await setup(systemd);
			let before = listening();
			let serving = machine.serve();
			let sigint: ReturnType<typeof onSigint> | undefined;
			try {
				await machine.waiting();
				sigint = onSigint(before);
				expect(sigint.serving).toHaveLength(1);
				process.emit(signal);
				let end = await ended(serving);
				// Its own Ctrl-C listener is gone: what stays is the second Ctrl-C's alone.
				expect(sigint.after()).toEqual({ left: [], added: 1 });
				expect(end).toBe("returned");
				expect(machine.tools.at(-1)).toBe("disconnect_workspace");
				expect(listening()).toEqual(before);
			} finally {
				(sigint ?? onSigint(before)).after();
			}
		},
		20_000,
	);
}

test.skipIf(process.platform === "win32")(
	"a failure nothing caught stops connect as a stop does, telling Chopin, and then is what connect throws",
	async () => {
		await using machine = await setup(systemd);
		let before = listening();
		let serving = machine.serve();
		let sigint: ReturnType<typeof onSigint> | undefined;
		try {
			await machine.waiting();
			sigint = onSigint(before);
			let failure = new Error("a timer's callback failed");
			process.emit("unhandledRejection", failure, Promise.resolve());
			let end = await ended(serving);
			expect(sigint.after()).toEqual({ left: [], added: 0 });
			expect(end).toBe(failure);
			expect(machine.tools.at(-1)).toBe("disconnect_workspace");
			expect(listening()).toEqual(before);
		} finally {
			(sigint ?? onSigint(before)).after();
		}
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"connect stops serving once another account could change its state folder, telling Chopin, and says why",
	async () => {
		await using machine = await setup(systemd);
		let before = listening();
		let opened = false;
		let serving = machine.serve({ state: trusting(() => opened ? "write" : "none") });
		let sigint: ReturnType<typeof onSigint> | undefined;
		try {
			await machine.waiting();
			sigint = onSigint(before);
			// Others are let in once it serves; its next check of the folder, within 5 s, finds it.
			opened = true;
			let end = await Promise.race([
				serving.then(() => "returned", (error: unknown) => error),
				Bun.sleep(15_000).then(() => "still serving"),
			]);
			expect(end).toBeInstanceOf(Error);
			expect((end as Error).message).toStartWith(
				`Other Windows accounts could change ${machine.directory}`,
			);
			expect(sigint.after()).toEqual({ left: [], added: 0 });
			expect(machine.tools.at(-1)).toBe("disconnect_workspace");
			expect(listening()).toEqual(before);
		} finally {
			(sigint ?? onSigint(before)).after();
		}
	},
	30_000,
);

/**
 * What stands in for Windows' access to the state folder (`StateAccess`): this account's alone,
 * with others reaching it as `reach` says when chopin checks it again.
 */
function trusting(reach: () => Reach): StateAccess {
	let id = (path: string) => {
		let found = lstatSync(path, { throwIfNoEntry: false });
		return found && `${found.dev}:${found.ino}`;
	};
	return {
		check() {},
		protect: (path, before) => {
			before("none", id(path)!);
			return "none";
		},
		make: path => void mkdirSync(path, { recursive: true, mode: 0o700 }),
		recall: () => ({ reach: reach() }),
		remember() {},
		forget() {},
		aside: path => `${path}.aside`,
		id,
		move: path => id(path)!,
		fresh: path => {
			mkdirSync(path, { mode: 0o700 });
			return id(path);
		},
		entry(path) {
			let found = lstatSync(path, { throwIfNoEntry: false });
			return found
				&& { owned: true, links: found.nlink, folder: found.isDirectory(), reach: "none" };
		},
	};
}
