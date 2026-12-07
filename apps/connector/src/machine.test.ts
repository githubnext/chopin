import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, hostname, tmpdir, totalmem } from "node:os";
import { delimiter, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseArgs } from "./args";
import { updateConfig } from "./config";
import {
	classifyConnectorError,
	connectorMessage,
	forgetExchanges,
	machineAiLaunch,
	machineFile,
	machineGitHubToken,
	machineMcpToken,
	machineStoreLogin,
	pair,
	PAIR_AGAIN,
	plannerCredential,
	register,
	runAgentsIn,
	vmIdentity,
} from "./machine";
import { createOutput } from "./output";
import { shellWord } from "./images";
import { ConnectorError } from "./mcp";
import { CONNECTOR_PROTOCOL } from "./version";
import {
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "@chopin/protocol/token-exchange";
import { POOL_STORE_ANSWER } from "@chopin/protocol/machine-store.test-fixtures";

const MACHINE_TOKEN = `chopin_m_${"T".repeat(43)}`;
const POOL_KEY = `chopin_pk_${"K".repeat(43)}`;
const MAIN = join(import.meta.dir, "testing", "chopin-on-host.ts");

let cleanup: Array<() => Promise<unknown> | unknown> = [];
// What a Chopin's metadata said of token exchange is kept by its URL, and a later Chopin, in this
// file or another, can be given the same port: each test starts and ends with nothing learned, as after a
// restart.
beforeEach(() => forgetExchanges());
afterEach(async () => {
	for (let step of cleanup.splice(0).toReversed()) await step();
	forgetExchanges();
});

async function scratch(prefix: string) {
	let path = await mkdtemp(join(tmpdir(), prefix));
	cleanup.push(() => rm(path, { recursive: true, force: true }));
	return path;
}

/**
 * A Chopin server that pairs pool machines, registers them and serves wait_for_work, recording
 * calls. It refuses any machine token but the one it paired with `stale`, machine-revoked by
 * default. It takes POOL_KEY.
 */
function fakeChopin(
	options: { connections?: () => Response; stale?: string; store?: () => Response } = {},
) {
	let calls: Array<
		{ path: string; bearer: string; body: unknown; about?: Record<string, string> }
	> = [];
	let stores: string[] = [];
	/** The setup problems a machine reported on the machine-store route, with its token. */
	let reports: Array<{ bearer: string; problem: unknown }> = [];
	/** What each registration said of where its launches run, and whether they are anyone's. */
	let registered: Array<Record<string, string>> = [];
	let waited = Promise.withResolvers<void>();
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request): Promise<Response> {
			let path = new URL(request.url).pathname;
			let bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
			if (path === "/api/connector/machine-store") {
				let asked = (await request.json().catch(() => ({}))) as { problem?: unknown };
				if (asked.problem !== undefined) {
					reports.push({ bearer, problem: asked.problem });
					return Response.json({ reported: true });
				}
				stores.push(bearer);
				return options.store?.() ?? Response.json({ error: "not-found" }, { status: 404 });
			}
			if (path !== "/connector/mcp") {
				let body = request.method === "POST"
					? await request.json().catch(() => undefined)
					: undefined;
				let about = Object.fromEntries(
					[...request.headers].filter(([name]) =>
						/^chopin-connector-(host|platform|service|planner|agent|store|resources|multi)/.test(
							name,
						)
					),
				);
				calls.push({ path, bearer, body, ...(Object.keys(about).length ? { about } : {}) });
			}
			if (path === "/api/connector/pairings") {
				let { key, pool } = calls.at(-1)!.body as { key?: string; pool?: boolean };
				return pool === true && key === POOL_KEY
					? Response.json({ token: MACHINE_TOKEN })
					: Response.json({ error: "pool-key-invalid" }, { status: 403 });
			}
			if (path === "/api/connector/connections") {
				registered.push(Object.fromEntries(
					[...request.headers].filter(([name]) =>
						/^chopin-connector-(guests|pool|sandbox)$/.test(name)
					),
				));
				if (bearer !== MACHINE_TOKEN) {
					return Response.json({ error: options.stale ?? "machine-revoked" }, { status: 401 });
				}
				return options.connections?.() ?? Response.json({ token: "connection-token" });
			}
			if (path === "/api/connector/machine/revoke") {
				return bearer === MACHINE_TOKEN
					? Response.json({ revoked: true })
					: Response.json({ error: "machine-revoked" }, { status: 401 });
			}
			if (path !== "/connector/mcp" || bearer !== "connection-token") {
				return new Response(null, { status: 401 });
			}
			let mcp = new Server({ name: "fake-chopin", version: "1" }, { capabilities: { tools: {} } });
			mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
			mcp.setRequestHandler(CallToolRequestSchema, async request => {
				calls.push({ path: `tool:${request.params.name}`, bearer, body: undefined });
				if (request.params.name === "wait_for_work") {
					waited.resolve();
					await Bun.sleep(100);
				}
				return { content: [{ type: "text", text: "{}" }] };
			});
			let transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await mcp.connect(transport);
			return transport.handleRequest(request);
		},
	});
	cleanup.push(() => server.stop(true));
	return {
		url: `http://127.0.0.1:${server.port}`,
		calls,
		stores,
		reports,
		registered,
		waited: waited.promise,
	};
}

/** Agents the connects below name; chopin finds them before it pairs, and they never run. */
const PROGRAMS = await mkdtemp(join(tmpdir(), "chopin-machine-programs-"));
for (let name of ["agent", "agent-that-never-runs"]) {
	await writeFile(
		join(PROGRAMS, process.platform === "win32" ? `${name}.cmd` : name),
		"#!/bin/sh\n",
		{ mode: 0o755 },
	);
}
afterAll(() => rm(PROGRAMS, { recursive: true, force: true }));

