import { afterAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_POOL_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SNAPSHOT_KEYS_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
} from "@chopin/protocol/connector";
import { installService, type ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { COMMANDS, refusalWords, runCli } from "./main";
import { UsageError } from "./args";
import { SELF } from "./machine";
import { HOST_FACTS } from "./snapshot-engine";
import type { builderBlueprint } from "./builder-blueprint";

/** What every mistake in how a command was called ends with. */
const HINT = `Run \`${SELF} help\` for every command and option.`;
import { hostRecipes, hostSandbox, SUPPORTED_HOST } from "./testing/host-sandbox";
import { recordingHost } from "./testing/service-host";
import { git, lockWorkspace } from "./workspace";

let scratch = await mkdtemp(join(tmpdir(), "chopin-main-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

/** Programs the connects below name as their agent and Planner; they are found, never run. */
let programs = join(scratch, "programs");
await mkdir(programs);
for (let name of ["agent", "new-agent", "planner", "a"]) {
	let file = process.platform === "win32" ? `${name}.cmd` : name;
	await writeFile(join(programs, file), "#!/bin/sh\n", { mode: 0o755 });
}

/** `name` in `directory` by the path a PATH lookup finds it at: its .cmd shim on Windows. */
function program(directory: string, name: string) {
	return join(directory, process.platform === "win32" ? `${name}.cmd` : name);
}

async function checkout() {
	let root = await mkdtemp(join(scratch, "checkout-"));
	git(root, "init");
	git(root, "config", "user.name", "Fixture");
	git(root, "config", "user.email", "fixture@example.test");
	git(root, "remote", "add", "origin", "https://github.com/octo-org/score.git");
	await writeFile(join(root, "sample.txt"), "sample");
	git(root, "add", ".");
	git(root, "commit", "-m", "fixture");
	return root;
}

const MESSAGE = "chopin 0.0.1 speaks connector protocol 7, but this server needs protocol 2 to 6. "
	+ "Make this pool machine's image again with chopin 0.1.3.";

/** An operator's pool pairing key, which a connect below pairs with unless told otherwise. */
const POOL_KEY = `chopin_pk_${"K".repeat(43)}`;

/**
 * `connect` against a fake Chopin that refuses the connector's version at `refuse`: the pairing
 * request or the first connector call. With `refuse` "nothing" it connects, and the connector
 * gets a Ctrl-C at its first wait for work. Records each request with the version headers it
 * carried. Without `args`, it connects as a pool machine of size 8 running `agent`.
 */
async function connect(
	refuse: "pairing" | "connector" | "nothing",
	args?: string[],
	state?: string,
	extra: Record<string, string> = {},
	/** Readies its state directory for the fake Chopin at `url` before it starts. */
	before?: (directory: string, url: string) => Promise<void>,
) {
	let requests: Array<[string, string | null, string | null]> = [];
	/** What each registration and pairing sent. */
	let bodies: Array<[string, unknown]> = [];
	/** What each registration said of the machine: a pool's, its guest launches, its capabilities. */
	let about: Array<Record<string, string | null>> = [];
	let interrupted = false;
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			requests.push([
				path,
				request.headers.get(CONNECTOR_VERSION_HEADER),
				request.headers.get(CONNECTOR_PROTOCOL_HEADER),
			]);
			if (
				refuse === "pairing" && path === "/api/connector/pairings"
				|| refuse === "connector" && path === "/connector/mcp"
			) {
				return Response.json({ error: CONNECTOR_UPDATE_REQUIRED, message: MESSAGE }, {
					status: 409,
				});
			}
			if (path === "/api/connector/pairings" || path === "/api/connector/connections") {
				bodies.push([path, await request.clone().json()]);
			}
			if (path === "/api/connector/connections") {
				about.push(Object.fromEntries(
					[CONNECTOR_POOL_HEADER, CONNECTOR_GUESTS_HEADER, CONNECTOR_CAPABILITIES_HEADER].map(
						name => [name, request.headers.get(name)],
					),
				));
			}
			if (path === "/api/connector/version") {
				return Response.json({
					protocol: { min: 2, max: CONNECTOR_PROTOCOL },
					version: VERSION,
					snapshotImages: true,
					snapshotImagesOs: [process.platform === "win32" ? "windows" : "linux"],
				});
			}
			// A pool machine pairs at once with its pool pairing key.
			if (path === "/api/connector/pairings") {
				return (await request.clone().json() as { pool?: unknown }).pool === true
					? Response.json({ token: `chopin_m_${"P".repeat(43)}` })
					: Response.json({ error: "pool-key-invalid" }, { status: 403 });
			}
			if (path === "/api/connector/connections") {
				return Response.json({ token: "connection-token" });
			}
			if (path === "/connector/mcp") {
				let server = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				server.setRequestHandler(CallToolRequestSchema, async request => {
					// One Ctrl-C, though a connector with a Planner command polls twice: for work
					// and for its Planners.
					if (request.params.name === "wait_for_work" && !interrupted) {
						interrupted = true;
						connector.kill("SIGINT");
					}
					return { content: [{ type: "text", text: "{}" }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			}
			return new Response(null, { status: 404 });
		},
	});
	let directory = state ?? await mkdtemp(join(scratch, "state-"));
	let url = `http://127.0.0.1:${chopin.port}`;
	await before?.(directory, url);
	let connector = Bun.spawn([
		process.execPath,
		"--no-env-file",
		join(import.meta.dir, "testing", "chopin-on-host.ts"),
		// `init` is its own command; anything else is connect's arguments.
		...args?.[0] === "init"
			? args
			: ["connect", ...args ?? ["--capability", "size:8", "--", "agent"]],
	], {
		// Outside any checkout, as a pool machine's service runs.
		cwd: scratch,
		env: {
			...process.env,
			CHOPIN_URL: url,
			CHOPIN_HOME: directory,
			CHOPIN_POOL_KEY: POOL_KEY,
			...extra,
			PATH: [extra.PATH ?? process.env.PATH, programs].join(delimiter),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		let code = await Promise.race([connector.exited, Bun.sleep(20_000).then(() => "timed out")]);
		return {
			code,
			stdout: await new Response(connector.stdout).text(),
			stderr: await new Response(connector.stderr).text(),
			requests,
			bodies,
			about,
			directory,
			url,
		};
	} finally {
		connector.kill("SIGKILL");
		await chopin.stop(true);
	}
}

test("connect pairs with the pool pairing key from its environment, never a browser, saves no key, and says on every request what the machine is", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	let started = await connect(
		"nothing",
		["--capability", "tool:cuda", "--capability", "size:8", "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
	);
	expect(started.code, started.stderr).toBe(0);
	expect(started.stdout).toContain("✓ Connected.");
	expect(started.stdout).not.toContain("Open this link");
	expect(started.bodies[0]).toEqual(["/api/connector/pairings", {
		label: expect.any(String),
		pool: true,
		key,
	}]);
	expect(started.about[0]).toEqual({
		[CONNECTOR_POOL_HEADER]: "1",
		[CONNECTOR_GUESTS_HEADER]: "1",
		[CONNECTOR_CAPABILITIES_HEADER]: `os:${
			process.platform === "win32" ? "windows" : "linux"
		},arch:${process.arch},tool:cuda,size:8`,
	});
	let config = await readFile(join(started.directory, "config.json"), "utf8");
	expect(JSON.parse(config).connect).toMatchObject({
		pool: true,
		capabilities: ["tool:cuda", "size:8"],
	});
	expect(config).not.toContain(key);
});

test("a machine paired into the pool connects as a pool machine, and saves that it is one, whatever a later connect says", async () => {
	let paired = async (directory: string, url: string) => {
		await writeFile(
			join(directory, "machine.json"),
			JSON.stringify({
				servers: { [url]: { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true } },
			}),
		);
	};
	// It names the one size it was made for, or doesn't start.
	let unsized = await connect("nothing", ["--", "agent"], undefined, {}, paired);
	expect(unsized.code).toBe(1);
	expect(unsized.stderr).toContain("exactly one --capability size:<cores>");
	expect(unsized.requests).toEqual([]);
	let started = await connect(
		"nothing",
		["--capability", "size:8", "--", "agent"],
		undefined,
		{},
		async (directory, url) => {
			await writeFile(
				join(directory, "machine.json"),
				JSON.stringify({
					servers: { [url]: { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true } },
				}),
			);
		},
	);
	expect(started.code, started.stderr).toBe(0);
	expect(started.requests.map(([path]) => path)).not.toContain("/api/connector/pairings");
	expect(started.about[0]?.[CONNECTOR_POOL_HEADER]).toBe("1");
	let saved = JSON.parse(await readFile(join(started.directory, "config.json"), "utf8")).connect;
	expect(saved.pool).toBe(true);
	// A checkout it is given is no setting of a connect's: nothing of one person's is kept there.
	let refused = await connect("nothing", [await checkout(), "--", "agent"], undefined, {}, async (
		directory,
		url,
	) => {
		await writeFile(
			join(directory, "machine.json"),
			JSON.stringify({
				servers: { [url]: { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true } },
			}),
		);
	});
	expect(refused.code).toBe(2);
	expect(refused.stderr).toContain("connect takes no ");
	expect(refused.stderr).toContain("Name a built-in agent with --agent copilot or --agent atomic");
	expect(refused.requests).toEqual([]);
});

test("connect takes no checkout or --sandbox-write, which a person's machine took, and pairs with nothing but a pool pairing key or its VM's identity, before it asks Chopin anything", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	let given = await connect("pairing", [await checkout(), "--", "agent"], undefined, {
		CHOPIN_POOL_KEY: key,
	});
	expect(given.code).toBe(2);
	expect(given.stderr).toContain("connect takes no ");
	let writes = await connect(
		"pairing",
		["--sandbox-write", scratch, "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
	);
	expect(writes.stderr).toContain("Unknown option: --sandbox-write");
	let none = await connect(
		"pairing",
		["--capability", "size:8", "--", "agent"],
		undefined,
		{
			CHOPIN_POOL_KEY: "",
		},
	);
	expect(none.code).toBe(1);
	expect(none.stderr).toBe(
		"This machine pairs into Chopin's pool with a one-time pool pairing key in CHOPIN_POOL_KEY, which isn't set. Have an operator of this Chopin make one for this machine's label, then run this command again with it there; on an Azure VM, pair with --attest AUDIENCE instead.\n",
	);
	let wrong = await connect("pairing", ["--", "agent"], undefined, {
		CHOPIN_POOL_KEY: `chopin_k_${"K".repeat(43)}`,
	});
	expect(wrong.stderr).toContain("CHOPIN_POOL_KEY isn't a pool pairing key");
	let attested = await connect(
		"pairing",
		["--attest", "api://chopin-pool", "--", "agent"],
		undefined,
		{
			CHOPIN_POOL_KEY: key,
		},
	);
	expect(attested.stderr).toContain("give one of them");
	let unattested = await connect(
		"pairing",
		["--attest-client-id", "pool-client", "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
	);
	expect(unattested.stderr).toContain(
		"--attest-client-id names the identity --attest pairs with; add --attest.",
	);
	let capability = await connect("pairing", ["--capability", "os:windows", "--", "agent"]);
	expect(capability.stderr).toContain("chopin names this machine's OS");
	for (let refused of [given, writes, none, wrong, attested, unattested, capability]) {
		expect(refused.requests).toEqual([]);
	}
});

test("init stages a pool machine's image with the settings given, and pairs nothing, installs no service and asks Chopin nothing", async () => {
	// One image serves every pool size: the size comes as it boots.
	let prepared = await connect("nothing", [
		"init",
		"--capability",
		"tool:cuda",
		"--env",
		"TOOL_IMAGE=1",
		"--",
		"agent",
	]);
	expect(prepared.code, prepared.stderr).toBe(0);
	expect(prepared.stdout).toContain("✓ Prepared this pool machine for its image");
	expect(prepared.requests).toEqual([]);
	let saved = JSON.parse(await readFile(join(prepared.directory, "config.json"), "utf8")).connect;
	expect(saved).toMatchObject({
		server: prepared.url,
		pool: true,
		capabilities: ["tool:cuda"],
		env: { TOOL_IMAGE: "1" },
		prepared: { version: VERSION, tools: [] },
	});
	expect(existsSync(join(prepared.directory, "machine.json"))).toBe(false);
	// Staged again, as an image's build may: the same, and still nothing asked.
	let again = await connect(
		"nothing",
		[
			"init",
			"--capability",
			"tool:cuda",
			"--env",
			"TOOL_IMAGE=1",
			"--",
			"agent",
		],
		prepared.directory,
	);
	expect(again.code, again.stderr).toBe(0);
	expect(again.requests).toEqual([]);
	// It pairs nothing and installs no service, and stages only a pool machine's image.
	for (
		let refused of [
			["--install-service"],
			["--attest", "api://chopin-pool"],
			["--name", "pool-1"],
			[
				"--pool-resource-id",
				"/subscriptions/S/resourceGroups/G/providers/Microsoft.Compute/virtualMachines/V",
			],
		]
	) {
		let said = await connect("nothing", [
			"init",
			"--capability",
			"size:8",
			...refused,
			"--",
			"agent",
		]);
		expect(said.code).toBe(2);
		expect(said.stderr).toContain(
			`${SELF} init pairs nothing and installs no service, so it takes no ${refused[0]}`,
		);
		expect(said.requests).toEqual([]);
	}
	// One image serves every pool size: a size given to init is refused, not saved, so no boot at
	// another size meets two.
	let sized = await connect("nothing", ["init", "--capability", "size:8", "--", "agent"]);
	expect(sized.code).toBe(2);
	expect(sized.stderr).toStartWith(
		`${SELF} init takes no --capability size:CORES, as one image serves every size: give it to ${SELF} connect at boot.\n`,
	);
	expect(sized.requests).toEqual([]);
	expect(existsSync(join(sized.directory, "config.json"))).toBe(false);
	// A Linux pool image's snapshot tools and image helper are settings of the image: init saves them,
	// a size in GiB as bytes, for its boot and the service to run on.
	let snapshots = await connect("nothing", [
		"init",
		"--snapshot-root",
		"/srv/snapshots",
		"--image-helper",
		"/run/pool/images.sock",
		"--snapshot-image-size",
		"64GiB",
		"--guest-size",
		"4:8192",
		"--",
		"agent",
	]);
	expect(snapshots.code, snapshots.stderr).toBe(0);
	expect(snapshots.requests).toEqual([]);
	expect(
		JSON.parse(await readFile(join(snapshots.directory, "config.json"), "utf8")).connect.image,
	).toEqual({
		snapshotRoot: "/srv/snapshots",
		imageHelper: "/run/pool/images.sock",
		snapshotImageBytes: 64 * 1024 ** 3,
		guestSize: { cpus: 4, memoryMiB: 8192 },
	});
});

test("a connect with no agent, where config.json holds no settings to run, is refused as called wrongly", async () => {
	// config.json is there, as status or an agent's last answer leaves it, but it holds neither a
	// prepared image's settings nor the service's: the agent must come from connect's own words.
	let directory = await mkdtemp(join(scratch, "state-"));
	await writeFile(join(directory, "config.json"), JSON.stringify({ agents: {} }));
	let refused = await connect("pairing", ["--name", "m1"], directory);
	expect(refused.code).toBe(2);
	expect(refused.stderr).toBe(
		`${SELF} connect needs an agent. Name a built-in agent with --agent copilot or --agent atomic, or put an Agent Client Protocol (ACP) agent's command after --.\n${HINT}\n`,
	);
	expect(refused.requests).toEqual([]);
});

test("words wrong on their own are refused before the state folder is made or touched", async () => {
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	let before = process.env.CHOPIN_HOME;
	try {
		let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
		for (
			let argv of [
				["init", "--pool"],
				["init", "--name", "m1", "--agent", "atomic"],
				["init", "--capability", "size:8", "--agent", "atomic"],
				// An image is staged from init's own words alone: its agent and the folder its installs read.
				["init"],
				["init", "--agent", "atomic", "--install-from", scratch],
				["connect", "--prepare"],
				["connect", "atomic"],
				["connect", "--agent", "claude-code"],
				// With nothing saved here, a connect needs its agent from its own words.
				["connect", "--name", "m1"],
				// The service runs what --install-service saved, with nothing beside it.
				["connect", "--service", "--name", "m1"],
				["connect", "--install-service", "--service"],
				["connect", "--service", "--service"],
				// An agent's command with an empty word is no command.
				["connect", "--", ""],
				["connect", "--agent", "atomic", "--", ""],
				["connect", "--attest-client-id", "client-1", "--agent", "atomic"],
				// A size beside other labels is still a size, which init takes none of.
				["init", "--agent", "atomic", "--capability", "tool:cuda", "--capability", "size:8"],
				// A Planner command with an empty word is no command.
				["init", "--agent", "atomic", "--planner-command", "''"],
				["connect", "--agent", "atomic", "--planner-command", "planner ''"],
				// A pool image's snapshot settings that can't be used: a path that isn't absolute, a
				// snapshot root with no image helper, a size with no snapshot root or in another unit.
				["init", "--agent", "atomic", "--image-helper", "run/images.sock"],
				["init", "--agent", "atomic", "--snapshot-root", "srv", "--image-helper", "/run/i.sock"],
				["init", "--agent", "atomic", "--snapshot-root", "/srv/snapshots"],
				["init", "--agent", "atomic", "--snapshot-image-size", "64GiB"],
				[
					"init",
					"--agent",
					"atomic",
					"--snapshot-root",
					"/srv/snapshots",
					"--image-helper",
					"/run/i.sock",
					"--snapshot-image-size",
					"64G",
				],
				["connect", "--agent", "atomic", "--snapshot-root", "/srv/snapshots"],
				// A guest size that isn't CPUS:MEMORY_MIB in whole numbers, or with no snapshot disk for the
				// bases its guests would build.
				...["4", "0:8192", "4:8G"].map(size => [
					"init",
					"--agent",
					"atomic",
					"--snapshot-root",
					"/srv/snapshots",
					"--image-helper",
					"/run/i.sock",
					"--guest-size",
					size,
				]),
				["init", "--agent", "atomic", "--image-helper", "/run/i.sock", "--guest-size", "4:8192"],
				["init", "--agent", "atomic", "--guest-size", "4:8192"],
				["status", "extra"],
			]
		) {
			let state = join(scratch, `never-made-${argv.join("-")}`);
			process.env.CHOPIN_HOME = state;
			said = "";
			process.exitCode = 0;
			await runCli(argv, { host });
			expect(process.exitCode, argv.join(" ")).toBe(2);
			expect(said, argv.join(" ")).toEndWith(`${HINT}\n`);
			expect(existsSync(state), argv.join(" ")).toBe(false);
		}
		// --attest beside a pool pairing key is refused before anything, and the key goes no further.
		let state = join(scratch, "never-made-attest-and-key");
		process.env.CHOPIN_HOME = state;
		process.env.CHOPIN_POOL_KEY = `chopin_pk_${"K".repeat(43)}`;
		said = "";
		process.exitCode = 0;
		await runCli(["connect", "--attest", "api://pool", "--agent", "atomic"], { host });
		expect(process.exitCode).toBe(2);
		expect(said).toEndWith(`${HINT}\n`);
		expect(said).not.toContain("K".repeat(43));
		expect(process.env.CHOPIN_POOL_KEY).toBeUndefined();
		expect(existsSync(state)).toBe(false);
		// The service with nothing saved isn't called wrongly: it says to connect first, still making
		// nothing.
		let unsaved = join(scratch, "never-made-service");
		process.env.CHOPIN_HOME = unsaved;
		said = "";
		process.exitCode = 0;
		await runCli(["connect", "--service"], { host });
		expect(process.exitCode).toBe(1);
		expect(said).not.toContain(HINT);
		expect(existsSync(unsaved)).toBe(false);
		// What some of them say, word for word.
		for (
			let [argv, words] of [
				[["status", "extra"], `${SELF} status takes only --json.`],
				[
					["init"],
					`${SELF} init needs an agent. Name a built-in agent with --agent copilot or --agent atomic, or put an Agent Client Protocol (ACP) agent's command after --.`,
				],
				[
					["init", "--agent", "atomic", "--planner-command", "''"],
					`${SELF} init --planner-command has an empty word.`,
				],
			] as const
		) {
			process.env.CHOPIN_HOME = join(scratch, "never-made-words");
			said = "";
			await runCli([...argv], { host });
			expect(said, argv.join(" ")).toBe(`${words}\n${HINT}\n`);
		}
		expect(calls).toEqual([]);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
		delete process.env.CHOPIN_POOL_KEY;
		if (before === undefined) delete process.env.CHOPIN_HOME;
		else process.env.CHOPIN_HOME = before;
	}
});

test("every way to ask for the whole help prints it, its commands word for word", async () => {
	let shown = "";
	let { host } = recordingHost(await mkdtemp(join(scratch, "home-")));
	let help = async (...argv: string[]) => {
		shown = "";
		process.exitCode = 0;
		await runCli(argv, { host });
		expect(process.exitCode, argv.join(" ")).toBe(0);
		return shown;
	};
	let log = console.log;
	console.log = (text: string) => {
		shown += `${text}\n`;
	};
	try {
		let whole = await help("help");
		// version and help have no help of their own: asked for it, they print the whole.
		for (
			let argv of [["--help"], ["-h"], ["help", "--help"], ["version", "--help"], ["-v", "-h"]]
		) {
			expect(await help(...argv), argv.join(" ")).toBe(whole);
		}
		let commands = whole.slice(whole.indexOf("Commands:\n"), whole.indexOf("\n\nOptions for init"));
		expect(commands).toBe(
			[
				"Commands:",
				"  init [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]",
				"      Stages this pool machine's image: installs MXC, checks that launches run",
				"      isolated, builds the agents' tools, and saves the settings connect runs",
				"      at boot. Pairs nothing, installs no service, and contacts no server.",
				"  connect [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]",
				"      Pairs this machine into Chopin's pool if needed and runs Agent Client",
				"      Protocol (ACP) launches placed on it. On a machine init staged, pass",
				"      only the connect-only options and --capability size:CORES.",
				"  status [--json]",
				"      Shows chopin version, server URL, pairing state, sandbox support, active",
				"      connector, recent startup failures, service status, and log path. If",
				"      --json is set, prints JSON.",
				"  windows setup --for LOCAL_USER",
				"      Runs one-time elevated Windows setup (administrator shell or SYSTEM) for",
				"      LOCAL_USER (a non-administrator local user): installs the session helper",
				"      and checkout projection, turns on Host Networking Service",
				"      (Containers-HNS) and Projected File System (Client-ProjFS), and refuses",
				"      NT LAN Manager (NTLM) sign-ins to file shares. Re-running repairs or",
				"      finishes setup.",
				"  version, -v, --version",
				"      Prints the chopin version.",
				"  help, -h, --help",
				"      Prints this help text. --help or -h after a command prints that",
				"      command's own help.",
			].join("\n"),
		);
	} finally {
		console.log = log;
		process.exitCode = 0;
	}
});

test("init's --install-from is taken beside either kind of install, and refused alone", () => {
	let check = COMMANDS.init!.check!;
	expect(() => check(["--agent", "atomic", "--install-from", scratch, "--install", "npm i -g a"]))
		.not
		.toThrow();
	expect(() =>
		check(["--agent", "atomic", "--install-from", scratch, "--planner-install", "npm i -g p"])
	).not.toThrow();
	expect(() => check(["--agent", "atomic", "--install-from", scratch])).toThrow(UsageError);
});

test("saved settings that can't run say where they are and what saves them again, as no usage mistake", async () => {
	// The service's, edited by hand to an empty agent command.
	let directory = await mkdtemp(join(scratch, "state-"));
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			service: {
				executable: "/opt/chopin",
				directory,
				version: VERSION,
				installedAt: 1,
				settings: { server: "https://x.example", command: [], plannerCommand: [], pool: true },
			},
		}),
	);
	let service = await connect("pairing", ["--service"], directory);
	expect(service.code).toBe(1);
	expect(service.stderr).toBe(
		`The agent command saved in ${
			join(directory, "config.json")
		} can't run: it has no words, or an empty one. Run ${SELF} connect again with the agent and options this machine runs and --install-service, as ${SELF} connect --agent atomic --capability size:8 --install-service, which saves it.\n`,
	);
	// The service on an image runs the image's settings, so its boot command saves them again.
	let imaged = await mkdtemp(join(scratch, "state-"));
	await writeFile(
		join(imaged, "config.json"),
		JSON.stringify({
			connect: {
				server: "https://x.example",
				command: ["agent"],
				planners: [],
				plannerCommand: [],
				pool: true,
				prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
			},
			service: {
				executable: "/opt/chopin",
				directory: imaged,
				version: VERSION,
				installedAt: 1,
				settings: { server: "https://x.example", command: [""], plannerCommand: [], pool: true },
			},
		}),
	);
	let imagedService = await connect("pairing", ["--service"], imaged);
	expect(imagedService.code).toBe(1);
	expect(imagedService.stderr).toBe(
		`The agent command saved in ${
			join(imaged, "config.json")
		} can't run: it has no words, or an empty one. Run ${SELF} connect --capability size:CORES --install-service again with this machine's size, as its boot did, which saves it from the image's settings.\n`,
	);
	// A prepared image's, with a Planner command of one empty word.
	let image = await mkdtemp(join(scratch, "state-"));
	await writeFile(
		join(image, "config.json"),
		JSON.stringify({
			connect: {
				server: "https://x.example",
				command: ["agent"],
				planners: [],
				plannerCommand: [""],
				pool: true,
				prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
			},
		}),
	);
	let boot = await connect("pairing", ["--capability", "size:8"], image);
	expect(boot.code).toBe(1);
	expect(boot.stderr).toBe(
		`The Planner command saved in ${
			join(image, "config.json")
		} can't run: it has no words, or an empty one. Make the image again with ${SELF} init, which saves it.\n`,
	);
	expect(boot.requests).toEqual([]);
});

test("a prepared image's machine connects to CHOPIN_URL given at boot, else the server it was prepared for, and stays with the one it paired with", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	let prepared = (server: (url: string) => string) => async (directory: string, url: string) => {
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({
				connect: {
					server: server(url),
					command: ["agent"],
					planners: [],
					plannerCommand: [],
					pool: true,
					prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
				},
			}),
		);
	};
	// An image prepared for production, booted with a test server's CHOPIN_URL: the test server, saying so.
	let elsewhere = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepared(() => "https://production.example"),
	);
	expect(elsewhere.code, elsewhere.stderr).toBe(0);
	expect(elsewhere.requests.map(([path]) => path)).toContain("/api/connector/pairings");
	let url =
		JSON.parse(await readFile(join(elsewhere.directory, "config.json"), "utf8")).connect.server;
	expect(url).not.toBe("https://production.example");
	expect(elsewhere.stdout).toContain(
		`This image was prepared for https://production.example, and CHOPIN_URL names ${url}: it connects to ${url}.`,
	);
	// With no CHOPIN_URL at boot, the server it was prepared for, saying nothing of it.
	let own = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key, CHOPIN_URL: "" },
		prepared(url => url),
	);
	expect(own.code, own.stderr).toBe(0);
	expect(own.requests.map(([path]) => path)).toContain("/api/connector/pairings");
	expect(own.stdout).not.toContain("This image was prepared for");
	// A machine paired with production isn't paired a second time with another: it says so and stops.
	let paired = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		async (directory, url) => {
			await prepared(url => url)(directory, url);
			await writeFile(
				join(directory, "machine.json"),
				JSON.stringify({
					servers: { "https://production.example": { token: "chopin_m_old", label: "pool-1" } },
				}),
			);
		},
	);
	expect(paired.code).toBe(1);
	expect(paired.stderr).toContain(
		"This machine is paired with https://production.example, and this connect would connect it to http://127.0.0.1:",
	);
	expect(paired.stderr).toContain(
		"(CHOPIN_URL). A pool machine stays with the Chopin it paired with: connect it to https://production.example without CHOPIN_URL, or pair a new machine with http://127.0.0.1:",
	);
	expect(paired.requests).toEqual([]);
});

