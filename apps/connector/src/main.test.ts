import { afterAll, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_POOL_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	CONNECTOR_VERSION_HEADER,
} from "@chopin/protocol/connector";
import { installService, type ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { refusalWords, runCli } from "./main";
import { answerTokens } from "./testing/github-grant";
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
	+ "Run `chopin update 0.1.3`, then connect again.";

/**
 * `connect` against a fake Chopin that refuses the connector's version at `refuse`: the pairing
 * request or the first connector call. With `refuse` "nothing" it connects, and the connector
 * gets a Ctrl-C at its first wait for work. Records each request with the version headers it
 * carried.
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
			// A pool machine pairs at once with its pool pairing key.
			if (
				path === "/api/connector/pairings"
				&& (await request.clone().json() as { pool?: unknown }).pool === true
			) {
				return Response.json({ token: `chopin_m_${"P".repeat(43)}` });
			}
			if (path === "/api/connector/pairings") {
				return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
			}
			if (path === "/api/connector/pairings/pairing/claim") {
				return Response.json({ token: `chopin_m_${"M".repeat(43)}` });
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
		"connect",
		...args ?? [await checkout(), "--", "agent"],
	], {
		// Outside any checkout: connect registers only the checkouts it is given.
		cwd: scratch,
		env: {
			...process.env,
			CHOPIN_URL: url,
			CHOPIN_CONNECTOR_STATE_DIR: directory,
			// What the connector says of running others' work apart, as it says it outside tests.
			CHOPIN_TEST_GUESTS: "1",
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

test("connect --pool pairs with the pool pairing key from its environment, never a browser, saves no key, and says on every request what the machine is", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	let started = await connect(
		"nothing",
		["--pool", "--capability", "tool:verus", "--capability", "size:8", "--", "agent"],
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
		},arch:${process.arch},tool:verus,size:8`,
	});
	let config = await readFile(join(started.directory, "config.json"), "utf8");
	expect(JSON.parse(config).connect).toMatchObject({
		pool: true,
		capabilities: ["tool:verus", "size:8"],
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
	// A checkout it is given is refused: nothing of one person's is kept there.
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
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("pool, which runs everyone's work");
	expect(refused.requests).toEqual([]);
});

test("connect --pool refuses a checkout or --sandbox-write, and pairs with nothing but a pool pairing key, before it asks Chopin anything", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
	let given = await connect("pairing", ["--pool", await checkout(), "--", "agent"], undefined, {
		CHOPIN_POOL_KEY: key,
	});
	expect(given.code).toBe(1);
	expect(given.stderr).toContain("--pool takes no --checkout");
	let writes = await connect(
		"pairing",
		["--pool", "--sandbox-write", scratch, "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
	);
	expect(writes.stderr).toContain("--pool takes no --sandbox-write");
	let none = await connect("pairing", ["--pool", "--capability", "size:8", "--", "agent"]);
	expect(none.code).toBe(1);
	expect(none.stderr).toContain("pool pairing key in CHOPIN_POOL_KEY, which isn't set");
	let wrong = await connect("pairing", ["--pool", "--", "agent"], undefined, {
		CHOPIN_POOL_KEY: `chopin_k_${"K".repeat(43)}`,
	});
	expect(wrong.stderr).toContain("CHOPIN_POOL_KEY isn't a pool pairing key");
	let attested = await connect(
		"pairing",
		["--pool", "--attest", "api://chopin-pool", "--", "agent"],
		undefined,
		{
			CHOPIN_POOL_KEY: key,
		},
	);
	expect(attested.stderr).toContain("give one of them");
	let unpooled = await connect("pairing", ["--attest", "api://chopin-pool", "--", "agent"]);
	expect(unpooled.stderr).toContain(
		"--attest pairs a pool machine with its VM's identity; add --pool.",
	);
	let unattested = await connect(
		"pairing",
		["--pool", "--attest-client-id", "pool-client", "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
	);
	expect(unattested.stderr).toContain(
		"--attest-client-id names the identity --attest pairs with; add --attest.",
	);
	let capability = await connect("pairing", ["--capability", "os:windows", "--", "agent"]);
	expect(capability.stderr).toContain("chopin names this machine's OS");
	for (let refused of [given, writes, none, wrong, attested, unpooled, unattested, capability]) {
		expect(refused.requests).toEqual([]);
	}
});

test("connect --pool --prepare stages a pool machine's image with the settings given, and pairs nothing, installs no service and asks Chopin nothing", async () => {
	// One image serves every pool size: the size comes as it boots.
	let prepared = await connect("nothing", [
		"--pool",
		"--prepare",
		"--capability",
		"tool:verus",
		"--env",
		"PDD_KIT_IMAGE=1",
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
		capabilities: ["tool:verus"],
		env: { PDD_KIT_IMAGE: "1" },
		prepared: { version: VERSION, tools: [] },
	});
	expect(existsSync(join(prepared.directory, "machine.json"))).toBe(false);
	// Staged again, as an image's build may: the same, and still nothing asked.
	let again = await connect(
		"nothing",
		[
			"--pool",
			"--prepare",
			"--capability",
			"tool:verus",
			"--env",
			"PDD_KIT_IMAGE=1",
			"--",
			"agent",
		],
		prepared.directory,
	);
	expect(again.code, again.stderr).toBe(0);
	expect(again.requests).toEqual([]);
	// It pairs nothing and installs no service, and stages only a pool machine's image.
	for (
		let refused of [["--install-service"], ["--attest", "api://chopin-pool"], ["--name", "pool-1"]]
	) {
		let said = await connect("nothing", [
			"--pool",
			"--prepare",
			"--capability",
			"size:8",
			...refused,
			"--",
			"agent",
		]);
		expect(said.code).toBe(2);
		expect(said.stderr).toContain(
			`--prepare pairs nothing and installs no service, so it takes no ${refused[0]}`,
		);
		expect(said.requests).toEqual([]);
	}
	let unpooled = await connect("nothing", ["--prepare", "--", "agent"]);
	expect(unpooled.stderr).toContain("--prepare stages a pool machine's image; add --pool.");
});

test("a prepared image's machine boots on the settings saved, takes none of its own, and starts nothing when another chopin or install folder is there", async () => {
	let key = `chopin_pk_${"K".repeat(43)}`;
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
						capabilities: ["tool:verus"],
						env: { PDD_KIT_IMAGE: "1" },
						...installFrom ? { installFrom } : {},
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
		["--pool"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(unsized.code).toBe(1);
	expect(unsized.stderr).toContain("exactly one --capability size:<cores>");
	let booted = await connect(
		"nothing",
		["--pool", "--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(booted.code, booted.stderr).toBe(0);
	expect(booted.stdout).toContain("✓ Connected.");
	expect(booted.about[0]?.[CONNECTOR_CAPABILITIES_HEADER]).toBe(
		`os:${
			process.platform === "win32" ? "windows" : "linux"
		},arch:${process.arch},tool:verus,size:8`,
	);
	let saved = JSON.parse(await readFile(join(booted.directory, "config.json"), "utf8")).connect;
	expect(saved).toMatchObject({
		env: { PDD_KIT_IMAGE: "1" },
		capabilities: ["tool:verus", "size:8"],
		prepared: { version: VERSION },
	});
	// Settings of its own are refused: the image is where they come from.
	let given = await connect(
		"nothing",
		["--pool", "--env", "OTHER=1", "--", "agent"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION),
	);
	expect(given.code).toBe(2);
	expect(given.stderr).toContain(
		"This pool machine was prepared for its image and runs on the settings saved then, so it takes no --env or an agent command or checkout.",
	);
	// Another chopin, or a folder its tools were built from that changed since: nothing starts.
	let older = await connect(
		"nothing",
		["--pool", "--capability", "size:8"],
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
		["--pool", "--capability", "size:8"],
		undefined,
		{ CHOPIN_POOL_KEY: key },
		prepare(VERSION, folder),
	);
	expect(changed.code).toBe(1);
	expect(changed.stderr).toContain(
		`${folder} isn't what it was when this pool machine's image was prepared`,
	);
	for (let refused of [unsized, given, older, changed]) expect(refused.requests).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"pair --pool on a Linux machine asks its MXC first, and one whose MXC can't run launches apart is never paired",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let asked: string[] = [];
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => {
				asked.push(new URL(request.url).pathname);
				return Response.json({ token: `chopin_m_${"P".repeat(43)}` });
			},
		});
		try {
			let child = Bun.spawn([
				process.execPath,
				"-e",
				`import { runCli } from ${JSON.stringify(join(import.meta.dir, "main.ts"))};
				await runCli(["pair", "--pool"], {
					support: { platform: "linux", arch: "x64", exists: () => true, readWrite: () => true },
					checkPool: async () => { throw new Error("MXC can't hold a launch to the proxy here."); },
				});`,
			], {
				cwd: scratch,
				env: {
					...process.env,
					CHOPIN_URL: `http://127.0.0.1:${chopin.port}`,
					CHOPIN_CONNECTOR_STATE_DIR: state,
					CHOPIN_POOL_KEY: `chopin_pk_${"K".repeat(43)}`,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(await child.exited).toBe(1);
			expect(await new Response(child.stderr).text()).toContain(
				"MXC can't hold a launch to the proxy here.",
			);
			expect(asked).toEqual([]);
			expect(existsSync(join(state, "machine.json"))).toBe(false);
		} finally {
			await chopin.stop(true);
		}
	},
);

test("a refused host is told with how to allow it, the host's loopback as its port there, and a microVM's own loopback with where it is reached instead", () => {
	let listed = refusalWords("registry.corp.example", 443, "not listed");
	expect(listed).toStartWith(
		"An agent's microVM was kept from reaching registry.corp.example:443. To allow it: ",
	);
	expect(listed).toEndWith(
		" connect --sandbox-host registry.corp.example, then service install again if it runs as a service.",
	);
	expect(refusalWords("Registry.Corp.Example.", 8443, "not listed")).toContain(
		"--sandbox-host registry.corp.example:8443,",
	);
	for (let host of ["host.chopin.internal", "HOST.CHOPIN.INTERNAL.", "10.0.0.1", "[10.0.0.1]"]) {
		expect(refusalWords(host, 5432, "not listed"), host).toContain(
			"--sandbox-host host.chopin.internal:5432,",
		);
	}
	expect(refusalWords("127.0.0.1", 19515, "own loopback")).toBe(
		"An agent's microVM sent its proxy a request for 127.0.0.1:19515, the microVM's own loopback, which the proxy never takes to this machine's. A microVM reaches its own loopback without the proxy (NO_PROXY), and this machine's as host.chopin.internal.",
	);
	// Never a form of the loopback to allow, whatever the refusal said.
	for (let host of ["2130706433", "127.1", "[0:0::1]", "localhost."]) {
		let words = refusalWords(host, 8787, "not listed");
		expect(words, host).toContain("the microVM's own loopback");
		expect(words, host).not.toContain("--sandbox-host");
	}
	expect(refusalWords("[2001:db8::1]", 443, "not listed")).toBe(
		"An agent's microVM was kept from reaching [2001:db8::1]:443, which --sandbox-host can't allow.",
	);
});

test("connect sends its protocol and stops when an older server refuses it", async () => {
	let result = await connect("pairing");
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(`${MESSAGE}\n`);
	expect(result.requests).toEqual([
		["/api/connector/pairings", VERSION, String(CONNECTOR_PROTOCOL)],
	]);
	// A connect that never connected saves nothing for service install.
	expect(await Bun.file(join(result.directory, "config.json")).exists()).toBe(false);
});

test("connect stops without retrying when the connector endpoint refuses its version", async () => {
	let result = await connect("connector");
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(`${MESSAGE}\n`);
	let headers = [VERSION, String(CONNECTOR_PROTOCOL)] as const;
	expect(result.requests).toEqual([
		["/api/connector/pairings", ...headers],
		["/api/connector/pairings/pairing/claim", ...headers],
		["/api/connector/machine-store", ...headers],
		["/api/connector/connections", ...headers],
		["/connector/mcp", ...headers],
	]);
	expect(await Bun.file(join(result.directory, "config.json")).exists()).toBe(false);
});

test("connect saves the server, checkout, agent, Planner and --env it ran once it has connected", async () => {
	let root = await checkout();
	let planner = ["--planner", "https://chopin.example/d/one", "--planner-command", "planner --x"];
	let env = ["--env", "SOME_FLAG=1", "--env=LABEL=two words="];
	let started = await connect("nothing", [root, ...planner, ...env, "--", "agent", "--acp"]);
	expect(started.stdout).toContain("✓ Connected.");
	expect(started.code).toBe(0);
	let file = join(started.directory, "config.json");
	expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
		connect: {
			server: started.url,
			checkouts: { "octo-org/score": await realpath(root) },
			command: [program(programs, "agent"), "--acp"],
			planners: ["https://chopin.example/d/one"],
			plannerCommand: [program(programs, "planner"), "--x"],
			env: { SOME_FLAG: "1", LABEL: "two words=" },
		},
	});
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	// It connects the machine, naming the checkout it registered.
	expect(started.bodies.find(([path]) => path === "/api/connector/connections")?.[1]).toEqual({
		label: expect.any(String),
		checkouts: [{
			repository: "octo-org/score",
			commit: git(root, "rev-parse", "HEAD"),
			branch: git(root, "branch", "--show-current"),
		}],
	});
});

test("connect outside any checkout connects the machine with no checkout of its own", async () => {
	let started = await connect("nothing", ["--", "agent"]);
	expect(started.code, started.stderr).toBe(0);
	expect(started.stdout).toContain("It clones each repository the first time work needs it.");
	// Its microVMs run a teammate's work apart from everything of its owner's, which it says.
	expect(started.about.map(said => said[CONNECTOR_GUESTS_HEADER])).toEqual(["1"]);
	// Pairing names no repository; the connection names no checkout.
	expect(started.bodies.map(([path, body]) => [path, Object.keys(body as object).sort()])).toEqual([
		["/api/connector/pairings", ["label"]],
		["/api/connector/connections", ["checkouts", "label"]],
	]);
	expect(started.bodies[1]![1]).toMatchObject({ checkouts: [] });
	let saved = JSON.parse(await readFile(join(started.directory, "config.json"), "utf8")).connect;
	expect(saved.checkouts).toEqual({});
	expect(saved).not.toHaveProperty("checkout");
});

test("connect registers each --checkout and a positional one, and refuses a folder that isn't one", async () => {
	let one = await realpath(await checkout());
	let two = await realpath(await mkdtemp(join(scratch, "notes-")));
	git(two, "init");
	git(two, "config", "user.name", "Fixture");
	git(two, "config", "user.email", "fixture@example.test");
	git(two, "remote", "add", "origin", "git@github.com:octo-org/notes.git");
	await writeFile(join(two, "notes.md"), "notes");
	git(two, "add", ".");
	git(two, "commit", "-m", "fixture");
	let started = await connect("nothing", [one, "--checkout", join(two, "."), "--", "agent"]);
	expect(started.code, started.stderr).toBe(0);
	let saved = JSON.parse(await readFile(join(started.directory, "config.json"), "utf8")).connect;
	expect(saved.checkouts).toEqual({ "octo-org/score": one, "octo-org/notes": two });
	let registered = started.bodies.find(([path]) => path === "/api/connector/connections")?.[1] as {
		checkouts: Array<{ repository: string }>;
	};
	expect(registered.checkouts.map(item => item.repository)).toEqual([
		"octo-org/score",
		"octo-org/notes",
	]);
	let refused = await connect("pairing", ["--checkout", scratch, "--", "agent"]);
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain(`${scratch} isn't inside a git checkout`);
	expect(refused.requests).toEqual([]);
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
		let root = await checkout();
		let atomic = await connect(
			"nothing",
			[root, "--agent", "atomic", "--env", "SOME_FLAG=1", "--", "--package", "/x"],
			undefined,
			withBuiltIns,
		);
		expect(atomic.code, atomic.stderr).toBe(0);
		expect(JSON.parse(await readFile(join(atomic.directory, "config.json"), "utf8")).connect)
			.toEqual({
				server: atomic.url,
				checkouts: { "octo-org/score": await realpath(root) },
				agent: "atomic",
				command: [program(builtIns, "atomic-acp"), "--", "--package", "/x"],
				planners: [],
				plannerCommand: [],
				env: { ATOMIC_ACP_HEADLESS: "1", SOME_FLAG: "1" },
			});

		// An --env given for one of the agent's own variables wins; copilot takes extras directly.
		let copilot = await connect(
			"nothing",
			[root, "--agent", "copilot", "--env", "ATOMIC_ACP_HEADLESS=0", "--", "--model", "m"],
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
			[root, "--agent", "atomic", "--env", "ATOMIC_ACP_HEADLESS=0"],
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
	let root = await checkout();
	let unknown = await connect("pairing", [root, "--agent", "claude-code"]);
	expect(unknown.code).toBe(2);
	expect(unknown.stderr).toBe(
		"There is no built-in agent claude-code. Use --agent with one of: copilot, atomic; or "
			+ "give any other ACP agent's command after --.\n",
	);
	expect(unknown.requests).toEqual([]);
});

test("connect refuses an --env it can't pass on, before it pairs", async () => {
	let root = await checkout();
	for (let bad of ["CHOPIN_URL=https://x", "PATH=/opt/bin", "1FLAG=x", "FLAG", "A-B=1"]) {
		let refused = await connect("pairing", [root, "--env", bad, "--", "agent"]);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("--env");
		expect(refused.requests).toEqual([]);
	}
});

test("connect --keep-runs saves how many finished runs to keep, and removes older ones as it starts", async () => {
	let root = await checkout();
	let state = await mkdtemp(join(scratch, "state-"));
	let runs = join(state, "runs");
	await mkdir(runs, { recursive: true });
	// Three finished runs from earlier connects, each with its worktree.
	for (let [index, id] of ["old", "older", "newest"].entries()) {
		git(root, "worktree", "add", "--detach", join(runs, id));
		let finished = { old: 2_000, older: 1_000, newest: 3_000 }[id]! + index;
		await writeFile(join(runs, `${id}.json`), JSON.stringify({ id, state: "finished", finished }));
	}
	let started = await connect("nothing", [root, "--keep-runs", "1", "--", "agent"], state);
	expect(started.stdout).toContain("✓ Connected.");
	expect(JSON.parse(await readFile(join(state, "config.json"), "utf8")).connect.keepRuns).toBe(1);
	expect(
		(await Array.fromAsync(new Bun.Glob("*").scan({ cwd: runs, onlyFiles: false }))).sort(),
	).toEqual(["newest", "newest.json"]);
	expect(
		git(root, "worktree", "list", "--porcelain").split("\n")
			.filter(line => line.startsWith("worktree ")),
	).toHaveLength(2);
});

test.skipIf(process.platform === "win32")(
	"the start check that names the agent once connected runs in an empty folder in chopin's state directory, never the home directory, a checkout or the shared temporary directory",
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
			let result = await connect("nothing", [`--env=PROBE_CWD=${record}`, ...args]);
			expect(result.code).toBe(0);
			for (let wait = 0; wait < 100 && !(await Bun.file(record).exists()); wait++) {
				await Bun.sleep(50);
			}
			let [where = "", ...names] = (await readFile(record, "utf8")).trim().split("\n");
			return { where, names, directory: result.directory };
		};
		for (let args of [["--", "probe-cwd"], [await checkout(), "--", "probe-cwd"]]) {
			let { where, names, directory } = await asked(args);
			expect(await realpath(where)).toBe(await realpath(join(directory, "nvx", "check")));
			// Nothing in it to read.
			expect(names).toEqual([]);
		}
	},
);

test("connect saves the sandbox options for service install, says where agents run, and refuses nonsense before it pairs", async () => {
	let root = await checkout();
	let write = join(scratch, "extra-writable");
	let started = await connect("nothing", [
		root,
		"--sandbox-host",
		"store.example.com:8443",
		"--sandbox-host=*.corp.test",
		"--sandbox-write",
		write,
		"--sandbox-hide",
		join(write, "sign-in"),
		"--",
		"agent",
	]);
	expect(started.code).toBe(0);
	expect(started.stdout).toContain("Each agent in its own microVM (NVX on KVM)");
	expect(JSON.parse(await readFile(join(started.directory, "config.json"), "utf8")).connect.sandbox)
		.toEqual({
			hosts: ["store.example.com:8443", "*.corp.test"],
			writable: [write],
			hidden: [join(write, "sign-in")],
		});
	for (
		let [args, message] of [
			// There is no process sandbox to require or turn off: every agent runs in a microVM.
			[["--require-sandbox"], "Unknown option: --require-sandbox"],
			[["--no-sandbox"], "Unknown option: --no-sandbox"],
			[["--sandbox-host", "https://example.com"], "--sandbox-host takes a host like example.com"],
			[["--sandbox-host", "*"], "--sandbox-host takes a host like example.com"],
			// A microVM's loopback is its own: this machine's is host.chopin.internal.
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
		let refused = await connect("pairing", [root, ...args, "--", "agent"]);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain(message);
		expect(refused.requests).toEqual([]);
	}
});

test("a machine that can't run microVMs is told what it needs and the fix, and pairs nothing", async () => {
	let root = await checkout();
	let refused = await connect("pairing", [root, "--", "agent"], undefined, {
		CHOPIN_TEST_KVM: "denied",
	});
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain(
		"This machine can't run Chopin's work: Chopin runs each agent apart, which needs Linux on "
			+ "x86_64 with hardware virtualization, or Windows 11 26H2 or later. Your user can't read and "
			+ "write /dev/kvm.",
	);
	expect(refused.stderr).toContain("Fix: sudo usermod -aG kvm $USER");
	// Nothing reached Chopin: no pairing key was spent and no browser opened.
	expect(refused.requests).toEqual([]);
	expect(await Bun.file(join(refused.directory, "config.json")).exists()).toBe(false);
});

test("connect refuses a --keep-runs that isn't a whole number, before it pairs", async () => {
	let root = await checkout();
	for (let bad of ["-1", "x", "1.5", "15abc"]) {
		let refused = await connect("pairing", [root, `--keep-runs=${bad}`, "--", "agent"]);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("--keep-runs takes a whole number");
		expect(refused.requests).toEqual([]);
	}
});

test.skipIf(process.platform === "win32")(
	"connect saves the stable path behind a shell's fnm directory, and warns when there is none",
	async () => {
		let root = await checkout();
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
		let planner = [
			"--planner",
			"https://chopin.example/d/one",
			"--planner-command",
			"my-planner x",
		];
		let started = await connect(
			"nothing",
			[root, ...planner, "--", "env", "SOME_FLAG=1", "my-agent", "--acp"],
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
		let warned = await connect("nothing", [root, "--", "shell-agent"], undefined, {
			XDG_RUNTIME_DIR: run,
			PATH: `${only}:${process.env.PATH}`,
		});
		expect(warned.code).toBe(0);
		expect(
			JSON.parse(await readFile(join(warned.directory, "config.json"), "utf8")).connect.command,
		)
			.toEqual([join(only, "shell-agent")]);
		expect(warned.stderr).toContain(
			`shell-agent is ${join(only, "shell-agent")}, which lasts only as long as this shell, so `
				+ "chopin service install will refuse it.",
		);
	},
);

/**
 * The settings `chopin service install` copied for a service that runs `checkout` on `server`, as
 * an older chopin saved them.
 */
function installed(directory: string, server: string, checkout: string) {
	let settings = {
		server,
		checkout,
		command: ["old-agent"],
		// How its microVMs' image gets it.
		install: ["npm install -g old-agent"],
		planners: [],
		plannerCommand: [],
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

function lockPath(directory: string, root: string) {
	return join(directory, `${new Bun.CryptoHasher("sha256").update(root).digest("hex")}.lock`);
}

test("connect in another checkout while the service runs saves it and leaves the service alone", async () => {
	let serviceRoot = await realpath(await checkout());
	let directory = await mkdtemp(join(scratch, "state-"));
	await installed(directory, "https://service.example", serviceRoot);
	let before = JSON.parse(await readFile(join(directory, "config.json"), "utf8")).service;
	// An older chopin's service, holding its one checkout.
	let lock = lockPath(directory, serviceRoot);
	await writeFile(lock, JSON.stringify({ pid: process.pid, root: serviceRoot, service: true }));

	let other = await realpath(await checkout());
	let started = await connect("nothing", [other, "--", "agent"], directory);
	expect(started.code).toBe(0);
	expect(started.requests).toEqual([]);
	let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
	expect(config.connect).toMatchObject({
		server: started.url,
		checkouts: { "octo-org/score": other },
	});
	expect(config.service).toEqual(before);

	// The service, started again, runs its own settings: the server it was installed with.
	await rm(lock);
	let service = await connect("pairing", ["--service"], directory);
	expect(service.stderr).toContain("This machine is not paired with https://service.example.");
	expect(service.requests).toEqual([]);
});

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

test("connect --service stops until service install has saved what it runs", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let settings = { server: "https://x.example", checkout: scratch, command: ["agent"] };
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({ connect: { ...settings, planners: [], plannerCommand: [] } }),
	);
	let result = await connect("pairing", ["--service"], directory);
	expect(result.code).toBe(1);
	expect(result.stderr).toBe(
		"Run chopin connect once first, then chopin service install.\n",
	);
	expect(result.requests).toEqual([]);
	let planner = ["--planner", "https://chopin.example/d/one", "--planner-command", "planner"];
	for (
		let args of [["--service", scratch], ["--service", "--", "agent"], ["--service", ...planner]]
	) {
		let refused = await connect("pairing", args, directory);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("connect --service takes no other arguments");
	}
});

test("connect while the running service holds a checkout saves it as the last connect only", async () => {
	let root = await realpath(await checkout());
	let directory = await mkdtemp(join(scratch, "state-"));
	let lock = (service: boolean) =>
		writeFile(
			lockPath(directory, root),
			JSON.stringify({ pid: process.pid, root, ...(service ? { service } : {}) }),
		);
	// A terminal's connect holds the base dir: refused as before, and nothing is saved.
	await writeFile(
		lockPath(directory, directory),
		JSON.stringify({ pid: process.pid, checkouts: {} }),
	);
	let refused = await connect("pairing", [root, "--", "agent"], directory);
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("is already locked by a running connector");
	expect(await Bun.file(join(directory, "config.json")).exists()).toBe(false);
	await rm(lockPath(directory, directory));

	await installed(directory, "https://service.example", root);
	let before = JSON.parse(await readFile(join(directory, "config.json"), "utf8")).service;
	await lock(true);
	let saved = await connect("pairing", [root, "--", "new-agent", "--acp"], directory);
	expect(saved.code).toBe(0);
	expect(saved.stdout).toBe(
		"The chopin service is running on this machine. Saved your settings; run chopin service "
			+ "install to use them.\n",
	);
	expect(saved.requests).toEqual([]);
	let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
	expect(config.connect).toEqual({
		server: saved.url,
		checkouts: { "octo-org/score": root },
		command: [program(programs, "new-agent"), "--acp"],
		planners: [],
		plannerCommand: [],
	});
	expect(config.service).toEqual(before);
	// Arguments connect refuses are never saved.
	let invalid = await connect(
		"pairing",
		[root, "--planner", "https://x/d/1", "--", "a"],
		directory,
	);
	expect(invalid.code).toBe(1);
	expect(JSON.parse(await readFile(join(directory, "config.json"), "utf8")).connect.command)
		.toEqual([program(programs, "new-agent"), "--acp"]);
});

test.skipIf(process.platform === "win32")(
	"service install runs the agent connect found on its PATH, not one another shell's PATH finds",
	async () => {
		let root = await realpath(await checkout());
		let directory = await realpath(await mkdtemp(join(scratch, "state-")));
		// Two installs of the same agent: connect's shell finds one, service install's the other.
		let [checked, other] = [join(scratch, "install-a"), join(scratch, "install-b")];
		for (let bin of [checked, other]) {
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, "atomic-acp"), "#!/bin/sh\n", { mode: 0o755 });
		}
		await installed(directory, "https://service.example", root);
		await writeFile(
			lockPath(directory, root),
			JSON.stringify({ pid: process.pid, root, service: true }),
		);
		let saved = await connect("pairing", [root, "--agent", "atomic"], directory, {
			PATH: [checked, process.env.PATH].join(delimiter),
		});
		expect(saved.code, saved.stderr).toBe(0);
		await rm(lockPath(directory, root));
		let host: ServiceHost = {
			platform: "linux",
			home: await realpath(await mkdtemp(join(scratch, "home-"))),
			user: "ada",
			uid: 501,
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
			}) with checkouts ${root}, on ${saved.url}; run chopin service install to use it`,
		);
		await installService(host, { executable: "/opt/chopin/bin/chopin", directory });
		let config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
		expect(config.service.settings.command).toEqual([join(checked, "atomic-acp")]);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"an agent runs from its microVM's own install, and one chopin can't install there is refused before it pairs",
	async () => {
		let root = await checkout();
		// A PATH with git and nothing else: no coding agent is installed on this machine itself.
		let tools = join(scratch, "tools");
		await mkdir(tools, { recursive: true });
		await symlink(Bun.which("git")!, join(tools, "git")).catch(() => {});
		await symlink(Bun.which("env")!, join(tools, "env")).catch(() => {});
		let only = { PATH: tools };
		// A built-in agent needs no install here: its image has it.
		let copilot = await connect(
			"nothing",
			[root, "--", "copilot", "--acp", "--allow-all"],
			undefined,
			only,
		);
		expect(copilot.stdout).toContain("✓ Connected.");
		// Behind env, the program env starts is the one its image is made for.
		let atomic = await connect(
			"nothing",
			[root, "--", "env", "ATOMIC_ACP_HEADLESS=1", "atomic-acp"],
			undefined,
			only,
		);
		expect(atomic.stdout).toContain("✓ Connected.");

		let unknown = await connect("pairing", [root, "--", "my-agent"], undefined, only);
		expect(unknown.code).toBe(1);
		expect(unknown.stderr).toBe(
			"chopin runs my-agent in a microVM of its own and doesn't know how to install it there. "
				+ "Add --install '<the command that installs it>', such as --install 'npm install -g "
				+ "my-agent', then run this command again.\n",
		);
		expect(unknown.requests).toEqual([]);
		let installed = await connect(
			"nothing",
			[root, "--install", "npm install -g my-agent", "--", "my-agent"],
			undefined,
			only,
		);
		expect(installed.stdout).toContain("✓ Connected.");
		expect(JSON.parse(await readFile(join(installed.directory, "config.json"), "utf8")).connect)
			.toMatchObject({ command: ["my-agent"], install: ["npm install -g my-agent"] });

		let planner = await connect(
			"pairing",
			[root, "--planner", "https://x/d/1", "--planner-command", "my-planner --x", "--", "copilot"],
			undefined,
			only,
		);
		expect(planner.code).toBe(1);
		expect(planner.stderr).toContain("chopin runs my-planner in a microVM of its own");
		expect(planner.stderr).toContain("--planner-install");
		expect(planner.requests).toEqual([]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"--install-from saves its folder by full path, and is refused without a folder or a command to read it",
	async () => {
		let root = await checkout();
		let inputs = await mkdtemp(join(scratch, "inputs-"));
		let named = basename(inputs);
		let install = "npm install -g /install-from/my-agent.tgz";
		let installed = await connect("nothing", [
			root,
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
			root,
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

		let unread = await connect("pairing", [root, "--install-from", named, "--agent", "copilot"]);
		expect(unread.code).toBe(1);
		expect(unread.stderr).toBe(
			"--install-from names a folder for the commands of --install and --planner-install to read, "
				+ "and this connect has neither.\n",
		);
		expect(unread.requests).toEqual([]);
	},
	60_000,
);

test("connect refuses --planner without a Planner command, before it pairs", async () => {
	let root = await checkout();
	let refused = await connect("pairing", [
		root,
		"--planner",
		"https://chopin.example/d/one",
		"--",
		"agent",
	]);
	expect(refused.code).toBe(1);
	expect(refused.stderr).toContain("--planner <document URL> needs --planner-command <command>.");
	expect(refused.requests).toEqual([]);
});

test("a connect another connector's base dir is locked by opens no microVMs, so it builds and prunes no image and exits", async () => {
	let root = await realpath(await checkout());
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_CONNECTOR_STATE_DIR, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_CONNECTOR_STATE_DIR = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	// The running connector.
	let release = await lockWorkspace(directory, directory);
	let opened = 0;
	let closed = 0;
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		await runCli(["connect", root, "--install", "true", "--", "agent"], {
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
			let [name, value] of [["CHOPIN_CONNECTOR_STATE_DIR", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("service install on a Linux pool machine refuses beside a running chopin, whose launches are in the state directory it would check", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_CONNECTOR_STATE_DIR, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_CONNECTOR_STATE_DIR = directory;
	delete process.env.CHOPIN_URL;
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: {
				server: "http://127.0.0.1:9",
				command: ["agent"],
				planners: [],
				plannerCommand: [],
				pool: true,
				capabilities: ["size:8"],
			},
		}),
	);
	// Paired, so nothing but the running connector stops it.
	await writeFile(
		join(directory, "machine.json"),
		JSON.stringify({
			servers: {
				"http://127.0.0.1:9": { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true },
			},
		}),
	);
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
		await runCli(["service", "install"], {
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
		expect(said).toContain("chopin is running on this pool machine");
		expect(said).toContain("Nothing was installed.");
		expect(opened).toBe(0);
		// The service manager was never asked, and no unit was written.
		expect(calls).toEqual([]);
		expect(existsSync(join(home, ".config"))).toBe(false);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
		await release();
		for (
			let [name, value] of [["CHOPIN_CONNECTOR_STATE_DIR", before.state], [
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
		for (let args of [["setup"], ["uninstall"], ["allow-ntlm"], ["smb-exception", "list"]]) {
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

test("an unknown command is named as the terminal shows it, before the help as it is laid out", async () => {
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
		expect(process.exitCode).toBe(1);
		expect(said).toStartWith("Unknown command: no-such\n\nUsage:");
		expect(said).not.toContain("\x1b[2J");
		// The help keeps its indentation.
		expect(said).toMatch(/\n {2}\S/);
	} finally {
		process.stderr.write = write;
		process.exitCode = 0;
	}
});

test("service install on a prepared image checks what was staged and opens its sandboxes as the boot does, installing nothing once it changed", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_CONNECTOR_STATE_DIR, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_CONNECTOR_STATE_DIR = directory;
	delete process.env.CHOPIN_URL;
	let write = (version: string) =>
		writeFile(
			join(directory, "config.json"),
			JSON.stringify({
				connect: {
					server: "http://127.0.0.1:9",
					command: ["agent"],
					install: ["true"],
					planners: [],
					plannerCommand: [],
					pool: true,
					capabilities: ["size:8"],
					prepared: { version, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
				},
			}),
		);
	await writeFile(
		join(directory, "machine.json"),
		JSON.stringify({
			servers: {
				"http://127.0.0.1:9": { token: `chopin_m_${"P".repeat(43)}`, label: "pool-1", pool: true },
			},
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
	let install = () =>
		runCli(["service", "install", "--skip-check"], {
			host,
			executable: process.execPath,
			support: { ...SUPPORTED_HOST, platform: "linux" },
			recipes: hostRecipes,
			openSandbox: async options => {
				opened.push(options.prepared ? { prepared: true } : {});
				return hostSandbox({ work: join(options.directory, "work") });
			},
		});
	let said = "";
	let stderr = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		said += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		await write("0.0.1");
		await install();
		expect(process.exitCode).toBe(1);
		expect(said).toContain(
			`prepared by chopin 0.0.1, and this is chopin ${VERSION}, so nothing started`,
		);
		expect({ opened, ran }).toEqual({ opened: [], ran: [] });
		// What was staged is this chopin's: it opens them prepared, building and installing nothing,
		// then installs the service with the stand-in it was given for this machine's service manager.
		process.exitCode = 0;
		await write(VERSION);
		await install();
		expect(opened, said).toEqual([{ prepared: true }]);
		expect(process.exitCode, said).toBe(0);
		expect(ran).toEqual([
			"systemctl --user show --property=Version",
			"loginctl show-user ada --property=Linger --value",
			"systemctl --user is-active chopin.service",
			"systemctl --user daemon-reload",
			"systemctl --user enable --now chopin.service",
		]);
		expect(
			(await readFile(join(home, ".config", "systemd", "user", "chopin.service"), "utf8"))
				.match(/^ExecStart=.*$/m)?.[0],
		).toBe(
			`ExecStart="${process.execPath}" "connect" "--base-dir" "${await realpath(
				directory,
			)}" "--service"`,
		);
	} finally {
		process.stderr.write = stderr;
		process.exitCode = 0;
		for (
			let [name, value] of [["CHOPIN_CONNECTOR_STATE_DIR", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test("a connect whose agent fails its start check lets go of its microVMs and the base dir", async () => {
	let root = await realpath(await checkout());
	let directory = await mkdtemp(join(scratch, "state-"));
	let before = { state: process.env.CHOPIN_CONNECTOR_STATE_DIR, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_CONNECTOR_STATE_DIR = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let opened = 0;
	let closed = 0;
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		await runCli(
			["connect", root, "--install-service", "--install", "true", "--", "no-such-agent"],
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
			let [name, value] of [["CHOPIN_CONNECTOR_STATE_DIR", before.state], [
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
	let root = await realpath(await checkout());
	let directory = await mkdtemp(join(scratch, "state-"));
	// What a connector killed mid-launch left: a guest run's folder, with its token, and a guest
	// Planner's disk.
	let left = join(directory, "guests", "run-1-0123456789ab");
	await mkdir(join(left, "launch.tokens"), { recursive: true });
	await writeFile(join(left, "launch.tokens", "github"), `ghs_${"L".repeat(36)}`);
	await mkdir(join(directory, "guests", "planners"), { recursive: true });
	await writeFile(join(directory, "guests", "planners", "D_1.disk"), "");
	let before = { state: process.env.CHOPIN_CONNECTOR_STATE_DIR, url: process.env.CHOPIN_URL };
	process.env.CHOPIN_CONNECTOR_STATE_DIR = directory;
	process.env.CHOPIN_URL = "http://127.0.0.1:9";
	let leftAsItOpened: boolean | undefined;
	let forgotten: string[] = [];
	let { host, calls } = recordingHost(await mkdtemp(join(scratch, "home-")));
	try {
		// It fails its agent's start check, before it pairs or asks Chopin anything.
		await runCli(
			["connect", root, "--install-service", "--install", "true", "--", "no-such-agent"],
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
			let [name, value] of [["CHOPIN_CONNECTOR_STATE_DIR", before.state], [
				"CHOPIN_URL",
				before.url,
			]]
		) {
			if (value === undefined) delete process.env[name!];
			else process.env[name!] = value;
		}
	}
});

test.skipIf(process.platform === "win32")(
	"a machine whose user loses /dev/kvm tells Chopin why, leaves, starts no Planner until it can run microVMs again, then connects again",
	async () => {
		let root = await realpath(await checkout());
		let directory = await mkdtemp(join(scratch, "state-"));
		// While it is there, this machine's user can't open /dev/kvm (see chopin-on-host).
		let lost = join(scratch, `kvm-lost-${basename(directory)}`);
		/** What Chopin saw, in order. */
		let seen: string[] = [];
		let told: unknown;
		let interrupted = false;
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				let tokens = await answerTokens(request);
				if (tokens) return tokens;
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: `chopin_m_${"M".repeat(43)}` });
				}
				if (path === "/api/connector/connections") {
					seen.push("connected");
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					seen.push("planner");
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: {
							id: "D_1",
							repository: "octo-org/score",
							url: "https://chopin.example/d/one",
						},
					});
				}
				if (path === "/api/connector/capability") {
					told = await request.json();
					seen.push("told");
					// Someone fixes the machine a while later, longer than a Planner's first waits.
					setTimeout(() => {
						seen.push("fixed");
						rmSync(lost, { force: true });
					}, 4_000);
					return Response.json({ reported: true });
				}
				if (path === "/connector/mcp") {
					let server = new Server({ name: "fake-chopin", version: "1" }, {
						capabilities: { tools: {} },
					});
					server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
					server.setRequestHandler(CallToolRequestSchema, async request => {
						let { name } = request.params;
						if (name === "disconnect_workspace") seen.push("left");
						if (name === "wait_for_work") {
							let connections = seen.filter(event => event === "connected").length;
							// Its user loses /dev/kvm once it is connected; once it is back, Ctrl-C.
							if (connections === 1 && !seen.includes("told")) writeFileSync(lost, "");
							if (seen.includes("fixed") && connections > 1 && !interrupted) {
								interrupted = true;
								connector.kill("SIGINT");
							}
							await Bun.sleep(200);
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
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner",
			"https://chopin.example/d/one",
			"--planner-command",
			"planner",
			"--no-planner-spare",
			"--",
			"agent",
		], {
			cwd: scratch,
			env: {
				...process.env,
				CHOPIN_URL: `http://127.0.0.1:${chopin.port}`,
				CHOPIN_CONNECTOR_STATE_DIR: directory,
				CHOPIN_TEST_KVM_LOST: lost,
				PATH: [process.env.PATH, programs].join(delimiter),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			let code = await Promise.race([connector.exited, Bun.sleep(45_000).then(() => "timed out")]);
			if (code === "timed out") connector.kill("SIGKILL");
			let stderr = await new Response(connector.stderr).text();
			expect(code, `${seen.join(" ")}\n${stderr}`).toBe(0);
			let reason = "Your user can't read and write /dev/kvm.";
			let fix = "sudo usermod -aG kvm $USER, then log out and back in (for the chopin service, "
				+ 'restart the machine). Or have an administrator add a udev rule, such as KERNEL=="kvm", '
				+ 'GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm" (logind '
				+ "may drop that ACL)";
			// Chopin keeps why, for its Machines page, and chopin says it.
			expect(told).toEqual({ reason, fix });
			expect(stderr).toContain(
				`Chopin runs each agent apart, which needs Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. ${reason}\nFix: ${fix}`,
			);
			// It left, and started no Planner nor connected again until its user could open /dev/kvm.
			let from = seen.indexOf("told");
			let until = seen.indexOf("fixed");
			expect(from).toBeGreaterThan(seen.indexOf("connected"));
			expect(seen.slice(from + 1, until)).toEqual(["left"]);
			// Then it connected again, and its Planner started again.
			expect(seen.slice(until + 1)).toContain("connected");
			expect(seen.slice(until + 1)).toContain("planner");
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
			rmSync(lost, { force: true });
		}
	},
	60_000,
);