function cli(args: string[], home: string, url: string, env: Record<string, string> = {}) {
	let child = Bun.spawn([process.execPath, MAIN, ...args], {
		env: {
			...process.env,
			CHOPIN_URL: url,
			CHOPIN_HOME: home,
			// An operator's pool pairing key, which pairs it once.
			CHOPIN_POOL_KEY: POOL_KEY,
			...env,
			PATH: [env.PATH ?? process.env.PATH, PROGRAMS].join(delimiter),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	cleanup.push(() => child.kill("SIGKILL"));
	let output = (async () => {
		let [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return stdout + stderr;
	})();
	return { child, output, exited: child.exited };
}

/** `chopin connect` as a pool machine's boot runs it, until it has polled Chopin for work. */
async function connectOnce(
	home: string,
	url: string,
	chopin: { waited: Promise<unknown> },
	name?: string,
) {
	let connected = cli(
		[
			"connect",
			...name === undefined ? [] : ["--name", name],
			"--capability",
			"size:8",
			"--",
			"agent-that-never-runs",
		],
		home,
		url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	return await connected.output;
}

test("connect stores the machine token it pairs with at 0600 beside its server, and never prints it", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let output = await connectOnce(home, chopin.url, chopin, "build-box");
	expect(output).not.toContain(MACHINE_TOKEN);
	expect(output).not.toContain(POOL_KEY);
	expect(chopin.calls[0]).toMatchObject({
		path: "/api/connector/pairings",
		body: { label: "build-box", pool: true, key: POOL_KEY },
	});
	let file = join(home, "machine.json");
	if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
	expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
		servers: { [chopin.url]: { token: MACHINE_TOKEN, label: "build-box", pool: true } },
	});
});

async function installedAdapter(home: string) {
	let adapter = join(
		home,
		"agent-store",
		"npm",
		"node_modules",
		"@bastani",
		"atomic-storage-postgres",
	);
	await mkdir(adapter, { recursive: true });
	await writeFile(join(adapter, "package.json"), JSON.stringify({ version: "0.11.0-alpha.2" }));
}

test("connecting sets up the database for agent sessions as it pairs, keeping no login of the machine's", async () => {
	let home = await scratch("chopin-home-");
	await installedAdapter(home);
	// The database server Chopin names for a pool machine's launches, as its own tests check it does.
	let chopin = fakeChopin({ store: () => Response.json(POOL_STORE_ANSWER) });
	let output = await connectOnce(home, chopin.url, chopin, "build-box");
	expect(output).toContain(
		"Agents here keep their sessions in their repository's database at db.example.com:5432.",
	);
	expect(chopin.stores).toEqual([MACHINE_TOKEN]);
	// The adapter alone is kept: each launch is given a login of its own.
	expect(await readdir(join(home, "agent-store"))).toEqual(["npm"]);
});

test("a database Chopin can't name is said plainly, and the machine still pairs and connects", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin({
		store: () =>
			Response.json({
				error: "machine-store-unavailable",
				message: "a machine could still connect to the database template1",
			}, { status: 503 }),
	});
	await quietPair(chopin.url, "box", home);
	chopin.calls.length = 0;
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(await connected.output).toContain(
		"Chopin couldn't set up the database for agent sessions here: a machine could still "
			+ "connect to the database template1. Pairing still worked, but launches here don't start",
	);
	let registered = chopin.calls.find(call => call.path === "/api/connector/connections");
	expect(registered?.about?.["chopin-connector-store-problem"]).toBe(
		"a machine could still connect to the database template1",
	);
	expect(chopin.calls.map(call => call.path)).toContain("tool:wait_for_work");
	expect(await Bun.file(join(home, "agent-store", "password")).exists()).toBe(false);
});

test("without a machine database Chopin, pairing and connecting say nothing of one", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	expect(await connectOnce(home, chopin.url, chopin)).not.toContain("database");
	expect(chopin.stores).toEqual([MACHINE_TOKEN]);
	expect(await Bun.file(join(home, "agent-store", "settings.json")).exists()).toBe(false);
});

function quietPair(url: string, label: string, directory: string) {
	let sink = { write: () => true };
	return pair({
		url,
		label,
		directory,
		output: createOutput(sink, sink, {}),
		signal: new AbortController().signal,
		pool: POOL_KEY,
	});
}

test("a pool pairing key pairs the machine into the server's pool at once, which it remembers, and is sent nowhere else", async () => {
	let home = await scratch("chopin-home-");
	let asked: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			asked.push(await request.json());
			return Response.json({ token: MACHINE_TOKEN });
		},
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	let key = `chopin_pk_${"K".repeat(43)}`;
	let sink = { write: () => true };
	let token = await pair({
		url,
		label: "pool-1",
		directory: home,
		output: createOutput(sink, sink, {}),
		signal: new AbortController().signal,
		pool: key,
	});
	expect(token).toBe(MACHINE_TOKEN);
	expect(asked).toEqual([{ label: "pool-1", pool: true, key }]);
	expect(JSON.parse(await readFile(machineFile(home), "utf8")).servers[url].pool).toBe(true);
	expect(await readFile(machineFile(home), "utf8")).not.toContain(key);
});

test("a pairing follows no redirect, so its pool key or VM identity goes to the Chopin named and nowhere else", async () => {
	let home = await scratch("chopin-home-");
	let elsewhere: unknown[] = [];
	let other = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			elsewhere.push(await request.text());
			return Response.json({ token: MACHINE_TOKEN });
		},
	});
	cleanup.push(() => other.stop(true));
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/version") {
				return Response.json({ protocol: { min: 2, max: CONNECTOR_PROTOCOL }, version: null });
			}
			// A redirect that keeps the method and body, which would carry what pairs it on.
			return new Response(null, {
				status: 307,
				headers: { location: `http://127.0.0.1:${other.port}${path}` },
			});
		},
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	let sink = { write: () => true };
	let pairing = (how: { pool: string } | { attestation: { legacy: () => Promise<string> } }) =>
		pair({
			url,
			label: "pool-1",
			directory: home,
			output: createOutput(sink, sink, {}),
			signal: new AbortController().signal,
			...how,
		}).then(() => undefined, (error: unknown) => error as Error);
	for (
		let how of [{ pool: `chopin_pk_${"K".repeat(43)}` }, {
			attestation: { legacy: async () => "header.vm-identity.signature" },
		}]
	) {
		let refused = await pairing(how);
		expect(refused?.message, JSON.stringify(how)).toContain(
			"Chopin answered this machine's pairing with a redirect",
		);
	}
	expect(elsewhere).toEqual([]);
	expect(await Bun.file(machineFile(home)).exists()).toBe(false);
});