test("a prepared image's machine boots on the settings saved, takes none of its own, and starts nothing when another chopin or install folder is there", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	// The image helper's socket, which this test's own user listens on (see `trustHelper`).
	let socket = join(await mkdtemp(join(scratch, "helper-")), "images.sock");
	let listener = Bun.listen({ unix: socket, socket: { data() {} } });
	let helper = socket;
	let prepare =
		(version: string, installFrom?: string) => async (directory: string, url: string) => {
			await writeFile(
				join(directory, "config.json"),
				JSON.stringify({
					connect: {
						server: url,
						command: ["agent"],
						planners: [],
						plannerCommand: [],
						pool: true,
						capabilities: ["tool:cuda"],
						env: { TOOL_IMAGE: "1" },
						...installFrom ? { installFrom } : {},
						image: { imageHelper: helper },
						prepared: {
							version,
							mxc: { version: "1.1.0", sha256: "" },
							tools: [],
							...installFrom ? { installFrom: "not-what-it-holds" } : {},
						},
					},
				}),
			);
		};
	// The size it was made for comes as it boots, added to the image's labels; without one it
	// doesn't start.
	let unsized = await connect(
		"nothing",
		[],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(unsized.code).toBe(1);
	expect(unsized.stderr).toContain("exactly one --capability size:<cores>");
	let booted = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(booted.code, booted.stderr).toBe(0);
	expect(booted.stdout).toContain("✓ Connected.");
	expect(booted.about[0]?.[CONNECTOR_CAPABILITIES_HEADER]).toBe(
		`os:${
			process.platform === "win32" ? "windows" : "linux"
		},arch:${process.arch},tool:cuda,size:8`,
	);
	let saved = JSON.parse(await readFile(join(booted.directory, "config.json"), "utf8")).connect;
	expect(saved).toMatchObject({
		env: { TOOL_IMAGE: "1" },
		capabilities: ["tool:cuda", "size:8"],
		prepared: { version: VERSION },
		image: { imageHelper: socket },
	});
	// Settings of its own are refused: the image is where they come from.
	let given = await connect(
		"nothing",
		["--env", "OTHER=1", "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(given.code).toBe(2);
	expect(given.stderr).toContain(
		"This pool machine was prepared for its image and runs on the settings saved then, so it takes no --env or an agent command.",
	);
	// Its snapshot tools and image helper too: the image says where they are.
	given = await connect(
		"nothing",
		[
			"--capability",
			"size:8",
			"--image-helper",
			"/run/other.sock",
			"--snapshot-root",
			"/srv/other",
		],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(given.code).toBe(2);
	expect(given.stderr).toContain(
		"This pool machine was prepared for its image and runs on the settings saved then, so it takes no --snapshot-root or --image-helper.",
	);
	expect(given.requests).toEqual([]);
	// Its guest machines' size too: the image says it, and only init changes it.
	given = await connect(
		"nothing",
		[
			"--capability",
			"size:8",
			"--snapshot-root",
			"/srv/other",
			"--image-helper",
			"/run/other.sock",
			"--guest-size",
			"8:16384",
		],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(given.code).toBe(2);
	expect(given.stderr).toContain(
		"This pool machine was prepared for its image and runs on the settings saved then, so it takes no --snapshot-root or --image-helper or --guest-size.",
	);
	expect(given.requests).toEqual([]);
	// A helper socket saved in config.json, which the pool user can change, that isn't one root could
	// have placed, or isn't there: when Chopin has snapshot images on for this OS, nothing is paired
	// and nothing is asked of what answers at that path.
	for (let untrusted of [join(scratch, "not-a-socket"), `${socket}.gone`]) {
		await writeFile(join(scratch, "not-a-socket"), "");
		helper = untrusted;
		let refused = await connect(
			"nothing",
			["--capability", "size:8"],
			undefined,
			{ CHOPIN_POOL_KEY: key },
			prepare(VERSION),
		);
		expect(refused.code, untrusted).toBe(1);
		expect(refused.stderr, untrusted).toContain(
			`The image helper's socket ${untrusted} isn't there, or isn't one only root could have placed, so nothing was paired or started.`,
		);
		expect(refused.requests.map(([path]) => path), untrusted).toEqual(["/api/connector/version"]);
	}
	helper = socket;
	// Another chopin, or a folder its tools were built from that changed since: nothing starts.
	let older = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare("0.0.1"),
	);
	expect(older.code).toBe(1);
	expect(older.stderr).toContain(
		`prepared by chopin 0.0.1, and this is chopin ${VERSION}, so nothing started`,
	);
	let folder = await mkdtemp(join(scratch, "install-from-"));
	let changed = await connect(
		"nothing",
		["--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION, folder),
	);
	expect(changed.code).toBe(1);
	expect(changed.stderr).toContain(
		`${folder} isn't what it was when this pool machine's image was prepared`,
	);
	for (let refused of [unsized, given, older, changed]) expect(refused.requests).toEqual([]);
	listener.stop(true);
});

test.skipIf(process.platform !== "linux")(
	"a pool image's guest machine size is what init saved, never the environment's",
	async () => {
		let socket = join(await mkdtemp(join(scratch, "helper-")), "images.sock");
		let listener = Bun.listen({ unix: socket, socket: { data() {} } });
		let prepare = (guestSize?: unknown) => async (directory: string, url: string) => {
			await writeFile(
				join(directory, "config.json"),
				JSON.stringify({
					connect: {
						server: url,
						command: ["agent"],
						planners: [],
						plannerCommand: [],
						pool: true,
						capabilities: ["image:v1"],
						env: {},
						image: { imageHelper: socket, ...guestSize ? { guestSize } : {} },
						prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
					},
				}),
			);
		};
		// The service passes on no CHOPIN_GUEST_VMS, and a connect that is given one doesn't read it.
		let unset = await connect(
			"nothing",
			["--capability", "size:8"],
			undefined,
			{ CHOPIN_GUEST_VMS: "4:8192" },
			prepare(),
		);
		expect(unset.code, unset.stderr).toBe(0);
		expect(unset.stdout).toContain("Guest VMs: off (the image was made with no --guest-size).");
		// The size init saved is the one read: here, saved by hand with no snapshot disk, so guests
		// would build no bases, and none is built on the host either.
		let saved = await connect(
			"nothing",
			["--capability", "size:8"],
			undefined,
			{},
			prepare({ cpus: 4, memoryMiB: 8192 }),
		);
		expect(saved.code, saved.stderr).toBe(0);
		expect(saved.stdout).toContain("Guest VMs: off (--guest-size can't be used).");
		expect(saved.stderr).toContain(
			"--guest-size builds bases in guest machines under --snapshot-root DIRECTORY, and this image has none.",
		);
		listener.stop(true);
	},
);

test("a refused host is told with how to allow it, the host's loopback as its port there, and a sandbox's own loopback with where it is reached instead", () => {
	let listed = refusalWords("registry.corp.example", 443, "not listed");
	expect(listed).toStartWith(
		"An agent's sandbox was kept from reaching registry.corp.example:443. To allow it, add "
			+ "--sandbox-host registry.corp.example where this machine's image is prepared (",
	);
	expect(listed).toEndWith(" init).");
	expect(refusalWords("Registry.Corp.Example.", 8443, "not listed")).toContain(
		"--sandbox-host registry.corp.example:8443 where",
	);
	for (let host of ["host.chopin.internal", "HOST.CHOPIN.INTERNAL."]) {
		expect(refusalWords(host, 5432, "not listed"), host).toContain(
			"--sandbox-host host.chopin.internal:5432 where",
		);
	}
	expect(refusalWords("127.0.0.1", 19515, "own loopback")).toBe(
		"An agent's sandbox sent its proxy a request for 127.0.0.1:19515, the sandbox's own loopback, which the proxy never takes to this machine's. A sandbox reaches its own loopback without the proxy (NO_PROXY), and this machine's as host.chopin.internal.",
	);
	// Never a form of the loopback to allow, whatever the refusal said.
	for (let host of ["2130706433", "127.1", "[0:0::1]", "localhost."]) {
		let words = refusalWords(host, 8787, "not listed");
		expect(words, host).toContain("the sandbox's own loopback");
		expect(words, host).not.toContain("--sandbox-host");
	}
	expect(refusalWords("[2001:db8::1]", 443, "not listed")).toBe(
		"An agent's sandbox was kept from reaching [2001:db8::1]:443, which --sandbox-host can't allow.",
	);
});

test("connect sends its protocol and stops when an older server refuses it", async () => {
	let result = await connect("pairing");
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(`${MESSAGE}\n`);
	expect(result.requests).toEqual([
		["/api/connector/pairings", VERSION, String(CONNECTOR_PROTOCOL)],
	]);
	// A connect that never connected saves nothing for the service.
	expect(await Bun.file(join(result.directory, "config.json")).exists()).toBe(false);
});

test("connect stops without retrying when the connector endpoint refuses its version", async () => {
	let result = await connect("connector");
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(`${MESSAGE}\n`);
	let headers = [VERSION, String(CONNECTOR_PROTOCOL)] as const;
	expect(result.requests).toEqual([
		["/api/connector/pairings", ...headers],
		["/api/connector/machine-store", ...headers],
		["/api/connector/connections", ...headers],
		["/connector/mcp", ...headers],
	]);
	expect(await Bun.file(join(result.directory, "config.json")).exists()).toBe(false);
});

test("connect saves the server, agent, Planner command, capabilities and --env it ran once it has connected, as a pool machine with no checkout of its own", async () => {
	let planner = ["--planner-command", "planner --x"];
	let env = ["--env", "SOME_FLAG=1", "--env=LABEL=two words="];
	let started = await connect("nothing", [
		"--capability",
		"size:8",
		...planner,
		...env,
		"--",
		"agent",
		"--acp",
	]);
	expect(started.code, started.stderr).toBe(0);
	expect(started.stdout).toContain("✓ Connected.");
	expect(started.stdout).toContain("each cloning its own repository");
	let file = join(started.directory, "config.json");
	expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
		connect: {
			server: started.url,
			command: [program(programs, "agent"), "--acp"],
			plannerCommand: [program(programs, "planner"), "--x"],
			env: { SOME_FLAG: "1", LABEL: "two words=" },
			pool: true,
			capabilities: ["size:8"],
		},
	});
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	// Its sandboxes run each person's work apart, which it says; its connection names no checkout.
	expect(started.about.map(said => said[CONNECTOR_GUESTS_HEADER])).toEqual(["1"]);
	expect(started.bodies.find(([path]) => path === "/api/connector/connections")?.[1]).toEqual({
		label: expect.any(String),
		checkouts: [],
	});
});

/** Stand-ins for the built-in agents' programs, first on PATH for the --agent connects below. */
let builtIns = join(scratch, "built-ins");
await mkdir(builtIns);
for (let name of ["copilot", "atomic-acp"]) {
	let file = process.platform === "win32" ? `${name}.cmd` : name;
	await writeFile(join(builtIns, file), "#!/bin/sh\n", { mode: 0o755 });
}
let withBuiltIns = { PATH: [builtIns, process.env.PATH].join(delimiter) };

test(
	"connect --agent runs a built-in agent's command and variables, extra arguments after its separator",
	async () => {
		let atomic = await connect(
			"nothing",
			[
				"--capability",
				"size:8",
				"--agent",
				"atomic",
				"--env",
				"SOME_FLAG=1",
				"--",
				"--package",
				"/x",
			],
			undefined,
			withBuiltIns,
		);
		expect(atomic.code, atomic.stderr).toBe(0);
		expect(JSON.parse(await readFile(join(atomic.directory, "config.json"), "utf8")).connect)
			.toEqual({
				server: atomic.url,
				agent: "atomic",
				command: [program(builtIns, "atomic-acp"), "--", "--package", "/x"],
				plannerCommand: [],
				env: { ATOMIC_ACP_HEADLESS: "1", SOME_FLAG: "1" },
				pool: true,
				capabilities: ["size:8"],
			});

		// An --env given for one of the agent's own variables wins; copilot takes extras directly.
		let copilot = await connect(
			"nothing",
			[
				"--capability",
				"size:8",
				"--agent",
				"copilot",
				"--env",
				"ATOMIC_ACP_HEADLESS=0",
				"--",
				"--model",
				"m",
			],
			undefined,
			withBuiltIns,
		);
		expect(copilot.code, copilot.stderr).toBe(0);
		let saved = JSON.parse(await readFile(join(copilot.directory, "config.json"), "utf8")).connect;
		expect(saved).toMatchObject({
			agent: "copilot",
			command: [program(builtIns, "copilot"), "--acp", "--allow-all", "--model", "m"],
			env: { ATOMIC_ACP_HEADLESS: "0" },
		});
		let headless = await connect(
			"nothing",
			["--capability", "size:8", "--agent", "atomic", "--env", "ATOMIC_ACP_HEADLESS=0"],
			undefined,
			withBuiltIns,
		);
		expect(headless.code, headless.stderr).toBe(0);
		expect(JSON.parse(await readFile(join(headless.directory, "config.json"), "utf8")).connect)
			.toMatchObject({
				command: [program(builtIns, "atomic-acp")],
				env: { ATOMIC_ACP_HEADLESS: "0" },
			});
	},
	60_000,
);

test("connect --agent with an id it doesn't know lists the ones it does, before it pairs", async () => {
	let unknown = await connect("pairing", ["--capability", "size:8", "--agent", "claude-code"]);
	expect(unknown.code).toBe(2);
	expect(unknown.stderr).toBe(
		"There is no built-in agent claude-code. Use --agent with one of: copilot, atomic; or "
			+ `give any other ACP agent's command after --.\n${HINT}\n`,
	);
	expect(unknown.requests).toEqual([]);
});

test("connect refuses an --env it can't pass on, before it pairs", async () => {
	for (let bad of ["CHOPIN_URL=https://x", "PATH=/opt/bin", "1FLAG=x", "FLAG", "A-B=1"]) {
		let refused = await connect("pairing", ["--capability", "size:8", "--env", bad, "--", "agent"]);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("--env");
		expect(refused.requests).toEqual([]);
	}
});

test.skipIf(process.platform === "win32")(
	"the start check that names the agent once connected runs in an empty folder in chopin's state directory, never the home directory or the shared temporary directory",
	async () => {
		let record = join(scratch, "check-cwd");
		await writeFile(
			join(programs, "probe-cwd"),
			'#!/bin/sh\npwd > "$PROBE_CWD"\nls -A >> "$PROBE_CWD"\n',
			{ mode: 0o755 },
		);
		let asked = async (args: string[]) => {
			await rm(record, { force: true });
			// Only --env reaches an agent: nothing of the connector's own environment does.
			let result = await connect("nothing", [
				"--capability",
				"size:8",
				`--env=PROBE_CWD=${record}`,
				...args,
			]);
			expect(result.code).toBe(0);
			for (let wait = 0; wait < 100 && !(await Bun.file(record).exists()); wait++) {
				await Bun.sleep(50);
			}
			let [where = "", ...names] = (await readFile(record, "utf8")).trim().split("\n");
			return { where, names, directory: result.directory };
		};
		let { where, names, directory } = await asked(["--", "probe-cwd"]);
		expect(await realpath(where)).toBe(await realpath(join(directory, "check")));
		// Nothing in it to read.
		expect(names).toEqual([]);
	},
);

test("connect saves the sandbox's hosts for its service, says where agents run, and refuses nonsense before it pairs", async () => {
	let started = await connect("nothing", [
		"--capability",
		"size:8",
		"--sandbox-host",
		"store.example.com:8443",
		"--sandbox-host=*.corp.test",
		"--",
		"agent",
	]);
	expect(started.code, started.stderr).toBe(0);
	expect(started.stdout).toContain(
		"Each agent in its own MXC sandbox, with its own folders and network",
	);
	expect(JSON.parse(await readFile(join(started.directory, "config.json"), "utf8")).connect.sandbox)
		.toEqual({ hosts: ["store.example.com:8443", "*.corp.test"] });
	for (
		let [args, message] of [
			// There is no process sandbox to require or turn off: every agent runs in a sandbox of its own.
			[["--require-sandbox"], "Unknown option: --require-sandbox"],
			[["--no-sandbox"], "Unknown option: --no-sandbox"],
			// What a person's machine lent its agents of its own folders, a pool machine has none of.
			[["--sandbox-write", scratch], "Unknown option: --sandbox-write"],
			[["--sandbox-hide", scratch], "Unknown option: --sandbox-hide"],
			[["--sandbox-host", "https://example.com"], "--sandbox-host takes a host like example.com"],
			[["--sandbox-host", "*"], "--sandbox-host takes a host like example.com"],
			// A sandbox's loopback is its own: this machine's is host.chopin.internal.
			[
				["--sandbox-host", "localhost:5432"],
				"Allow a port of this machine's loopback as host.chopin.internal:<port>",
			],
			[
				["--sandbox-host", "2130706433:5432"],
				'--sandbox-host can\'t name a loopback such as "2130706433:5432"',
			],
		] as const
	) {
		let refused = await connect("pairing", ["--capability", "size:8", ...args, "--", "agent"]);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain(message);
		expect(refused.requests).toEqual([]);
	}
});

test.skipIf(process.platform === "win32")(
	"connect saves the stable path behind a shell's fnm directory, and warns when there is none",
	async () => {
		let home = await realpath(await mkdtemp(join(scratch, "home-")));
		let run = join(home, "run");
		let installation = join(home, "fnm", "node-versions", "v24", "installation");
		let stable = join(installation, "bin");
		let shell = join(run, "fnm_multishells", "4242_1700000000000");
		await mkdir(stable, { recursive: true });
		await mkdir(join(run, "fnm_multishells"), { recursive: true });
		await symlink(installation, shell);
		for (let name of ["my-agent", "my-planner"]) {
			await writeFile(join(stable, name), "#!/bin/sh\n", { mode: 0o755 });
		}
		let env = { XDG_RUNTIME_DIR: run, PATH: `${join(shell, "bin")}:${process.env.PATH}` };
		let planner = ["--planner-command", "my-planner x"];
		let started = await connect(
			"nothing",
			["--capability", "size:8", ...planner, "--", "env", "SOME_FLAG=1", "my-agent", "--acp"],
			undefined,
			env,
		);
		expect(started.code).toBe(0);
		let saved = JSON.parse(await readFile(join(started.directory, "config.json"), "utf8"));
		expect(saved.connect.command).toEqual([
			"env",
			"SOME_FLAG=1",
			join(stable, "my-agent"),
			"--acp",
		]);
		expect(saved.connect.plannerCommand).toEqual([join(stable, "my-planner"), "x"]);
		expect(started.stdout).toContain(
			`Saved my-agent as ${join(stable, "my-agent")}, since ${join(shell, "bin", "my-agent")} `
				+ "lasts only as long as this shell.",
		);
		expect(started.stdout).toContain(`Saved my-planner as ${join(stable, "my-planner")}`);

		// A program that lives only in a per-shell directory is saved where it is, with a warning.
		let only = join(run, "fnm_multishells", "9_9", "bin");
		await mkdir(only, { recursive: true });
		await writeFile(join(only, "shell-agent"), "#!/bin/sh\n", { mode: 0o755 });
		let warned = await connect(
			"nothing",
			["--capability", "size:8", "--", "shell-agent"],
			undefined,
			{
				XDG_RUNTIME_DIR: run,
				PATH: `${only}:${process.env.PATH}`,
			},
		);
		expect(warned.code).toBe(0);
		expect(
			JSON.parse(await readFile(join(warned.directory, "config.json"), "utf8")).connect.command,
		)
			.toEqual([join(only, "shell-agent")]);
		expect(warned.stderr).toContain(
			`shell-agent is ${join(only, "shell-agent")}, which lasts only as long as this shell, so `
				+ "--install-service will refuse it.",
		);
	},
);

/**
 * The settings `--install-service` copied for a service that runs on `server`, which locks the
 * base dir (see `serviceLock`).
 */
function installed(directory: string, server: string) {
	let settings = {
		server,
		command: ["old-agent"],
		// How its sandboxes' tools get it.
		install: ["npm install -g old-agent"],
		plannerCommand: [],
		pool: true,
		capabilities: ["size:8"],
	};
	let service = {
		executable: "/opt/chopin",
		directory,
		version: VERSION,
		installedAt: 1,
		settings,
	};
	return writeFile(join(directory, "config.json"), JSON.stringify({ service }));
}

/** The lock a running connector holds on the base dir: the service's when `service`. */
function serviceLock(directory: string, service = true) {
	return writeFile(
		lockPath(directory, directory),
		JSON.stringify({ pid: process.pid, root: directory, ...(service ? { service } : {}) }),
	);
}

function lockPath(directory: string, root: string) {
	return join(directory, `${new Bun.CryptoHasher("sha256").update(root).digest("hex")}.lock`);
}

test("a prepared image's service checks what was staged as its boot does, and starts nothing once it changed", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let settings = {
		server: "https://pool.example",
		command: ["agent"],
		planners: [],
		plannerCommand: [],
		pool: true,
		capabilities: ["size:8"],
		prepared: { version: "0.0.1", mxc: { version: "1.1.0", sha256: "" }, tools: [] },
	};
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({ connect: settings, service: { settings } }),
	);
	let result = await connect("nothing", ["--service"], directory);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain(
		`prepared by chopin 0.0.1, and this is chopin ${VERSION}, so nothing started`,
	);
	expect(result.requests).toEqual([]);
});