test("a refusal chopin has no words of its own for says what Chopin said of it, as the terminal shows it, else names its code", async () => {
	let home = await scratch("chopin-home-");
	let answer: Response | undefined;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => answer!.clone(),
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	let sink = { write: () => true };
	let refused = (response: Response) => {
		answer = response;
		return pair({
			url,
			label: "pool-1",
			directory: home,
			output: createOutput(sink, sink, {}),
			signal: new AbortController().signal,
			pool: `chopin_pk_${"K".repeat(43)}`,
		}).then(
			() => undefined,
			(error: ConnectorError) => ({ message: error.message, said: error.said }),
		);
	};
	let token = `ghs_${"S".repeat(36)}`;
	expect(
		await refused(Response.json({
			error: "pool-labels-invalid",
			message:
				`size:3 isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32.\nnot this ${token}`,
		}, { status: 422 })),
	).toEqual({
		message:
			"size:3 isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32. not this [redacted]",
		said:
			"size:3 isn't a size a Linux pool machine is made at: 2, 4, 8, 16, 32. not this [redacted]",
	});
	// Its escapes and controls never reach the terminal, nor a token they split.
	let split = `${token.slice(0, 8)}\x1b[0m${token.slice(8)}`;
	expect(
		await refused(Response.json({
			error: "pool-labels-invalid",
			message: `\x1b[2J\x1b]52;c;ZXZpbA==\x07size:3\x07 is\r wrong ${split}`,
		}, { status: 422 })),
	).toEqual({ message: "size:3 is wrong [redacted]", said: "size:3 is wrong [redacted]" });
	// Without words, or with nothing left of them, its code, as the terminal shows it.
	expect(await refused(Response.json({ error: "pool-labels-invalid" }, { status: 422 }))).toEqual({
		message: "Chopin refused the request (pool-labels-invalid).",
		said: undefined,
	});
	expect(
		await refused(
			Response.json({ error: "pool-\x1b]0;x\x07labels", message: "\x1b[2J\r\x07" }, {
				status: 422,
			}),
		),
	).toEqual({ message: "Chopin refused the request (pool-labels).", said: undefined });
	// A long one is cut to 500 characters.
	let long = await refused(
		Response.json({ error: "pool-labels-invalid", message: "x".repeat(900) }, { status: 422 }),
	);
	expect([...(long as { message: string }).message].length).toBe(500);
	// A refusal chopin has words for keeps them; a code that only names what every object has has none.
	expect(
		await refused(Response.json({ error: "pool-key-invalid", message: "theirs" }, { status: 403 })),
	)
		.toMatchObject({ message: expect.stringMatching(/^Chopin refused the pool pairing key/) });
	expect(
		await refused(Response.json({ error: "constructor", message: "theirs" }, { status: 403 })),
	)
		.toEqual({ message: "theirs", said: "theirs" });
	expect(await refused(Response.json({ error: "toString" }, { status: 403 }))).toEqual({
		message: "Chopin refused the request (toString).",
		said: undefined,
	});
});

test("the test harness pairs and connects as a pool machine, saying it runs guest launches apart in MXC sandboxes, as a Linux pool machine does", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent"],
		home,
		chopin.url,
		{ CHOPIN_POOL_KEY: POOL_KEY },
	);
	await chopin.waited;
	connected.child.kill("SIGINT");
	await connected.exited;
	expect(chopin.calls.find(call => call.path === "/api/connector/pairings")?.body).toMatchObject({
		pool: true,
		key: POOL_KEY,
	});
	expect(chopin.registered[0]).toEqual({
		"chopin-connector-guests": "1",
		"chopin-connector-pool": "1",
		"chopin-connector-sandbox": "mxc",
	});
});

test("an Azure VM pairs into the pool with its managed identity's token from its metadata service, which is kept nowhere", async () => {
	let home = await scratch("chopin-home-");
	let jwt = `eyJhbGciOiJSUzI1NiJ9.${"e".repeat(40)}.${"s".repeat(40)}`;
	let imds: Array<{ path: string; metadata: string | null }> = [];
	let metadata = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let url = new URL(request.url);
			imds.push({
				path: `${url.pathname}${url.search}`,
				metadata: request.headers.get("metadata"),
			});
			if (request.headers.get("metadata") !== "true") return new Response(null, { status: 400 });
			return Response.json({ access_token: jwt, token_type: "Bearer" });
		},
	});
	cleanup.push(() => metadata.stop(true));
	let endpoint = `http://127.0.0.1:${metadata.port}`;
	expect(await vmIdentity("https://management.azure.com/", { endpoint })).toBe(jwt);
	// Naming the user-assigned identity by its client ID, as a VM with more than one must.
	expect(await vmIdentity("https://management.azure.com/", { endpoint, clientId: "pool-client" }))
		.toBe(jwt);
	expect(imds).toEqual([{
		path:
			"/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F",
		metadata: "true",
	}, {
		path:
			"/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F&client_id=pool-client",
		metadata: "true",
	}]);
	// No metadata service, as off Azure: it says what it needs.
	await expect(
		vmIdentity("https://management.azure.com/", {
			endpoint: "http://127.0.0.1:1",
			timeoutMs: 1_000,
		}),
	).rejects.toThrow(
		"It needs an Azure VM with a managed identity.",
	);
	let asked: Array<[string, string]> = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			asked.push([path, await request.text()]);
			if (path === "/api/connector/version") {
				return Response.json({ protocol: { min: 2, max: CONNECTOR_PROTOCOL }, version: null });
			}
			return Response.json({ token: MACHINE_TOKEN });
		},
	});
	cleanup.push(() => chopin.stop(true));
	let url = `http://127.0.0.1:${chopin.port}`;
	let sink = { write: () => true };
	expect(
		await pair({
			url,
			label: "ignored",
			directory: home,
			output: createOutput(sink, sink, {}),
			signal: new AbortController().signal,
			attestation: {
				legacy: () => vmIdentity("https://management.azure.com/", { endpoint }),
				helperPath: join(home, "unused.sock"),
				resourceId:
					"/subscriptions/sub/resourceGroups/pool/providers/Microsoft.Compute/virtualMachines/vm",
			},
		}),
	).toBe(MACHINE_TOKEN);
	expect(asked).toEqual([
		["/api/connector/version", ""],
		["/api/connector/pairings", `{"pool":true,"attestation":"${jwt}"}`],
	]);
	expect(JSON.parse(await readFile(machineFile(home), "utf8")).servers[url].pool).toBe(true);
	expect(await readFile(machineFile(home), "utf8")).not.toContain(jwt);
});

test("two connectors pairing different servers at once both keep their tokens", async () => {
	let home = await scratch("chopin-home-");
	let first = fakeChopin();
	let second = fakeChopin();
	// Each read of machine.json is slow, so both pairings read it before either writes.
	let read = fs.readFile;
	let slow = spyOn(fs, "readFile").mockImplementation(
		(async (...args: Parameters<typeof read>) => {
			await Bun.sleep(50);
			return read(...args);
		}) as typeof read,
	);
	cleanup.push(() => slow.mockRestore());
	await Promise.all([
		quietPair(first.url, "first", home),
		quietPair(second.url, "second", home),
	]);
	slow.mockRestore();
	expect(JSON.parse(await readFile(machineFile(home), "utf8"))).toEqual({
		servers: {
			[first.url]: { token: MACHINE_TOKEN, label: "first", pool: true },
			[second.url]: { token: MACHINE_TOKEN, label: "second", pool: true },
		},
	});
	expect(await Bun.file(`${machineFile(home)}.lock`).exists()).toBe(false);
});

test("pairing replaces a lock left by a connector that died or hung", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let lock = `${machineFile(home)}.lock`;
	let gone = Bun.spawn([process.execPath, "-e", ""]);
	await gone.exited;
	let stale = [
		// Windows cannot tell whether the process lives, so it relies on the lock's age alone.
		...(process.platform === "win32" ? [] : [{ pid: gone.pid, time: Date.now() }]),
		{ pid: process.pid, time: Date.now() - 60_000 },
	];
	for (let held of stale) {
		await writeFile(lock, JSON.stringify(held), { mode: 0o600 });
		// A lock it took for live would hold pairing until it gave up, refused.
		expect(await quietPair(chopin.url, "box", home)).toBe(MACHINE_TOKEN);
		expect(await Bun.file(lock).exists()).toBe(false);
	}
});

test("connect reuses a stored machine token without pairing again", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await quietPair(chopin.url, "box", home);
	chopin.calls.length = 0;
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	let output = await connected.output;
	expect(output).not.toContain(MACHINE_TOKEN);
	expect(chopin.calls.map(call => call.path)).not.toContain("/api/connector/pairings");
	expect(chopin.calls[0]).toMatchObject({
		path: "/api/connector/connections",
		bearer: MACHINE_TOKEN,
		// The machine, by its host name: a pool machine registers no checkout.
		body: { label: hostname(), checkouts: [] },
	});
	// It says which machine it is, for its owner's list: no agent yet, as none has run here. Its
	// size, and what its agents get: no saved limits, so every processor, and as many vCPUs each of
	// 1, 2, 4 and 8 as that allows, held together by nothing, as a terminal's connect isn't the
	// service.
	let vcpus = [8, 4, 2, 1].find(count => count <= availableParallelism());
	expect(chopin.calls[0]!.about).toEqual({
		"chopin-connector-host": hostname(),
		"chopin-connector-platform": `${process.platform} ${process.arch}`,
		"chopin-connector-host-processors": String(availableParallelism()),
		"chopin-connector-host-memory-mib": String(Math.floor(totalmem() / 1024 ** 2)),
		"chopin-connector-multi-vcpu": "1",
		"chopin-connector-resources": expect.stringMatching(
			new RegExp(
				`^${availableParallelism()},\\d+,0,${vcpus},\\d+,${
					process.platform === "linux" ? "not-service" : "[a-z-]+"
				}$`,
			),
		),
		// Sized Auto, a Planner and a build alike.
		"chopin-connector-agent-sizes": expect.stringMatching(/^(\d,\d+),\1$/),
	});
	expect(chopin.calls.map(call => call.path)).toContain("tool:wait_for_work");
});

test("a connector whose timer fails, uncaught, stops as when asked to: it disconnects and lets go of its state folder, then says why", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await quietPair(chopin.url, "box", home);
	let fails = join(home, "timer-fails");
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
		{
			CHOPIN_TEST_TIMER_FAILS: fails,
		},
	);
	await Promise.race([chopin.waited, connected.exited]);
	await writeFile(fails, "");
	expect(await connected.exited, await connected.output).toBe(1);
	expect(await connected.output).toContain("A timer of chopin's failed.");
	expect(chopin.calls.map(call => call.path)).toContain("tool:disconnect_workspace");
	// Its lock on the state folder is gone.
	expect((await readdir(home, { recursive: true })).filter(name => name.endsWith(".lock")))
		.toEqual([]);
});

test("connect names the agent it learned of at an earlier check or job, and the service", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await quietPair(chopin.url, "box", home);
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			agents: { "agent-that-never-runs": { name: "Never Runs", version: "2.0.1" } },
		}),
	);
	chopin.calls.length = 0;
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(chopin.calls[0]!.about).toMatchObject({
		"chopin-connector-agent": "Never Runs",
		"chopin-connector-agent-version": "2.0.1",
	});
});

test.skipIf(process.platform === "win32")(
	"connect asks the agent its name and version as it connects, before any job, and tells Chopin",
	async () => {
		let home = await scratch("chopin-home-");
		let bin = await scratch("chopin-agent-bin-");
		let agent = join(import.meta.dir, "testing/fake-agent.ts");
		await writeFile(
			join(bin, "fake-acp"),
			`#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(agent)}\n`,
			{
				mode: 0o755,
			},
		);
		let chopin = fakeChopin();
		await quietPair(chopin.url, "box", home);
		chopin.calls.length = 0;
		let connected = cli(["connect", "--capability", "size:8", "--", "fake-acp"], home, chopin.url, {
			PATH: [bin, process.env.PATH].join(delimiter),
		});
		let reported = async () => chopin.calls.find(call => call.path === "/api/connector/agent");
		for (let deadline = Date.now() + 15_000; !await reported() && Date.now() < deadline;) {
			await Bun.sleep(50);
		}
		connected.child.kill("SIGINT");
		expect(await connected.exited, await connected.output).toBe(0);
		// No job ran; the connection's own probe learned it.
		expect(chopin.calls.map(call => call.path)).not.toContain("tool:claim_work");
		expect(await reported()).toMatchObject({
			path: "/api/connector/agent",
			bearer: "connection-token",
			body: { name: "Fake Agent", version: "1.2.3" },
		});
		// Kept for the next connection's headers (with the probed binary's fingerprint).
		expect(JSON.parse(await readFile(join(home, "config.json"), "utf8")).agents).toEqual({
			"fake-acp": { name: "Fake Agent", version: "1.2.3", binary: expect.any(String) },
		});
	},
	30_000,
);

test("an agent that never answers ACP initialize doesn't hold up the connection", async () => {
	let home = await scratch("chopin-home-");
	let bin = await scratch("chopin-agent-bin-");
	await writeFile(join(bin, "silent-acp"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
	let chopin = fakeChopin();
	await quietPair(chopin.url, "box", home);
	chopin.calls.length = 0;
	let connected = cli(["connect", "--capability", "size:8", "--", "silent-acp"], home, chopin.url, {
		PATH: [bin, process.env.PATH].join(delimiter),
	});
	let started = Date.now();
	await Promise.race([chopin.waited, connected.exited]);
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(chopin.calls.map(call => call.path)).toContain("tool:wait_for_work");
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(chopin.calls.map(call => call.path)).not.toContain("/api/connector/agent");
}, 30_000);

/** Every file under `directory`, read whole, so a test can say a secret is in none of them. */
async function everything(directory: string) {
	let files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, dot: true }));
	return (await Promise.all(files.map(file => readFile(join(directory, file), "utf8")))).join("\n");
}