test("connect --service stops until --install-service has saved what it runs", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let settings = { server: "https://x.example", command: ["agent"], pool: true };
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({ connect: { ...settings, plannerCommand: [], capabilities: ["size:8"] } }),
	);
	let result = await connect("pairing", ["--service"], directory);
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(
		"Run chopin connect --install-service, which installs the service once it has connected.\n",
	);
	expect(result.requests).toEqual([]);
	// The service with anything beside it was called wrongly, saved settings or not.
	for (let args of [["--service", "--", "agent"], ["--service", "--planner-command", "planner"]]) {
		let refused = await connect("pairing", args, directory);
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("connect --service takes no other arguments");
		expect(refused.stderr).toEndWith(`${HINT}\n`);
	}
});

test("connect while a connector runs is refused, and while the service runs too, changing nothing", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	// A terminal's connect holds the base dir: refused, and nothing is saved.
	await serviceLock(directory, false);
	let refused = await connect("pairing", ["--capability", "size:8", "--", "agent"], directory);
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("is already locked by a running connector");
	expect(await Bun.file(join(directory, "config.json")).exists()).toBe(false);
	await rm(lockPath(directory, directory));

	await installed(directory, "https://service.example");
	let before = JSON.parse(await readFile(join(directory, "config.json"), "utf8")).service;
	await serviceLock(directory);
	// A pool machine connects once, as it first boots: beside its service, nothing changes.
	let beside = await connect(
		"pairing",
		["--capability", "size:8", "--", "new-agent", "--acp"],
		directory,
	);
	expect(beside.code).toBe(1);
	expect(beside.stderr).toBe(
		"The chopin service is running on this machine, on the settings it was installed with, so "
			+ "nothing changed. A pool machine is connected once, as it first boots.\n",
	);
	expect(beside.requests).toEqual([]);
	let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
	expect(config.connect).toBeUndefined();
	expect(config.service).toEqual(before);

	// The service, started again, runs its own settings: the server it was installed with.
	await rm(lockPath(directory, directory));
	let service = await connect("pairing", ["--service"], directory);
	expect(service.stderr).toContain("Can't reach Chopin at https://service.example");
	expect(service.requests).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"the service runs the agent connect found on its PATH, not one another shell's PATH finds",
	async () => {
		let directory = await realpath(await mkdtemp(join(scratch, "state-")));
		// Two installs of the same agent: connect's shell finds one, the service's PATH the other.
		let [checked, other] = [join(scratch, "install-a"), join(scratch, "install-b")];
		for (let bin of [checked, other]) {
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, "atomic-acp"), "#!/bin/sh\n", { mode: 0o755 });
		}
		await installed(directory, "https://service.example");
		let saved = await connect(
			"nothing",
			["--capability", "size:8", "--agent", "atomic"],
			directory,
			{
				PATH: [checked, process.env.PATH].join(delimiter),
			},
		);
		expect(saved.code, saved.stderr).toBe(0);
		let host: ServiceHost = {
			platform: "linux",
			home: await realpath(await mkdtemp(join(scratch, "home-"))),
			user: "ada",
			env: { PATH: `${other}:/usr/bin:/bin` },
			run: async command =>
				command === "loginctl"
					? { code: 0, stdout: "yes\n", stderr: "" }
					: { code: 0, stdout: "", stderr: "" },
			sleep: async () => {},
		};
		let report = await collectStatus({ directory, server: saved.url, source: "config", host });
		let service = { state: "running", manager: "systemd", definition: "/u", log: "/l" } as const;
		expect(formatStatus({ ...report, service: { ...service, notes: [] } })).toContain(
			`            chopin connect last ran --agent atomic (${
				join(checked, "atomic-acp")
			}), on ${saved.url}, which the service doesn't run`,
		);
		await installService(host, { executable: "/opt/chopin/bin/chopin", directory });
		let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
		expect(config.service.settings.command).toEqual([join(checked, "atomic-acp")]);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"an agent runs from its sandbox's own install, and one chopin can't install there is refused before it pairs",
	async () => {
		// A PATH with git and nothing else: no coding agent is installed on this machine itself.
		let tools = join(scratch, "tools");
		await mkdir(tools, { recursive: true });
		await symlink(Bun.which("git")!, join(tools, "git")).catch(() => {});
		await symlink(Bun.which("env")!, join(tools, "env")).catch(() => {});
		let only = { PATH: tools };
		// A built-in agent needs no install here: its image has it.
		let copilot = await connect(
			"nothing",
			["--capability", "size:8", "--", "copilot", "--acp", "--allow-all"],
			undefined,
			only,
		);
		expect(copilot.stdout).toContain("✓ Connected.");
		// Behind env, the program env starts is the one its image is made for.
		let atomic = await connect(
			"nothing",
			["--capability", "size:8", "--", "env", "ATOMIC_ACP_HEADLESS=1", "atomic-acp"],
			undefined,
			only,
		);
		expect(atomic.stdout).toContain("✓ Connected.");

		let unknown = await connect(
			"pairing",
			["--capability", "size:8", "--", "my-agent"],
			undefined,
			only,
		);
		expect(unknown.code).toBe(1);
		expect(unknown.stderr).toBe(
			"chopin runs my-agent in an MXC sandbox of its own and doesn't know how to install it there. "
				+ "Add --install 'COMMAND', where COMMAND installs my-agent into the sandbox's tools (for an "
				+ "npm package, --install 'npm install -g PACKAGE'), then run this command again.\n",
		);
		expect(unknown.requests).toEqual([]);
		let installed = await connect(
			"nothing",
			["--capability", "size:8", "--install", "npm install -g my-agent", "--", "my-agent"],
			undefined,
			only,
		);
		expect(installed.stdout).toContain("✓ Connected.");
		expect(JSON.parse(await readFile(join(installed.directory, "config.json"), "utf8")).connect)
			.toMatchObject({ command: ["my-agent"], install: ["npm install -g my-agent"] });

		let planner = await connect(
			"pairing",
			["--capability", "size:8", "--planner-command", "my-planner --x", "--", "copilot"],
			undefined,
			only,
		);
		expect(planner.code).toBe(1);
		expect(planner.stderr).toContain("chopin runs my-planner in an MXC sandbox of its own");
		expect(planner.stderr).toContain("--planner-install");
		expect(planner.requests).toEqual([]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"--install-from saves its folder by full path, and is refused without a folder or a command to read it",
	async () => {
		let inputs = await mkdtemp(join(scratch, "inputs-"));
		let named = basename(inputs);
		let install = "npm install -g /install-from/my-agent.tgz";
		let installed = await connect("nothing", [
			"--capability",
			"size:8",
			"--install",
			install,
			"--planner-command",
			"my-planner",
			"--planner-install",
			install,
			// Relative to where connect runs; the service reads it from anywhere.
			"--install-from",
			named,
			"--",
			"my-agent",
		]);
		expect(installed.stdout).toContain("✓ Connected.");
		expect(JSON.parse(await readFile(join(installed.directory, "config.json"), "utf8")).connect)
			.toMatchObject({
				install: [install],
				plannerInstall: [install],
				installFrom: await realpath(inputs),
			});

		let missing = await connect("pairing", [
			"--capability",
			"size:8",
			"--install",
			install,
			"--install-from",
			"no-such-folder",
			"--",
			"my-agent",
		]);
		expect(missing.code).toBe(1);
		expect(missing.stderr).toBe(
			`--install-from no-such-folder: there is no folder at ${
				join(await realpath(scratch), "no-such-folder")
			}.\n`,
		);
		expect(missing.requests).toEqual([]);

		let unread = await connect("pairing", [
			"--capability",
			"size:8",
			"--install-from",
			named,
			"--agent",
			"copilot",
		]);
		expect(unread.code).toBe(2);
		expect(unread.stderr).toBe(
			"--install-from names a folder for the commands of --install and --planner-install to read, "
				+ `and neither is given.\n${HINT}\n`,
		);
		expect(unread.requests).toEqual([]);
	},
	60_000,
);

test("a connect another connector's base dir is locked by opens no sandbox, so it builds and prunes no tools and exits", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	// The running connector.
	let release = await lockWorkspace(directory, directory);
	let opened = 0;
	let closed = 0;
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		await runCli(["connect", "--capability", "size:8", "--install", "true", "--", "agent"], {
			host,
			support: SUPPORTED_HOST,
			recipes: hostRecipes,
			openSandbox: async options => {
				opened++;
				return hostSandbox({
					work: join(options.directory, "work"),
					close: async () => void closed++,
				});
			},
		});
		expect(process.exitCode).toBe(1);
		expect({ opened, closed, calls }).toEqual({ opened: 0, closed: 0, calls: [] });
	} finally {
		process.exitCode = 0;
		await release();
		for (
			let [name, value] of [["CHOPIN_HOME", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("a connect checks the Chopin it would connect to against the one this machine paired with again under its lock, before asking anything", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = {
		state: process.env.CHOPIN_HOME,
		url: process.env.CHOPIN_URL,
		key: process.env.CHOPIN_POOL_KEY,
	};
	let asked: string[] = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			asked.push(new URL(request.url).pathname);
			return Response.json({ error: "not-found" }, { status: 404 });
		},
	});
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = `http://127.0.0.1:${chopin.port}`;
	process.env.CHOPIN_POOL_KEY = `chopin_pk_${"K".repeat(43)}`;
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	let opened = 0;
	let { host } = recordingHost(await mkdtemp(join(scratch, "home-")));
	// Another connect pairs this machine with another Chopin after this one's first look and before it
	// takes the lock: as this one reads the machine's support, which it does just before.
	let pairedMeanwhile = false;
	let support = {
		...SUPPORTED_HOST,
		get platform() {
			if (!pairedMeanwhile) {
				pairedMeanwhile = true;
				writeFileSync(
					join(directory, "machine.json"),
					JSON.stringify({
						servers: { "https://production.example": { token: "chopin_m_other", label: "pool-1" } },
					}),
					{ mode: 0o600 },
				);
			}
			return SUPPORTED_HOST.platform;
		},
	};
	try {
		await runCli(["connect", "--capability", "size:8", "--install", "true", "--", "agent"], {
			host,
			support,
			recipes: hostRecipes,
			openSandbox: async options => {
				opened++;
				return hostSandbox({ work: join(options.directory, "work") });
			},
		});
		expect(pairedMeanwhile, said).toBe(true);
		expect(process.exitCode).toBe(1);
		expect(said).toContain(
			"This machine is paired with https://production.example, and this connect would connect it to",
		);
		expect({ opened, asked }).toEqual({ opened: 0, asked: [] });
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
		chopin.stop(true);
		for (
			let [name, value] of [["CHOPIN_HOME", before.state], ["CHOPIN_URL", before.url], [
				"CHOPIN_POOL_KEY",
				before.key,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("connect --install-service refuses beside a running chopin, whose launches are in the state directory it would check, and installs nothing", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let home = await realpath(await mkdtemp(join(scratch, "home-")));
	let { host, calls } = recordingHost(home);
	// The running connector.
	let release = await lockWorkspace(directory, directory);
	let opened = 0;
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		await runCli([
			"connect",
			"--install-service",
			"--capability",
			"size:8",
			"--install",
			"true",
			"--",
			"agent",
		], {
			host,
			executable: process.execPath,
			support: { ...SUPPORTED_HOST, platform: "linux" },
			recipes: hostRecipes,
			openSandbox: async options => {
				opened++;
				return hostSandbox({ work: join(options.directory, "work") });
			},
		});
		expect(process.exitCode).toBe(1);
		expect(said).toContain("is already locked by a running connector");
		expect(opened).toBe(0);
		// The service manager was never asked, and no unit was written.
		expect(calls).toEqual([]);
		expect(existsSync(join(home, ".config"))).toBe(false);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
		await release();
		for (
			let [name, value] of [["CHOPIN_HOME", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("chopin windows sets up no machine under bun test, whatever stands in for its service manager, on any platform", async () => {
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		for (let args of [["setup", "--for", "chopin"], ["allow-ntlm"], ["smb-exception", "list"]]) {
			said = "";
			await runCli(["windows", ...args], { host });
			expect(process.exitCode).toBe(1);
			expect(said).toBe(
				"chopin doesn't set this machine up (chopin windows) under bun test "
					+ "(CHOPIN_TEST_NO_REAL_SERVICE is set). Nothing stands in for it: its tests call "
					+ "windowsCommand directly, on a machine CI makes for them.\n",
			);
			process.exitCode = 0;
		}
		expect(calls).toEqual([]);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
	}
});

test("what a person's own machine took is gone: its commands are unknown, and its options and variables refused, before anything runs", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = {
		state: process.env.CHOPIN_HOME,
		url: process.env.CHOPIN_URL,
		acp: process.env.CHOPIN_ACP_COMMAND,
	};
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	let opened = 0;
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	let run = async (argv: string[]) => {
		said = "";
		process.exitCode = 0;
		await runCli(argv, {
			host,
			executable: process.execPath,
			support: SUPPORTED_HOST,
			recipes: hostRecipes,
			openSandbox: async options => {
				opened++;
				return hostSandbox({ work: join(options.directory, "work") });
			},
		});
		return { code: process.exitCode, said };
	};
	try {
		for (let command of ["pair", "unpair", "update", "service"]) {
			let ran = await run([command]);
			expect(ran.code, command).toBe(2);
			expect(ran.said, command).toBe(
				`Unknown command: ${command}. ${HINT}\n`,
			);
		}
		let agent = ["--capability", "size:8", "--", "agent"];
		for (
			let given of [
				["--checkout", "/work/score"],
				["--key", `chopin_k_${"K".repeat(43)}`],
				["--label", "box"],
				["--planner", "https://chopin.example/doc"],
				["--keep-runs", "3"],
				["--sandbox-write", "/work"],
				["--sandbox-hide", "/work/secret"],
				["--base-dir", directory],
				["--skip-check"],
				["--no-planner-spare"],
				["--allow-downgrade"],
				["--yes"],
				// Every connect joins the pool, and an image is staged by init.
				["--pool"],
				["--prepare"],
			]
		) {
			let ran = await run(["connect", ...given, ...agent]);
			expect(ran.code, given[0]).toBe(2);
			expect(ran.said, given[0]).toBe(`Unknown option: ${given[0]}\n${HINT}\n`);
		}
		let status = await run(["status", "--base-dir", directory]);
		expect(status).toEqual({ code: 2, said: `Unknown option: --base-dir\n${HINT}\n` });
		// An agent's command comes only after --: CHOPIN_ACP_COMMAND says nothing.
		process.env.CHOPIN_ACP_COMMAND = JSON.stringify(["agent"]);
		let unnamed = await run(["connect", "--capability", "size:8"]);
		expect(unnamed.code).toBe(2);
		expect(unnamed.said).toBe(
			`${SELF} connect needs an agent. Name a built-in agent with --agent copilot or --agent atomic, or `
				+ `put an Agent Client Protocol (ACP) agent's command after --.\n${HINT}\n`,
		);
		// Nothing was paired, saved, opened or asked of the service manager.
		expect(opened).toBe(0);
		expect(calls).toEqual([]);
		for (let file of ["machine.json", "config.json"]) {
			expect(existsSync(join(directory, file)), file).toBe(false);
		}
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
		for (
			let [name, value] of [
				["CHOPIN_HOME", before.state],
				["CHOPIN_URL", before.url],
				["CHOPIN_ACP_COMMAND", before.acp],
			]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("an unknown command is named as the terminal shows it, pointing at the help, and no command shows the help as it is laid out", async () => {
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
		await runCli(["no-such\x1b[2J"], { host });
		expect(calls).toEqual([]);
		expect(process.exitCode).toBe(2);
		expect(said).toStartWith("Unknown command: no-such. Run `");
		expect(said).not.toContain("\x1b[2J");
		said = "";
		await runCli([], { host });
		expect(process.exitCode).toBe(2);
		expect(said).toStartWith("Usage:");
		// The help keeps its indentation.
		expect(said).toMatch(/\n {2}\S/);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
	}
});

test("--help or -h with any command, or chopin windows alone, shows the help and does nothing else", async () => {
	let shown = "";
	let log = console.log;
	console.log = (text: string) => {
		shown += `${text}\n`;
	};
	try {
		let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
		for (
			let argv of [
				["connect", "--help"],
				["init", "-h", "--agent", "atomic"],
				["status", "--help"],
				["windows", "setup", "--help"],
				["windows"],
			]
		) {
			shown = "";
			process.exitCode = 0;
			await runCli(argv, { host });
			expect(process.exitCode, argv.join(" ")).toBe(0);
			// Each command's own help: its usage, then the exit codes, and where the rest is.
			expect(shown, argv.join(" ")).toStartWith(`Usage: ${SELF} ${argv[0]} `);
			expect(shown, argv.join(" ")).toContain("\nExit codes:\n");
			expect(shown, argv.join(" ")).toEndWith(`Run \`${SELF} help\` for every command.\n`);
		}
		// init's help shows what init takes, and nothing only a boot's connect does.
		shown = "";
		await runCli(["init", "--help"], { host });
		expect(shown).toContain("\nOptions:\n  --agent AGENT_ID");
		expect(shown).not.toContain("Options for pairing at boot:");
		expect(shown).not.toContain("size:CORES");
		expect(shown).not.toContain("CHOPIN_POOL_KEY");
		expect(shown).not.toContain("--pool-resource-id");
		// A pool image's snapshot tools are init's to save.
		expect(shown).toContain("\n  --image-helper SOCKET ");
		expect(shown).toContain("\n  --snapshot-root DIRECTORY ");
		expect(shown).toContain("\n  --snapshot-image-size SIZE ");
		shown = "";
		await runCli(["connect", "--help"], { host });
		expect(shown).toContain("\nOptions:\n  --agent AGENT_ID");
		expect(shown).toContain("--capability size:CORES");
		expect(shown).toContain("\nOptions for pairing at boot:\n  --name MACHINE_NAME");
		expect(shown).toContain("\n  --pool-resource-id RESOURCE_ID\n");
		expect(shown).toContain("\n  --image-helper SOCKET ");
		expect(shown).toContain("\n  3     The VM already used its pairing token");
		// The whole help is `chopin help`'s.
		shown = "";
		await runCli(["help"], { host });
		expect(shown).toStartWith(`Usage: ${SELF} <command>`);
		// Each setting has one name: the image's snapshot settings are init's options, not variables.
		for (
			let gone of [
				"CHOPIN_POOL_RESOURCE_ID",
				"CHOPIN_IMAGE_HELPER",
				"CHOPIN_HOST_ATOMIC",
				"CHOPIN_SNAPSHOT_ROOT",
				"CHOPIN_SNAPSHOT_IMAGE_BYTES",
			]
		) {
			expect(shown).not.toContain(gone);
		}
		expect(calls).toEqual([]);
	} finally {
		console.log = log;
		process.exitCode = 0;
	}
});

test("each command's help is its usage, what it does, the sections it takes and the exit codes, word for word", async () => {
	let shown = "";
	let { host } = recordingHost(await mkdtemp(join(scratch, "home-")));
	let help = async (...argv: string[]) => {
		shown = "";
		process.exitCode = 0;
		await runCli(argv, { host });
		expect(process.exitCode, argv.join(" ")).toBe(0);
		return shown;
	};
	// Every command's help ends with the exit codes the guide documents, and where the rest is.
	let ending = [
		"Exit codes:",
		"  0     The command succeeded.",
		"  1     The command ran and failed, or a value it was given can't be used,",
		"        such as an --env, --capability, or --install-from folder that isn't",
		"        valid. The message says why and what to do.",
		"  2     The command was called wrongly: no command, an unknown command,",
		"        option, or built-in agent, a missing value, no agent, or an option",
		"        init or a prepared boot doesn't take. The message says what to change.",
		"  3     The VM already used its pairing token, Chopin refused to pair it again",
		"        after a lost answer, or the VM can't register its helper key any more.",
		"        Stop retrying; the scaler replaces the VM.",
		"  130   Interrupted by a second Ctrl+C while stopping.",
		"  3010  windows setup enabled a Windows feature that requires a reboot; restart",
		"        and re-run the same command.",
		"",
		`Run \`${SELF} help\` for every command.`,
		"",
	].join("\n");
	let log = console.log;
	console.log = (text: string) => {
		shown += `${text}\n`;
	};
	try {
		// The whole help ends with the same exit codes.
		expect(await help("help")).toEndWith(`${ending.slice(0, ending.indexOf("\n\nRun"))}\n`);
		expect(await help("status", "--help")).toBe(
			[
				`Usage: ${SELF} status [--json]`,
				"",
				"Shows chopin version, server URL, pairing state, sandbox support, active",
				"connector, recent startup failures, service status, and log path. If",
				"--json is set, prints JSON.",
				"",
				ending,
			].join("\n"),
		);
		expect(await help("windows", "setup", "--help")).toBe(
			[
				`Usage: ${SELF} windows setup --for LOCAL_USER`,
				"",
				"Runs one-time elevated Windows setup (administrator shell or SYSTEM) for",
				"LOCAL_USER (a non-administrator local user): installs the session helper",
				"and checkout projection, turns on Host Networking Service",
				"(Containers-HNS) and Projected File System (Client-ProjFS), and refuses",
				"NT LAN Manager (NTLM) sign-ins to file shares. Re-running repairs or",
				"finishes setup.",
				"",
				"Windows setup options:",
				"  --for LOCAL_USER              Required. Non-administrator local user chopin",
				"                                runs as.",
				"",
				ending,
			].join("\n"),
		);
		// What init and connect both take, in each one's help.
		let options = [
			"  --capability LABEL            Repeatable. Extra machine capability (for",
			"                                example, tool:cuda). chopin adds OS and",
			"                                architecture labels (such as os:linux or",
			"                                os:windows, and arch:x64) automatically and",
			"                                refuses os:* or arch:* here.",
			"  --planner-command COMMAND     Command that runs document Planners here.",
			"  --planner-uses SERVICE        Repeatable. A hosted service the Planner",
			"                                command uses: relay-git, github-tools",
			"                                (needs relay-git and takes effect only",
			"                                where pushes route through Chopin's git",
			"                                proxy and the server offers pull request",
			"                                tools), relay-git-header (needs relay-git;",
			"                                git gets the relay's key in a header, never",
			"                                in a URL), or relay-credentials. Requires",
			"                                --planner-command.",
			"  --env KEY=VALUE               Repeatable. Saves a non-secret environment",
			"                                variable in config.json for every launch's",
			"                                agent and Planner. Refuses CHOPIN_* and PATH.",
			"  --install COMMAND             Repeatable. Runs once with Node.js and npm to",
			"                                install a custom agent into tools.",
			"  --planner-install COMMAND     Repeatable. Runs once with Node.js and npm to",
			"                                install the Planner command into tools.",
			"  --install-from DIRECTORY      Mounts a read-only copy of DIRECTORY at",
			"                                /install-from while building tools. Requires",
			"                                --install or --planner-install.",
			"  --sandbox-host HOST           Repeatable. Allows sandboxed agents to reach",
			"                                HOST, *.HOST, or HOST:PORT beyond the built-in",
			"                                allowlist.",
			"  --image-helper SOCKET         Absolute path of the Unix socket of a Linux",
			"                                pool image's privileged helper. The VM pairs",
			"                                through it when Chopin has snapshot images",
			"                                on, and snapshots use it.",
			"  --snapshot-root DIRECTORY     Absolute path of a Linux pool image's",
			"                                root-owned snapshot disk, with its snapshot",
			"                                engine at DIRECTORY/engine/bin/atomic.",
			"                                Requires --image-helper. Without it, Planners",
			"                                save no snapshots and no base is built here.",
			"  --snapshot-image-size SIZE    Size of a repository base image built on this",
			"                                machine, in bytes or GiB, such as 64GiB: at",
			"                                least 1 GiB, in whole 4096-byte blocks.",
			"                                Requires --snapshot-root.",
			"  --guest-size CPUS:MEMORY_MIB  Size of each guest virtual machine on a Linux",
			"                                pool machine, such as 4:8192. With it,",
			"                                repository bases are built in guest machines.",
			"                                Requires --snapshot-root.",
		];
		let agent = [
			"  --agent AGENT_ID              Built-in agent recipe (copilot, atomic). Pass",
			"                                extra arguments after --, or omit --agent and",
			"                                pass a custom ACP command after --.",
		];
		let environment = [
			"  CHOPIN_URL       Chopin server origin (HTTPS, or HTTP on loopback) for init",
			"                   and connect; saved for status and the service. Default:",
			"                   https://chopin.githubnext.com.",
			"  CHOPIN_HOME      State directory for machine token, locks, and launch or",
			"                   Planner folders. Default: $XDG_STATE_HOME/chopin/connector",
			"                   (~/.local/state/chopin/connector).",
		];
		// init's leaves out the size, which only a boot's connect takes, and what only pairing reads
		// from the environment, each entry with every line under it, the last one in its section too.
		expect(await help("init", "--help")).toBe(
			[
				`Usage: ${SELF} init [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]`,
				"",
				"Stages this pool machine's image: installs MXC, checks that launches run",
				"isolated, builds the agents' tools, and saves the settings connect runs",
				"at boot. Pairs nothing, installs no service, and contacts no server.",
				"",
				"Options:",
				...agent,
				...options,
				"",
				"Environment:",
				...environment,
				"",
				"Example:",
				"  Stage a pool machine image:",
				`    CHOPIN_URL=https://chopin.example ${SELF} init --agent atomic`,
				"  Stage a Linux pool image with its snapshot disk and image helper:",
				`    CHOPIN_URL=https://chopin.example ${SELF} init --agent atomic \\`,
				"      --snapshot-root /var/lib/chopin-snapshots \\",
				"      --image-helper /run/chopin-images.sock --snapshot-image-size 64GiB",
				"",
				ending,
			].join("\n"),
		);
		let connect = await help("connect", "--help");
		expect(connect).toStartWith(
			[
				`Usage: ${SELF} connect [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]`,
				"",
				"Pairs this machine into Chopin's pool if needed and runs Agent Client",
				"Protocol (ACP) launches placed on it. On a machine init staged, pass",
				"only the connect-only options and --capability size:CORES.",
				"",
				"Options:",
				...agent,
				"  --capability size:CORES       Pool machine size in CPU cores (positive",
				"                                integer). Required once by connect; init takes",
				"                                none, as one image serves every size.",
				...options,
				"",
				"Options for pairing at boot:",
				"  --name MACHINE_NAME           Machine label used when pairing. Default: host",
				"                                name.",
			].join("\n"),
		);
		expect(connect).toContain(
			[
				"",
				"Environment:",
				...environment,
				"  CHOPIN_POOL_KEY  One-time operator pairing key for non-Azure machines. Never",
				"                   pass on the command line; mutually exclusive with --attest.",
				"",
				"Example:",
				"  Boot and register a prepared 8-core Azure VM:",
				`    ${SELF} connect --attest AUDIENCE --name linux-01 --capability size:8 \\`,
				"      --install-service",
				"",
				ending,
			].join("\n"),
		);
		expect(connect).toEndWith(ending);
	} finally {
		console.log = log;
		process.exitCode = 0;
	}
});

test("--help after -- belongs to the agent's command, not chopin's", async () => {
	let said = "";
	let write = process.stderr.write.bind(process.stderr);
	let log = console.log;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	console.log = (text: string) => {
		said += `${text}\n`;
	};
	let before = process.env.CHOPIN_HOME;
	try {
		let { host } = recordingHost(await mkdtemp(join(scratch, "home-")));
		for (let argv of [["status", "--", "--help"], ["init", "--pool", "--", "--help"]]) {
			process.env.CHOPIN_HOME = join(scratch, `never-made-${argv.join("-")}`);
			said = "";
			process.exitCode = 0;
			await runCli(argv, { host });
			// Refused as chopin's words read without what follows --, not answered with the help.
			expect(process.exitCode, argv.join(" ")).toBe(2);
			expect(said, argv.join(" ")).not.toContain("Usage:");
			expect(said, argv.join(" ")).toEndWith(`${HINT}\n`);
		}
	} finally {
		process.stderr.write = write;
		console.log = log;
		process.exitCode = 0;
		if (before === undefined) delete process.env.CHOPIN_HOME;
		else process.env.CHOPIN_HOME = before;
	}
});

test(
	"connect --install-service on a prepared image checks what was staged and opens its sandboxes as the boot does, installing nothing once it changed, and asks Chopin for no work before the service does",
	async () => {
		/** The tools the boot's connect called, in order. */
		let tools: string[] = [];
		/** Whether each connection it registered said it runs Planners. */
		let runsPlanners: boolean[] = [];
		// Chopin, as far as a connection that stops once it is connected needs it.
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/connections") {
					runsPlanners.push(request.headers.get(CONNECTOR_PLANNER_COMMAND_HEADER) === "1");
					return Response.json({ token: "connection-token" });
				}
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let server = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				server.setRequestHandler(CallToolRequestSchema, async request => {
					tools.push(request.params.name);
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
		let directory = await mkdtemp(join(scratch, "state-"));
		let before = { state: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
		process.env.CHOPIN_HOME = directory;
		delete process.env.CHOPIN_URL;
		// What the image's init saved, with an agent that answers its start check.
		let write = (version: string) =>
			writeFile(
				join(directory, "config.json"),
				JSON.stringify({
					connect: {
						server: url,
						command: [process.execPath, join(import.meta.dir, "testing", "fake-agent.ts")],
						install: ["true"],
						// A pool image's Planner command, whose poll a serving connector asks beside the work's.
						plannerCommand: [process.execPath, "--version"],
						pool: true,
						capabilities: ["tool:cuda"],
						prepared: { version, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
					},
				}),
			);
		await writeFile(
			join(directory, "machine.json"),
			JSON.stringify({
				servers: { [url]: { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true } },
			}),
		);
		let home = await realpath(await mkdtemp(join(scratch, "home-")));
		let { host, calls: ran } = recordingHost(home, {
			answer: line =>
				line === "systemctl --user show --property=Version"
					? { stdout: "Version=255\n" }
					: line.startsWith("loginctl show-user")
					? { stdout: "yes\n" }
					: line.startsWith("systemctl --user is-active")
					? { code: 3, stdout: "inactive\n" }
					: undefined,
		});
		let opened: Array<{ prepared?: boolean }> = [];
		// The boot's connect: given no settings but the size the VM was made for.
		let boot = () =>
			runCli(["connect", "--install-service", "--capability", "size:8"], {
				host,
				executable: process.execPath,
				// Not run as its service, as a boot's connect isn't: nothing holds its agents together yet.
				cap: () => ({ reason: "not-service" }),
				support: { ...SUPPORTED_HOST, platform: "linux" },
				recipes: hostRecipes,
				openSandbox: async options => {
					opened.push(options.prepared ? { prepared: true } : {});
					return hostSandbox({ work: join(options.directory, "work") });
				},
			});
		let said = "";
		let stdout = process.stdout.write.bind(process.stdout);
		let stderr = process.stderr.write.bind(process.stderr);
		let hear = ((chunk: string | Uint8Array) => {
			said += String(chunk);
			return true;
		}) as typeof process.stderr.write;
		process.stdout.write = hear;
		process.stderr.write = hear;
		try {
			await write("0.0.1");
			await boot();
			expect(process.exitCode).toBe(1);
			expect(said).toContain(
				`prepared by chopin 0.0.1, and this is chopin ${VERSION}, so nothing started`,
			);
			expect({ opened, ran }).toEqual({ opened: [], ran: [] });
			// What was staged is this chopin's: its connect, then its service's check, open them prepared,
			// building and installing nothing, and the service is installed with the stand-in it was given
			// for this machine's service manager.
			process.exitCode = 0;
			await write(VERSION);
			await boot();
			expect(process.exitCode, said).toBe(0);
			// What it says of the machine's limits tells it of the service it installs, not to install one.
			expect(said).toContain(
				"together: chopin doesn't run as its background service. The service this command installs holds them to it.",
			);
			expect(said).not.toContain("To hold them to it, run chopin as its service");
			expect(opened, said).toEqual([{ prepared: true }, { prepared: true }]);
			expect(ran).toEqual([
				"systemctl --user show --property=Version",
				"loginctl show-user ada --property=Linger --value",
				"systemctl --user is-active chopin.service",
				"systemctl --user daemon-reload",
				"systemctl --user enable --now chopin.service",
			]);
			let unit = await readFile(join(home, ".config", "systemd", "user", "chopin.service"), "utf8");
			expect(unit.match(/^ExecStart=.*$/m)?.[0]).toBe(
				`ExecStart="${process.execPath}" "connect" "--service"`,
			);
			expect(unit).toContain(`Environment="CHOPIN_HOME=${await realpath(directory)}"\n`);
			// It proved it pairs and reaches Chopin, and asked for no work or Planner: one it took would
			// lease this VM's runner for a launch it then left, as the service only starts after it.
			expect(tools).toEqual(["disconnect_workspace"]);
			// Nor does it say it runs Planners, so Chopin places none on it meanwhile.
			expect(runsPlanners).toEqual([false]);
		} finally {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
			process.exitCode = 0;
			await chopin.stop(true);
			for (
				let [name, value] of [["CHOPIN_HOME", before.state], [
					"CHOPIN_URL",
					before.url,
				]]
			) {
				if (value === undefined) delete process.env[name!];
				else process.env[name!] = value;
			}
		}
	},
	60_000,
);

test.skipIf(process.platform !== "linux")(
	"connect --install-service and --service on a prepared MXC image with an absent helper omit OOM pinning and snapshot tools when snapshot images are off",
	async () => {
		let directory = await mkdtemp(join(scratch, "state-off-"));
		let home = await realpath(await mkdtemp(join(scratch, "home-off-")));
		let missingHelper = join(directory, "images.sock.stopped");
		let versionCalls = 0;
		let connectionHeaders: Array<{ capabilities: string | null; snapshotKeys: string | null }> = [];
		let stopService: (() => void) | undefined;
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/version") {
					versionCalls++;
					return Response.json({
						protocol: { min: 2, max: CONNECTOR_PROTOCOL },
						version: VERSION,
						snapshotImages: false,
					});
				}
				if (path === "/api/connector/pairings") {
					return Response.json({ token: `chopin_m_${"P".repeat(43)}` });
				}
				if (path === "/api/connector/connections") {
					connectionHeaders.push({
						capabilities: request.headers.get(CONNECTOR_CAPABILITIES_HEADER),
						snapshotKeys: request.headers.get(CONNECTOR_SNAPSHOT_KEYS_HEADER),
					});
					return Response.json({ token: "conn" });
				}
				if (path === "/connector/mcp") {
					let server = new Server({ name: "fake-chopin", version: "1" }, {
						capabilities: { tools: {} },
					});
					server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
					server.setRequestHandler(CallToolRequestSchema, async request => {
						if (request.params.name === "wait_for_work") stopService?.();
						return { content: [{ type: "text", text: "{}" }] };
					});
					let transport = new WebStandardStreamableHTTPServerTransport({
						sessionIdGenerator: undefined,
						enableJsonResponse: true,
					});
					await server.connect(transport);
					return transport.handleRequest(request);
				}
				return new Response(null, { status: 404 });
			},
		});
		let url = `http://127.0.0.1:${chopin.port}`;
		let before = {
			state: process.env.CHOPIN_HOME,
			url: process.env.CHOPIN_URL,
			key: process.env.CHOPIN_POOL_KEY,
		};
		process.env.CHOPIN_HOME = directory;
		process.env.CHOPIN_URL = url;
		process.env.CHOPIN_POOL_KEY = POOL_KEY;
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({
				connect: {
					server: url,
					command: [process.execPath, join(import.meta.dir, "testing", "fake-agent.ts")],
					install: ["true"],
					planners: [],
					plannerCommand: [process.execPath, "--version"],
					pool: true,
					capabilities: ["image:v1"],
					env: {},
					image: {
						imageHelper: missingHelper,
						snapshotRoot: join(directory, "missing-snapshot-root"),
						snapshotImageBytes: 64 * 1024 ** 3,
					},
					prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
				},
			}),
		);
		let { host } = recordingHost(home, {
			answer: line =>
				line === "systemctl --user show --property=Version"
					? { stdout: "Version=255\n" }
					: line.startsWith("loginctl show-user")
					? { stdout: "yes\n" }
					: line.startsWith("systemctl --user is-active")
					? { code: 3, stdout: "inactive\n" }
					: undefined,
		});
		let pinsPassed: boolean[] = [];
		let stdout = process.stdout.write.bind(process.stdout);
		let stderr = process.stderr.write.bind(process.stderr);
		let said = "";
		let hear = ((chunk: string | Uint8Array) => {
			said += String(chunk);
			return true;
		}) as typeof process.stderr.write;
		process.stdout.write = hear;
		process.stderr.write = hear;
		try {
			process.exitCode = undefined;
			await runCli(["connect", "--install-service", "--capability", "size:8"], {
				host,
				executable: process.execPath,
				cap: (_service, _appId, options) => {
					pinsPassed.push(options?.pin !== undefined);
					return { reason: "not-service" };
				},
				support: { ...SUPPORTED_HOST, platform: "linux" },
				recipes: hostRecipes,
				openSandbox: async options => ({
					...hostSandbox({ work: join(options.directory, "work") }),
					report: { engine: "mxc" as const },
				}),
			});
			expect(process.exitCode ?? 0, said).toBe(0);
			expect(versionCalls).toBe(2);
			expect(pinsPassed).toEqual([false]);
			let machine = JSON.parse(await readFile(join(directory, "machine.json"), "utf8"));
			expect(machine.servers[url].withoutHelper).toBe(true);
			let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
			expect(config.connect.image.imageHelper).toBe(missingHelper);
			expect(config.service.settings.image.imageHelper).toBe(missingHelper);
			// Now start the installed --service with report.engine === "mxc" and a missing snapshotRoot:
			// hostSnapshotPaths must receive undefined (not image), pinOom must stay omitted, no
			// snapshot-keys header is sent, and no /api/connector/version call is made.
			versionCalls = 0;
			let stopped = false;
			stopService = () => {
				if (stopped) return;
				stopped = true;
				process.emit("SIGINT");
			};
			let sigintBefore = process.listeners("SIGINT");
			process.exitCode = undefined;
			try {
				await runCli(["connect", "--service"], {
					host,
					executable: process.execPath,
					cap: (_service, _appId, options) => {
						pinsPassed.push(options?.pin !== undefined);
						return { cpu: true, set() {}, used: () => undefined };
					},
					support: { ...SUPPORTED_HOST, platform: "linux" },
					recipes: hostRecipes,
					openSandbox: async options => ({
						...hostSandbox({ work: join(options.directory, "work") }),
						report: { engine: "mxc" as const },
					}),
				});
			} finally {
				for (let listener of process.listeners("SIGINT")) {
					if (!sigintBefore.includes(listener)) process.removeListener("SIGINT", listener);
				}
			}
			expect(process.listeners("SIGINT")).toEqual(sigintBefore);
			expect(process.exitCode ?? 0, said).toBe(0);
			expect(versionCalls).toBe(0);
			expect(pinsPassed).toEqual([false, false]);
			expect(connectionHeaders.at(-1)?.capabilities).toContain("image:v1");
			expect(connectionHeaders.at(-1)?.snapshotKeys).toBeNull();
		} finally {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
			process.exitCode = 0;
			await chopin.stop(true);
			for (
				let [name, value] of [
					["CHOPIN_HOME", before.state],
					["CHOPIN_URL", before.url],
					["CHOPIN_POOL_KEY", before.key],
				]
			) {
				if (value === undefined) delete process.env[name!];
				else process.env[name!] = value;
			}
		}
	},
);

/**
 * A pool connect, as its installed service runs it, of a machine that hands Chopin's keys over in
 * memory: the image's snapshot tools root's, swap off, no core dumps, and its user's runtime folder in
 * memory, with an engine whose help, as on a cold boot, takes a second. The keys header of each
 * connection and base build request, in order.
 */
async function connectHandingKeys(options: {
	plannerCommand: string[];
	capabilities: string[];
	/**
	 * A base build job Chopin hands the first time it is asked: the service stops once its build's
	 * end is reported, not at its first wait for work.
	 */
	job?: () => Record<string, unknown>;
}) {
	let directory = await mkdtemp(join(scratch, "state-keys-"));
	let home = await realpath(await mkdtemp(join(scratch, "home-keys-")));
	let root = await realpath(await mkdtemp(join(scratch, "snapshots-")));
	let runtime = await realpath(await mkdtemp(join(scratch, "runtime-")));
	let engine = join(root, "engine", "bin", "atomic");
	await mkdir(join(root, "engine", "bin"), { recursive: true });
	await writeFile(
		engine,
		"#!/bin/sh\nsleep 1\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
		{ mode: 0o755 },
	);
	await mkdir(join(root, "staging"), { mode: 0o700 });
	let helper = join(root, "images.sock");
	// The image helper, which records each request and refuses it.
	let helped: unknown[] = [];
	let images = Bun.listen({
		unix: helper,
		socket: {
			data(socket, data) {
				helped.push(JSON.parse(data.toString("utf8").split("\n")[0]!));
				socket.end('{"ok":false,"op":"create","code":"stand-in","message":"stand-in"}\n');
			},
		},
	});
	let results: unknown[] = [];
	let job = options.job;
	let real = {
		lstat: HOST_FACTS.lstat,
		statfs: HOST_FACTS.statfs,
		swaps: HOST_FACTS.swaps,
		corePattern: HOST_FACTS.corePattern,
		limits: HOST_FACTS.limits,
	};
	let rootOwned = (path: string) =>
		path === helper || path === engine || root.startsWith(path)
		|| path.startsWith(`${root}/engine`);
	Object.assign(HOST_FACTS, {
		lstat: (path: string) => {
			let found = real.lstat(path);
			if (!rootOwned(path)) return found;
			let mode = path === helper ? 0o660 : 0o755;
			return Object.assign(Object.create(Object.getPrototypeOf(found)), found, {
				uid: 0,
				mode: (found.mode & ~0o7777) | mode,
				isSocket: () => path === helper,
			});
		},
		statfs: (path: string) => ({ type: path.startsWith(runtime) ? 0x01021994 : 0xef53 }),
		swaps: () => "Filename\tType\tSize\tUsed\tPriority\n",
		corePattern: () => "core\n",
		limits: () => "Max core file size        0                    0                    bytes\n",
	});
	let keys: Array<[string, string | null]> = [];
	let stopService: (() => void) | undefined;
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/version") {
				return Response.json({
					protocol: { min: 2, max: CONNECTOR_PROTOCOL },
					version: VERSION,
					snapshotImages: true,
					snapshotImagesOs: ["linux"],
					baseBuilds: true,
				});
			}
			if (path === "/api/connector/pairings") {
				return Response.json({ token: `chopin_m_${"P".repeat(43)}` });
			}
			if (path === "/api/connector/connections" || path === "/api/connector/base-build") {
				keys.push([path, request.headers.get(CONNECTOR_SNAPSHOT_KEYS_HEADER)]);
				if (path === "/api/connector/base-build" && job) {
					let answer = job();
					job = undefined;
					return Response.json(answer);
				}
				return path === "/api/connector/base-build"
					? new Response(null, { status: 204 })
					: Response.json({ token: "conn" });
			}
			if (path === "/api/connector/base-build/result") {
				results.push(await request.json());
				stopService?.();
				return new Response(null, { status: 204 });
			}
			if (path === "/connector/mcp") {
				let server = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				server.setRequestHandler(CallToolRequestSchema, async request => {
					if (request.params.name === "wait_for_work" && !options.job) stopService?.();
					return { content: [{ type: "text", text: "{}" }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			}
			return new Response(null, { status: 404 });
		},
	});
	let url = `http://127.0.0.1:${chopin.port}`;
	let before = {
		state: process.env.CHOPIN_HOME,
		url: process.env.CHOPIN_URL,
		key: process.env.CHOPIN_POOL_KEY,
		runtime: process.env.XDG_RUNTIME_DIR,
	};
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = url;
	process.env.CHOPIN_POOL_KEY = POOL_KEY;
	process.env.XDG_RUNTIME_DIR = runtime;
	let settings = {
		server: url,
		command: [process.execPath, join(import.meta.dir, "testing", "fake-agent.ts")],
		install: ["true"],
		planners: [],
		plannerCommand: options.plannerCommand,
		pool: true,
		capabilities: options.capabilities,
		env: {},
		image: { imageHelper: helper, snapshotRoot: root, snapshotImageBytes: 64 * 1024 ** 3 },
		prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
	};
	// Installed as a pool image's boot installs it: its service runs that connect.
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: settings,
			service: {
				executable: process.execPath,
				directory,
				version: VERSION,
				installedAt: Date.now(),
				settings,
			},
		}),
	);
	let { host } = recordingHost(home, {
		answer: line =>
			line === "systemctl --user show --property=Version"
				? { stdout: "Version=255\n" }
				: line.startsWith("loginctl show-user")
				? { stdout: "yes\n" }
				: line.startsWith("systemctl --user is-active")
				? { code: 3, stdout: "inactive\n" }
				: undefined,
	});
	let stdout = process.stdout.write.bind(process.stdout);
	let stderr = process.stderr.write.bind(process.stderr);
	let said = "";
	let hear = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	process.stdout.write = hear;
	process.stderr.write = hear;
	let sigintBefore = process.listeners("SIGINT");
	let stopped = false;
	stopService = () => {
		if (stopped) return;
		stopped = true;
		process.emit("SIGINT");
	};
	try {
		process.exitCode = undefined;
		await runCli(["connect", "--service"], {
			host,
			executable: process.execPath,
			cap: () => ({ cpu: true, set() {}, used: () => undefined }),
			support: { ...SUPPORTED_HOST, platform: "linux" },
			recipes: hostRecipes,
			trustHelper: socket => socket === helper,
			// The image's blueprint runner, root's on a pool image, stood in for.
			builderBlueprint: () => ({}) as ReturnType<typeof builderBlueprint>,
			openSandbox: async sandbox => ({
				...hostSandbox({ work: join(sandbox.directory, "work") }),
				report: { engine: "mxc" as const },
			}),
		});
		return { code: process.exitCode ?? 0, keys, said, helped, results };
	} finally {
		images.stop(true);
		for (let listener of process.listeners("SIGINT")) {
			if (!sigintBefore.includes(listener)) process.removeListener("SIGINT", listener);
		}
		Object.assign(HOST_FACTS, real);
		process.stdout.write = stdout;
		process.stderr.write = stderr;
		process.exitCode = 0;
		await chopin.stop(true);
		for (
			let [name, value] of [
				["CHOPIN_HOME", before.state],
				["CHOPIN_URL", before.url],
				["CHOPIN_POOL_KEY", before.key],
				["XDG_RUNTIME_DIR", before.runtime],
			]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
}

test.skipIf(process.platform !== "linux")(
	"a pool connect that hands Chopin's keys over in memory waits for its snapshot engine's answer on key files, so its first request already says so",
	async () => {
		let { code, keys, said } = await connectHandingKeys({
			plannerCommand: [process.execPath, "--version"],
			capabilities: ["size:8"],
		});
		expect(code, said).toBe(0);
		expect(keys[0], said).toEqual(["/api/connector/connections", "memory"]);
	},
	60_000,
);

test.skipIf(process.platform !== "linux")(
	"a pool connect that only builds bases, with no Planner command, says it keeps keys in memory on its first base build request",
	async () => {
		let { code, keys, said } = await connectHandingKeys({
			plannerCommand: [],
			capabilities: ["size:8", "image:v1"],
		});
		expect(code, said).toBe(0);
		let builds = keys.filter(([path]) => path === "/api/connector/base-build");
		expect(builds.length, said).toBeGreaterThan(0);
		expect(builds[0], said).toEqual(["/api/connector/base-build", "memory"]);
	},
	60_000,
);

test.skipIf(process.platform !== "linux")(
	"a pool connect hands its base builder the key folder it made, so a base Chopin seals under a key is built, not let go of",
	async () => {
		let baseId = "0b6c8f1e-2f6d-4a3e-9c1d-7e5f4a3b2c1d";
		let leaseId = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
		let { code, said, helped, results } = await connectHandingKeys({
			plannerCommand: [],
			capabilities: ["size:8", "image:v1"],
			job: () => {
				let half = new Date(Date.now() + 30 * 60_000).toISOString();
				return {
					lease: { v: 1 },
					leaseId,
					baseId,
					commit: "a".repeat(40),
					os: "linux",
					image: "v1",
					expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
					expiresInMs: 60 * 60_000,
					repository: { id: "R_kgDOabc123", owner: "octo", name: "repo" },
					github: { token: "ghs_clone", expiresAt: half },
					store: {
						url: `https://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}`,
						host: "account.blob.core.windows.net",
						credential: { type: "azure-sas", sas: "sv=1", expiresAt: half },
					},
					encryption: {
						base: { version: 1, key: Buffer.alloc(32, 7).toString("base64url") },
					},
				};
			},
		});
		expect(code, said).toBe(0);
		// Its build began: it asked the image helper for the base's image, which the stand-in refused.
		expect(helped[0], said).toMatchObject({ op: "create" });
		expect(said).not.toContain("can't keep Chopin's encryption keys");
		expect(results).toEqual([{ lease: leaseId, failed: true }]);
	},
	60_000,
);

test("a connect whose agent fails its start check lets go of its sandbox and the base dir", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let opened = 0;
	let closed = 0;
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		await runCli(
			[
				"connect",
				"--capability",
				"size:8",
				"--install-service",
				"--install",
				"true",
				"--",
				"no-such-agent",
			],
			{
				host,
				executable: process.execPath,
				support: SUPPORTED_HOST,
				recipes: hostRecipes,
				openSandbox: async options => {
					opened++;
					return hostSandbox({
						work: join(options.directory, "work"),
						close: async () => void closed++,
					});
				},
			},
		);
		expect(process.exitCode).toBe(1);
		expect({ opened, closed, calls }).toEqual({ opened: 1, closed: 1, calls: [] });
		// Nothing holds the base dir: another connector takes it.
		await (await lockWorkspace(directory, directory))();
	} finally {
		process.exitCode = 0;
		for (
			let [name, value] of [["CHOPIN_HOME", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("a connect removes what guest launches of a connector that crashed left, once its sandbox has ended what that one left running, before it takes any work", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	// What a connector killed mid-launch left: a guest run's folder, with its token, and a guest
	// Planner's disk.
	let left = join(directory, "guests", "run-1-0123456789ab");
	await mkdir(join(left, "launch.tokens"), { recursive: true });
	await writeFile(join(left, "launch.tokens", "github"), `ghs_${"L".repeat(36)}`);
	await mkdir(join(directory, "guests", "planners"), { recursive: true });
	await writeFile(join(directory, "guests", "planners", "D_1.disk"), "");
	let before = { state: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_HOME = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let leftAsItOpened: boolean | undefined;
	let forgotten: string[] = [];
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		// It fails its agent's start check, before it pairs or asks Chopin anything.
		await runCli(
			[
				"connect",
				"--capability",
				"size:8",
				"--install-service",
				"--install",
				"true",
				"--",
				"no-such-agent",
			],
			{
				host,
				executable: process.execPath,
				support: SUPPORTED_HOST,
				recipes: hostRecipes,
				openSandbox: async options => {
					leftAsItOpened = existsSync(join(directory, "guests"));
					return hostSandbox({
						work: join(options.directory, "work"),
						forgetDisk: async disk => void forgotten.push(disk),
					});
				},
			},
		);
		// Its sandbox ends what the dead connector left running first, which may hold the folders.
		expect(leftAsItOpened).toBe(true);
		expect(existsSync(join(directory, "guests"))).toBe(false);
		expect(forgotten).toEqual([join(directory, "guests", "planners", "D_1.disk")]);
		expect(calls).toEqual([]);
	} finally {
		process.exitCode = 0;
		for (
			let [name, value] of [["CHOPIN_HOME", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});