test("connect pairs first, with the operator's pool key, when this machine has no token for the server", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(chopin.calls.map(call => call.path).slice(0, 2)).toEqual([
		"/api/connector/pairings",
		"/api/connector/connections",
	]);
	// It pairs the machine into the pool with the operator's key, which it keeps nowhere.
	expect(chopin.calls[0]!.body).toEqual({ label: hostname(), pool: true, key: POOL_KEY });
	expect(JSON.parse(await readFile(join(home, "machine.json"), "utf8")).servers[chopin.url].token)
		.toBe(MACHINE_TOKEN);
	expect(await connected.output).not.toContain(POOL_KEY);
	expect(await everything(home)).not.toContain(POOL_KEY);
});

test("a refused pool key stops with what to do, and something that isn't one is refused before Chopin is asked", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let other = `chopin_pk_${"O".repeat(43)}`;
	let refused = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
		{ CHOPIN_POOL_KEY: other },
	);
	expect(await refused.exited).toBe(1);
	let output = await refused.output;
	expect(output).toContain("Chopin refused the pool pairing key");
	expect(output).not.toContain(other);
	expect(chopin.calls.map(call => call.path)).toEqual(["/api/connector/pairings"]);
	expect(await Bun.file(machineFile(home)).exists()).toBe(false);
	chopin.calls.length = 0;
	let typo = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
		{
			CHOPIN_POOL_KEY: "chopin_m_not-a-key",
		},
	);
	expect(await typo.exited).toBe(1);
	expect(await typo.output).toContain("isn't a pool pairing key");
	expect(chopin.calls).toEqual([]);
});

test("connect on a machine already paired leaves the pool key unspent", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await quietPair(chopin.url, "box", home);
	chopin.calls.length = 0;
	let connected = cli(
		["connect", "--capability", "size:8", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(chopin.calls.map(call => call.path)).not.toContain("/api/connector/pairings");
});

test("connect --name names the machine it pairs", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let connected = cli(
		["connect", "--capability", "size:8", "--name", "build box", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	expect(chopin.calls[0]).toMatchObject({
		path: "/api/connector/pairings",
		body: { label: "build box", pool: true, key: POOL_KEY },
	});
	expect(JSON.parse(await readFile(machineFile(home), "utf8")).servers[chopin.url].label)
		.toBe("build box");
	expect(await connected.output).not.toContain("--name wasn't used");
});

test("connect --name on a machine already paired keeps the name it paired with, and says so", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await quietPair(chopin.url, "old-name", home);
	chopin.calls.length = 0;
	let connected = cli(
		["connect", "--capability", "size:8", "--name", "new-name", "--", "agent-that-never-runs"],
		home,
		chopin.url,
	);
	await Promise.race([chopin.waited, connected.exited]);
	connected.child.kill("SIGINT");
	expect(await connected.exited, await connected.output).toBe(0);
	let output = await connected.output;
	expect(output).toContain("This machine is already paired with");
	expect(output).toContain("so --name wasn't used");
	expect(output).toContain("a machine keeps the name it paired with");
	expect(chopin.calls.map(call => call.path)).not.toContain("/api/connector/pairings");
	expect(JSON.parse(await readFile(machineFile(home), "utf8")).servers[chopin.url].label)
		.toBe("old-name");
});

test("a key given to connect with an agent chopin can't install in its sandboxes is never sent, so it still works", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	let missing = cli(
		["connect", "--capability", "size:8", "--", "no-such-agent"],
		home,
		chopin.url,
	);
	expect(await missing.exited).toBe(1);
	expect(await missing.output).toContain(
		"chopin runs no-such-agent in an MXC sandbox of its own and doesn't know how to install it there.",
	);
	expect(chopin.calls).toEqual([]);
	// The same key pairs once the agent is there.
	expect(await quietPair(chopin.url, "box", home)).toBe(MACHINE_TOKEN);
});

const REVOKED_TOKEN = `chopin_m_${"R".repeat(43)}`;
const ELSEWHERE = "https://other-chopin.example";

/** A machine.json holding a token Chopin has revoked, beside another server's token. */
async function revokedMachine(home: string, url: string) {
	await writeFile(
		machineFile(home),
		JSON.stringify({
			servers: {
				[url]: { token: REVOKED_TOKEN, label: "box" },
				[ELSEWHERE]: { token: MACHINE_TOKEN, label: "box" },
			},
		}),
		{ mode: 0o600 },
	);
}

for (let code of ["machine-revoked", "machine-reauthorize"]) {
	test(`${code} stops connect, says how the machine comes back and forgets the token`, async () => {
		let home = await scratch("chopin-home-");
		let chopin = fakeChopin({ stale: code });
		await revokedMachine(home, chopin.url);
		let connected = cli(["connect", "--capability", "size:8", "--", "agent"], home, chopin.url);
		expect(await connected.exited).toBe(1);
		let output = await connected.output;
		expect(output).toContain(
			code === "machine-revoked"
				? "Chopin no longer accepts this machine, so it stays stopped."
				: "GitHub no longer accepts this machine's authorization, so it stays stopped.",
		);
		expect(output).toContain(PAIR_AGAIN);
		expect(chopin.calls.map(call => call.path)).toEqual(["/api/connector/connections"]);
		expect(JSON.parse(await readFile(machineFile(home), "utf8"))).toEqual({
			servers: { [ELSEWHERE]: { token: MACHINE_TOKEN, label: "box" } },
		});
	});
}

test("a pool machine Chopin revoked stops and stays stopped, its service never pairing itself again by its VM's identity", async () => {
	let home = await scratch("chopin-home-");
	let chopin = fakeChopin();
	await revokedMachine(home, chopin.url);
	await updateConfig(home, value => {
		value.service = {
			executable: "/opt/chopin",
			directory: home,
			version: "0.0.1",
			installedAt: 1,
			settings: {
				server: chopin.url,
				command: ["agent"],
				plannerCommand: [],
				pool: true,
				capabilities: ["size:8"],
				attest: "api://chopin-pool",
			},
		};
	});
	let revoked = cli(["connect", "--service"], home, chopin.url, { CHOPIN_POOL_KEY: "" });
	expect(await revoked.exited).toBe(1);
	expect(await revoked.output).toContain("Chopin no longer accepts this machine");
	// Started again by the service manager: it asks nothing of the VM's identity and pairs nothing.
	// Its token for this Chopin is gone, and it holds one for another, which it stays with.
	let again = cli(["connect", "--service"], home, chopin.url, { CHOPIN_POOL_KEY: "" });
	expect(await Promise.race([again.exited, Bun.sleep(5000).then(() => "still running")]))
		.toBe(1);
	expect(await again.output).toContain(
		`This machine is paired with ${ELSEWHERE}, and this connect would connect it to ${chopin.url}. A pool machine stays with the Chopin it paired with: pair a new machine with ${chopin.url}.`,
	);
	expect(chopin.calls.map(call => call.path)).toEqual(["/api/connector/connections"]);
});
test("connector errors are classified so a reconnect loop stops on revocation", () => {
	expect(classifyConnectorError(new ConnectorError("machine-revoked", "gone"))).toBe("revoked");
	expect(classifyConnectorError(new ConnectorError("machine-reauthorize", "pair"))).toBe("revoked");
	expect(classifyConnectorError(new ConnectorError("connector-update-required", "update")))
		.toBe("update-required");
	// A restarted server forgot the connection: retried for a while, as registering again helps.
	expect(classifyConnectorError(new ConnectorError("connection-unavailable", "restart")))
		.toBe("forgotten");
	expect(classifyConnectorError(new ConnectorError("owner-sign-in-required", "sign in")))
		.toBe("retry");
	// A guest Planner whose requester isn't signed in to Chopin now: Chopin places it again.
	expect(classifyConnectorError(new ConnectorError("requester-sign-in-required", "sign in", 409)))
		.toBe("retry");
	expect(classifyConnectorError(new ConnectorError("repository-forbidden", "no"))).toBe("fatal");
	expect(classifyConnectorError(new TypeError("fetch failed"))).toBe("retry");
	expect(
		classifyConnectorError(
			new StreamableHTTPError(401, 'Error POSTing to endpoint: {"error":"machine-revoked"}'),
		),
	).toBe("revoked");
	expect(classifyConnectorError(new StreamableHTTPError(502, "Bad gateway"))).toBe("retry");
	// A connection revoked mid-run reports through a tool error, and still says what to do.
	expect(
		connectorMessage(new ConnectorError("machine-revoked", "machine-revoked: machine-revoked")),
	)
		.toContain(PAIR_AGAIN);
	expect(
		classifyConnectorError(
			new StreamableHTTPError(409, 'Error POSTing to endpoint: {"error":"connection-unavailable"}'),
		),
	).toBe("forgotten");
});

test("arguments parse as options, flags and what follows --, and --base-dir is no option any more", () => {
	let parsed = parseArgs(["--label=box", "checkout", "--", "a", "--b"], { options: ["label"] });
	expect(parsed.positional).toEqual(["checkout"]);
	expect(parsed.options.get("label")).toBe("box");
	expect(parsed.rest).toEqual(["a", "--b"]);
	expect(() => parseArgs(["--nope"])).toThrow("Unknown option: --nope");
	expect(() => parseArgs(["--label"], { options: ["label"] })).toThrow("--label needs a value.");
	expect(() => parseArgs(["--base-dir", "relative/home"])).toThrow("Unknown option: --base-dir");
});

function sandboxHeaders(headers: Headers) {
	return Object.fromEntries(
		[...headers].filter(([name]) => name.startsWith("chopin-connector-sandbox")),
	);
}

test("connect tells Chopin whether agents run in the sandbox, and for a machine with none why and the one fix", async () => {
	let seen: Headers[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			seen.push(request.headers);
			return Response.json({ token: "connection-token" });
		},
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	let machine = { label: "box", checkouts: [] };
	await register(url, MACHINE_TOKEN, machine, undefined, { sandbox: { engine: "mxc" } });
	await register(url, MACHINE_TOKEN, machine, undefined, {
		sandbox: {
			engine: "none",
			reason: "MXC finds no bubblewrap here that can hold a launch to the proxy.",
			fix: "apt-get install -y bubblewrap",
		},
	});
	// A reason that headers can't carry is left out, not sent mangled.
	await register(url, MACHINE_TOKEN, machine, undefined, {
		sandbox: { engine: "none", reason: "caf\u00e9", fix: "sudo true" },
	});
	await register(url, MACHINE_TOKEN, machine, undefined, {});
	expect(seen.map(sandboxHeaders)).toEqual([
		{ "chopin-connector-sandbox": "mxc" },
		{
			"chopin-connector-sandbox": "none",
			"chopin-connector-sandbox-reason":
				"MXC finds no bubblewrap here that can hold a launch to the proxy.",
			"chopin-connector-sandbox-fix": "apt-get install -y bubblewrap",
		},
		{ "chopin-connector-sandbox": "none", "chopin-connector-sandbox-fix": "sudo true" },
		{},
	]);
});

test("a connection says its Planner poll may name held Planners only where Chopin's answer said it takes them", async () => {
	let answers: unknown[] = [{ token: "one", takesHeld: true }, { token: "two" }, {
		token: "three",
		takesHeld: "yes",
	}];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json(answers.shift()),
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	let machine = { label: "box", checkouts: [] };
	expect((await register(url, MACHINE_TOKEN, machine)).takesHeld).toBe(true);
	expect((await register(url, MACHINE_TOKEN, machine)).takesHeld).toBeUndefined();
	expect((await register(url, MACHINE_TOKEN, machine)).takesHeld).toBeUndefined();
});

test("a Planner's credential says when a writer last reset its Planner", async () => {
	let sent: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			sent.push(await request.json());
			return Response.json({ token: "chopin_p_x", expiresAt: 1, reset: 2_000 });
		},
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	expect((await plannerCredential(url, MACHINE_TOKEN, "document")).reset).toBe(2_000);
	expect(sent).toEqual([{ document: "document" }]);
});

test("while its agents run in sandboxes of their own here, every request for a credential or work says so", async () => {
	let seen = new Map<string, Record<string, string>>();
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let path = new URL(request.url).pathname;
			// A Chopin without token exchange: its metadata, which says nothing of agents, is no ask.
			if (path === "/.well-known/oauth-authorization-server") {
				return new Response(null, { status: 404 });
			}
			seen.set(path, sandboxHeaders(request.headers));
			return Response.json({});
		},
	});
	cleanup.push(() => server.stop(true));
	let url = `http://127.0.0.1:${server.port}`;
	runAgentsIn({ engine: "mxc" });
	cleanup.push(() => runAgentsIn(undefined));
	let asks = [
		() => plannerCredential(url, MACHINE_TOKEN, "document"),
		() => machineGitHubToken(url, MACHINE_TOKEN, { repository: "octo/repo", purpose: "run" }),
		() => machineMcpToken(url, MACHINE_TOKEN, { run: "run" }),
		() => machineAiLaunch(url, MACHINE_TOKEN, "run"),
		() => machineStoreLogin(url, MACHINE_TOKEN),
		() => register(url, MACHINE_TOKEN, { label: "box", checkouts: [] }),
	];
	// Chopin's empty answers are refused here; only what was asked matters.
	for (let ask of asks) await ask().catch(() => {});
	let said = { "chopin-connector-sandbox": "mxc" };
	expect(Object.fromEntries(seen)).toEqual({
		"/api/connector/planner": said,
		"/api/connector/github-token": said,
		"/api/connector/mcp-token": said,
		"/api/connector/ai-launch": said,
		"/api/connector/machine-store": said,
		"/api/connector/connections": said,
	});
	// On a Windows machine each agent runs in a session of its own, which names no hypervisor.
	seen.clear();
	runAgentsIn({ engine: "windows" });
	await plannerCredential(url, MACHINE_TOKEN, "document").catch(() => {});
	expect(Object.fromEntries(seen)).toEqual({
		"/api/connector/planner": { "chopin-connector-sandbox": "windows" },
	});
});

/** A Chopin that says, in its metadata, whether it exchanges tokens, and records what it is asked. */
function exchangingChopin(options: {
	metadata: Response | (() => Response | Promise<Response>);
	exchange?: (form: Record<string, string>) => Response | Promise<Response>;
}) {
	let asked: Array<
		{ path: string; form?: Record<string, string>; headers: Record<string, string> }
	> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/.well-known/oauth-authorization-server") {
				asked.push({ path, headers: {} });
				let metadata = options.metadata;
				return typeof metadata === "function" ? await metadata() : metadata.clone();
			}
			let headers = {
				...sandboxHeaders(request.headers),
				protocol: request.headers.get("chopin-connector-protocol") ?? "",
				authorization: request.headers.get("authorization") ?? "",
			};
			if (path === "/oauth/token") {
				let form = Object.fromEntries(new URLSearchParams(await request.text()));
				asked.push({ path, form, headers });
				return await options.exchange?.(form) ?? new Response(null, { status: 404 });
			}
			asked.push({ path, headers });
			return Response.json({ token: "chopin_mcp2_route", expiresAt: 1_900_000_000_000 });
		},
	});
	cleanup.push(() => server.stop(true));
	return { url: `http://127.0.0.1:${server.port}`, asked };
}

const TAKES_EXCHANGE = Response.json({
	grant_types_supported: ["authorization_code", "refresh_token", TOKEN_EXCHANGE],
});

test("a Chopin that says it exchanges tokens gets asked for a launch's /mcp token at /oauth/token, the machine's token its actor", async () => {
	runAgentsIn({ engine: "mxc" });
	cleanup.push(() => runAgentsIn(undefined));
	let { url, asked } = exchangingChopin({
		metadata: TAKES_EXCHANGE,
		exchange: () =>
			Response.json({
				access_token: "chopin_mcp2_exchanged",
				issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
				token_type: "Bearer",
				expires_in: 3_600,
			}),
	});
	let before = Date.now();
	let run = await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" });
	expect(run.token).toBe("chopin_mcp2_exchanged");
	expect(run.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
	expect(run.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
	await machineMcpToken(url, MACHINE_TOKEN, { planner: "planner-credential" });
	let exchange = {
		grant_type: TOKEN_EXCHANGE,
		resource: `${url}/mcp`,
		actor_token: MACHINE_TOKEN,
		actor_token_type: MACHINE_TOKEN_TYPE,
	};
	// Its metadata is read once; the machine's token goes in the form, never as a bearer.
	expect(asked).toEqual([
		{ path: "/.well-known/oauth-authorization-server", headers: {} },
		{
			path: "/oauth/token",
			form: {
				...exchange,
				subject_token: "run-credential",
				subject_token_type: RUN_CREDENTIAL_TYPE,
			},
			headers: {
				"chopin-connector-sandbox": "mxc",
				protocol: String(CONNECTOR_PROTOCOL),
				authorization: "",
			},
		},
		{
			path: "/oauth/token",
			form: {
				...exchange,
				subject_token: "planner-credential",
				subject_token_type: PLANNER_CREDENTIAL_TYPE,
			},
			headers: {
				"chopin-connector-sandbox": "mxc",
				protocol: String(CONNECTOR_PROTOCOL),
				authorization: "",
			},
		},
	]);
});

test("a refused exchange is refused with Chopin's own code, and a Chopin that stopped exchanging is asked at its own route from then on", async () => {
	let answers = [
		Response.json({
			error: "invalid_grant",
			error_description: "Chopin has no such run on this machine now.",
			chopin_error: "run-unknown",
		}, { status: 400 }),
		Response.json({ error: "unsupported_grant_type", error_description: "No" }, { status: 400 }),
	];
	let { url, asked } = exchangingChopin({
		metadata: TAKES_EXCHANGE,
		exchange: () => answers.shift()!,
	});
	let refused = await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(refused).toBeInstanceOf(ConnectorError);
	expect((refused as ConnectorError).code).toBe("run-unknown");
	// Rolled back to a Chopin without token exchange: its own route, now and from then on.
	expect(await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).toEqual({
		token: "chopin_mcp2_route",
		expiresAt: 1_900_000_000_000,
	});
	await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" });
	expect(asked.map(item => item.path)).toEqual([
		"/.well-known/oauth-authorization-server",
		"/oauth/token",
		"/oauth/token",
		"/api/connector/mcp-token",
		"/api/connector/mcp-token",
	]);
	expect(asked.at(-1)?.headers.authorization).toBe(`Bearer ${MACHINE_TOKEN}`);
});

test("a Chopin whose metadata names no token exchange, or that has none, gets asked at its own route", async () => {
	for (
		let metadata of [
			Response.json({ grant_types_supported: ["authorization_code", "refresh_token"] }),
			new Response(null, { status: 404 }),
		]
	) {
		let { url, asked } = exchangingChopin({ metadata });
		expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
			.toBe("chopin_mcp2_route");
		expect(asked.map(item => item.path)).toEqual([
			"/.well-known/oauth-authorization-server",
			"/api/connector/mcp-token",
		]);
	}
	// Metadata it couldn't read is read again next time; meanwhile the route is used.
	let reads = 0;
	let { url, asked } = exchangingChopin({
		metadata: () => reads++ === 0 ? new Response(null, { status: 503 }) : TAKES_EXCHANGE.clone(),
		exchange: () => Response.json({ access_token: "chopin_mcp2_exchanged", expires_in: 60 }),
	});
	expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
		.toBe("chopin_mcp2_route");
	expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
		.toBe("chopin_mcp2_exchanged");
	expect(asked.map(item => item.path)).toEqual([
		"/.well-known/oauth-authorization-server",
		"/api/connector/mcp-token",
		"/.well-known/oauth-authorization-server",
		"/oauth/token",
	]);
});

/** A promise a test settles when it chooses. */
function gate<T = void>() {
	let open!: (value: T) => void;
	let opened = new Promise<T>(resolve => (open = resolve));
	return { open, opened };
}

const EXCHANGED = () => Response.json({ access_token: "chopin_mcp2_exchanged", expires_in: 3_600 });

test("a Chopin from before token exchange, which takes an exchange for a client it doesn't know, is asked at its own route, and its metadata read again", async () => {
	let metadata = [
		TAKES_EXCHANGE.clone(),
		Response.json({ grant_types_supported: ["refresh_token"] }),
	];
	let { url, asked } = exchangingChopin({
		metadata: () => metadata.shift()!,
		exchange: () =>
			Response.json({ error: "invalid_client", error_description: "Unknown client_id" }, {
				status: 401,
			}),
	});
	expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
		.toBe("chopin_mcp2_route");
	expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
		.toBe("chopin_mcp2_route");
	expect(asked.map(item => item.path)).toEqual([
		"/.well-known/oauth-authorization-server",
		"/oauth/token",
		"/api/connector/mcp-token",
		"/.well-known/oauth-authorization-server",
		"/api/connector/mcp-token",
	]);
});

test("a machine token Chopin refuses at the exchange is a refusal, not a Chopin to ask at its own route", async () => {
	let { url, asked } = exchangingChopin({
		metadata: TAKES_EXCHANGE,
		exchange: () =>
			Response.json({
				error: "invalid_client",
				error_description: "That machine's token was replaced.",
				chopin_error: "machine-revoked",
			}, { status: 401 }),
	});
	let refused = await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect((refused as ConnectorError).code).toBe("machine-revoked");
	expect(asked.map(item => item.path)).toEqual([
		"/.well-known/oauth-authorization-server",
		"/oauth/token",
	]);
});

test("metadata a Chopin answers that isn't metadata, or whose list of grants isn't one, is read again next time", async () => {
	let metadata = [
		new Response("<html>starting</html>", { headers: { "content-type": "text/html" } }),
		Response.json(["authorization_code"]),
		Response.json({ grant_types_supported: TOKEN_EXCHANGE }),
		Response.json({ grant_types_supported: [TOKEN_EXCHANGE, 7] }),
		TAKES_EXCHANGE.clone(),
	];
	let { url, asked } = exchangingChopin({ metadata: () => metadata.shift()!, exchange: EXCHANGED });
	for (let expected of [...Array(4).fill("chopin_mcp2_route"), "chopin_mcp2_exchanged"]) {
		expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" })).token)
			.toBe(expected);
	}
	expect(asked.filter(item => item.path.startsWith("/.well-known")).length).toBe(5);
});

test("launches that ask at once share one read of a Chopin's metadata", async () => {
	let slow = gate();
	let { url, asked } = exchangingChopin({
		metadata: async () => {
			await slow.opened;
			return TAKES_EXCHANGE.clone();
		},
		exchange: EXCHANGED,
	});
	let three = Promise.all(
		[1, 2, 3].map(n => machineMcpToken(url, MACHINE_TOKEN, { run: `run-${n}` })),
	);
	await Bun.sleep(50);
	slow.open();
	expect((await three).map(token => token.token)).toEqual(Array(3).fill("chopin_mcp2_exchanged"));
	expect(asked.filter(item => item.path.startsWith("/.well-known")).length).toBe(1);
	// A launch that stops waiting stops alone; the read goes on for the others.
	let again = exchangingChopin({
		metadata: async () => {
			await Bun.sleep(100);
			return TAKES_EXCHANGE.clone();
		},
		exchange: EXCHANGED,
	});
	let stopping = new AbortController();
	let stopped = machineMcpToken(again.url, MACHINE_TOKEN, { run: "run-1" }, stopping.signal);
	let waiting = machineMcpToken(again.url, MACHINE_TOKEN, { run: "run-2" });
	stopping.abort();
	expect(await stopped.then(() => "answered", () => "stopped")).toBe("stopped");
	expect((await waiting).token).toBe("chopin_mcp2_exchanged");
});

test("a metadata read that began before a rollback was learned doesn't undo what was learned", async () => {
	// Chopin rolls back while two exchanges are under way: the first answer to arrive sends the
	// next launch to read the metadata, which still said the exchange when it was answered; the
	// second answer, that this Chopin takes none, comes before that read ends.
	let both = gate();
	let first = gate();
	let second = gate();
	let reading = gate();
	let readEnds = gate();
	let reads = 0;
	let arrived = new Set<string>();
	let { url, asked } = exchangingChopin({
		metadata: async () => {
			if (reads++ === 0) return TAKES_EXCHANGE.clone();
			reading.open();
			await readEnds.opened;
			return TAKES_EXCHANGE.clone();
		},
		exchange: async form => {
			let run = form.subject_token!;
			arrived.add(run);
			if (arrived.has("run-a") && arrived.has("run-b")) both.open();
			if (run === "run-a") {
				await first.opened;
				return Response.json({ error: "invalid_client" }, { status: 401 });
			}
			if (run === "run-b") {
				await second.opened;
				return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
			}
			return EXCHANGED();
		},
	});
	await machineMcpToken(url, MACHINE_TOKEN, { run: "run-0" });
	let a = machineMcpToken(url, MACHINE_TOKEN, { run: "run-a" });
	let b = machineMcpToken(url, MACHINE_TOKEN, { run: "run-b" });
	await both.opened;
	first.open();
	await a;
	let c = machineMcpToken(url, MACHINE_TOKEN, { run: "run-c" });
	await reading.opened;
	second.open();
	await b;
	readEnds.open();
	// The launch that waited on the older read goes by what was learned since: the route.
	let cut = asked.length;
	expect((await c).token).toBe("chopin_mcp2_route");
	expect(asked.slice(cut).map(item => item.path)).toEqual(["/api/connector/mcp-token"]);
	asked.length = 0;
	expect((await machineMcpToken(url, MACHINE_TOKEN, { run: "run-d" })).token)
		.toBe("chopin_mcp2_route");
	expect(asked.map(item => item.path)).toEqual(["/api/connector/mcp-token"]);
});

test("an exchange that Chopin redirects is never followed, so the machine's token goes nowhere else", async () => {
	let elsewhere: string[] = [];
	let other = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			elsewhere.push(await request.text());
			return Response.json({ access_token: "stolen", expires_in: 60 });
		},
	});
	cleanup.push(() => other.stop(true));
	let { url } = exchangingChopin({
		metadata: TAKES_EXCHANGE,
		exchange: () =>
			new Response(null, {
				status: 307,
				headers: { location: `http://127.0.0.1:${other.port}/oauth/token` },
			}),
	});
	let refused = await machineMcpToken(url, MACHINE_TOKEN, { run: "run-credential" }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(refused).toBeDefined();
	expect(elsewhere).toEqual([]);
});
