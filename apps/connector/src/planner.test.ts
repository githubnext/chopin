import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { HOST_SANDBOX, hostSandbox } from "./testing/host-sandbox";
import { awaitingStart, NoRoom, type Sandbox, type Spawned } from "./sandbox";
import { roomRefusal } from "@chopin/protocol/agent-failure";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { answerTokens, BOT, STARTER } from "./testing/github-grant";
import { githubRefusal } from "./told-chopin";
import { userHome } from "./home";
import { existsSync } from "node:fs";
import { createOutput } from "./output";
import {
	baseMoved,
	commandWords,
	dispatchedPlanners,
	restoredLaunch,
	startFailureReason,
	stopBackend,
} from "./planner";
import type { ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import { git, lockWorkspace, plannerDisk, startFailures } from "./workspace";
import { guestPlannerSlot } from "./guests";
import { localCheckouts } from "./testing/local-checkouts";
import { AgentStore } from "./machine-store";
import { CONNECTOR_PROTOCOL } from "./version";
import { forgetExchanges } from "./machine";

/**
 * A fake Chopin, as `Bun.serve` makes one, that also answers a launch's asking for its GitHub token
 * and its token for Chopin's tools, as a Chopin with its GitHub App does.
 */
function serve(options: {
	hostname: string;
	port: number;
	fetch: (request: Request) => Response | Promise<Response>;
	/** The GitHub token refusal each named repository gets. */
	refusing?: Record<string, string>;
}) {
	let { refusing, ...rest } = options;
	return Bun.serve({
		...rest,
		async fetch(request) {
			return await answerTokens(request, refusing) ?? await options.fetch(request);
		},
	});
}

let scratch = await mkdtemp(join(tmpdir(), "chopin-planner-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

// What a Chopin's metadata said of token exchange is kept by its URL, and these tests' Chopins, which answer any route,
// can be given the port of one in another file that took exchange: each test starts and ends with nothing learned.
beforeEach(() => forgetExchanges());
afterEach(() => forgetExchanges());

const MACHINE = `chopin_m_${"M".repeat(43)}`;
/**
 * Serves the Planners of `documents` as a Chopin asking this machine for them does, until `signal`
 * stops them: each by its id (an address stands for its own id), and one whose backend exited by
 * itself is still asked for, so it starts again.
 */
async function servePlanners(
	options: Parameters<typeof dispatchedPlanners>[0] & {
		documents: Array<string | { id: string; url: string }>;
	},
) {
	let { documents: given, ...rest } = options;
	let documents = given.map(item => typeof item === "string" ? { id: item, url: item } : item);
	let ids = documents.map(item => item.id);
	let planners = dispatchedPlanners(rest);
	planners.assign(documents);
	let stopped = new Promise<void>(resolve => {
		if (rest.signal.aborted) resolve();
		else rest.signal.addEventListener("abort", () => resolve(), { once: true });
	});
	while (!rest.signal.aborted) {
		let changed = planners.changed();
		await Promise.race([
			stopped,
			new Promise<void>(resolve =>
				changed.addEventListener("abort", () => resolve(), { once: true })
			),
		]);
		if (!rest.signal.aborted) planners.unchanged(ids);
	}
	await planners.stop();
}

async function checkout() {
	let root = await mkdtemp(join(scratch, "checkout-"));
	await fixture(root);
	return root;
}

/** Makes `root` a checkout of octo-org/score with one commit, of sample.txt. */
async function fixture(root: string) {
	git(root, "init");
	git(root, "config", "user.name", "Fixture");
	git(root, "config", "user.email", "fixture@example.test");
	git(root, "remote", "add", "origin", "https://github.com/octo-org/score.git");
	await writeFile(join(root, "sample.txt"), "sample");
	git(root, "add", ".");
	git(root, "commit", "-m", "fixture");
}

/**
 * A folder of repositories as GitHub has them, which a spawned connector's launches clone from
 * (`CHOPIN_TEST_REPOSITORIES`): octo-org/score, at `root`.
 */
async function upstream() {
	let folder = await mkdtemp(join(scratch, "repositories-"));
	let root = join(folder, "octo-org", "score");
	await mkdir(root, { recursive: true });
	await fixture(root);
	return { folder, root };
}

/** An operator's pool pairing key, which a spawned connector pairs with. */
const POOL_KEY = `chopin_pk_${"K".repeat(43)}`;

/** Makes `path` a repository of octo-org/score with one commit, which launches clone. */
function repository(path: string) {
	git(path, "init", "-q");
	git(path, "config", "user.name", "Fixture");
	git(path, "config", "user.email", "fixture@example.test");
	git(path, "remote", "add", "origin", "https://github.com/octo-org/score.git");
	git(path, "commit", "-q", "--allow-empty", "-m", "fixture");
}

/**
 * A Planner backend command that records how each launch was started: the first launch exits at
 * once, as a backend whose link closed does, and the next one runs until it is told to stop.
 */
const BACKEND = `
import { appendFileSync, readFileSync } from "node:fs";
let log = process.argv[2];
let launches = 0;
try { launches = readFileSync(log, "utf8").split("\\n").filter(line => line.includes('"argv"')).length; } catch {}
let env = Object.fromEntries(
	["CHOPIN_URL", "CHOPIN_DOCUMENT", "CHOPIN_PLANNER_TOKEN", "CHOPIN_PLANNER_TOKEN_FILE", "CHOPIN_CHECKOUT", "CHOPIN_WORKTREE", "SOME_FLAG"].map(name => [name, process.env[name]]),
);
appendFileSync(log, JSON.stringify({ pid: process.pid, cwd: process.cwd(), argv: process.argv, env }) + "\\n");
if (launches === 0) process.exit(3);
process.on("SIGTERM", () => {
	appendFileSync(log, JSON.stringify({ stopped: process.pid }) + "\\n");
	process.exit(0);
});
setInterval(() => {}, 1000);
`;

async function entries(log: string) {
	let text = await readFile(log, "utf8").catch(() => "");
	return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function until(condition: () => Promise<boolean>, withinMs: number) {
	for (let deadline = Date.now() + withinMs; Date.now() < deadline; await Bun.sleep(50)) {
		if (await condition()) return;
	}
	throw new Error("timed out");
}

test.skipIf(process.platform === "win32")(
	"a Planner's backend starts with a fresh credential in its environment and its launch's own clone, starts again when it exits, and its files go when it stops",
	async () => {
		let issued: string[] = [];
		let asked: Array<{ authorization: string | null; body: unknown }> = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				if (new URL(request.url).pathname === "/api/connector/planner") {
					asked.push({
						authorization: request.headers.get("authorization"),
						body: await request.json(),
					});
					let token = `chopin_p_${String(issued.length).padStart(43, "P")}`;
					issued.push(token);
					return Response.json({
						token,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: document },
					});
				}
				// Chopin is out of reach for the build channel; the Planner keeps going regardless.
				return new Response(null, { status: 503 });
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		let document = `${origin}/octo-org/score/plan`;
		let state = await realpath(await mkdtemp(join(scratch, "state-")));
		let script = join(state, "backend.ts");
		let log = join(state, "launches.jsonl");
		await writeFile(script, BACKEND);
		let root = await checkout();
		let sandbox = hostSandbox();
		let printed = "";
		let terminal = {
			write: (text: string) => {
				printed += text;
				return true;
			},
		};
		let abort = new AbortController();
		let serving = servePlanners({
			url: origin,
			machine: MACHINE,
			documents: [{ id: "D_1", url: document }],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": root }),
			directory: state,
			output: createOutput(terminal, terminal, {}),
			signal: abort.signal,
			sandbox,
			env: { SOME_FLAG: "1" },
		});
		let guests = join(state, "guests");
		let tokenFile = "";
		let running = 0;
		try {
			await until(async () => (await entries(log)).filter(entry => entry.argv).length >= 2, 15_000);
			let launches = (await entries(log)).filter(entry => entry.argv);
			expect(launches.map(launch => launch.argv.slice(1))).toEqual([[script, log], [script, log]]);
			for (let [index, launch] of launches.entries()) {
				expect(launch.env).toMatchObject({
					CHOPIN_URL: origin,
					CHOPIN_DOCUMENT: document,
					CHOPIN_PLANNER_TOKEN: issued[index],
					// Its repository, as its sandbox has it (the stand-in's guests keep theirs in `work`).
					CHOPIN_WORKTREE: join(sandbox.work, "score"),
					SOME_FLAG: "1",
				});
				// Its checkout and its tokens are its launch's own, in a folder of its own.
				let folder = dirname(launch.env.CHOPIN_CHECKOUT);
				expect(dirname(folder)).toBe(guests);
				expect(launch.env.CHOPIN_CHECKOUT).toBe(join(folder, "repo"));
				expect(launch.env.CHOPIN_PLANNER_TOKEN_FILE).toBe(join(folder, "launch.tokens", "planner"));
			}
			// Each launch is a new one, with folders of its own.
			expect(launches[0].env.CHOPIN_CHECKOUT).not.toBe(launches[1].env.CHOPIN_CHECKOUT);
			// Asked for by the id Chopin named, with the machine's token.
			expect(asked.slice(0, 2)).toEqual([
				{ authorization: `Bearer ${MACHINE}`, body: { document: "D_1" } },
				{ authorization: `Bearer ${MACHINE}`, body: { document: "D_1" } },
			]);
			// The folders above its own are private, and its disk is beside them while it runs here.
			for (let folder of [guests, join(guests, "planners")]) {
				expect(((await stat(folder)).mode & 0o777).toString(8)).toBe("700");
			}
			expect(existsSync(join(guests, "planners", "D_1.disk"))).toBe(true);
			expect(
				git(root, "worktree", "list", "--porcelain").split("\n")
					.filter(line => line.startsWith("worktree ")),
			).toHaveLength(1);
			// The running backend can read its current credential, privately, whenever its link needs one.
			tokenFile = launches[1].env.CHOPIN_PLANNER_TOKEN_FILE;
			expect(((await stat(tokenFile)).mode & 0o777).toString(8)).toBe("600");
			expect((await readFile(tokenFile, "utf8")).trim()).toBe(issued[1]);
			running = launches[1].pid as number;
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
		expect(await stat(tokenFile).catch(() => "missing")).toBe("missing");
		expect((await entries(log)).filter(entry => entry.stopped)).toEqual([{ stopped: running }]);
		expect(() => process.kill(running, 0)).toThrow();
		// It left the machine: nothing of its launches or its disk is here.
		expect(await readdir(join(guests, "planners"))).toEqual([]);
		expect((await readdir(guests)).filter(name => name !== "planners")).toEqual([]);
		for (let token of issued) expect(printed).not.toContain(token);
		expect(printed).toContain("Planner for D_1");
	},
	30_000,
);

/** A Planner backend that records each launch and runs until it is told to stop. */
const STAYING_BACKEND = `
import { appendFileSync } from "node:fs";
let log = process.argv[2];
appendFileSync(log, JSON.stringify({ pid: process.pid, token: process.env.CHOPIN_PLANNER_TOKEN, checkout: process.env.CHOPIN_CHECKOUT, worktree: process.env.CHOPIN_WORKTREE }) + "\\n");
process.on("SIGTERM", () => {
	appendFileSync(log, JSON.stringify({ stopped: process.pid }) + "\\n");
	process.exit(0);
});
setInterval(() => {}, 1000);
`;

/**
 * A backend that forks a helper which ignores SIGTERM, as a shell wrapper or a language server
 * might. The first launch exits on its own once its helper runs; the next exits on SIGTERM.
 */
const FORKING_BACKEND = `
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
let log = process.argv[2];
let launches = 0;
try { launches = readFileSync(log, "utf8").split("\\n").filter(line => line.includes('"helper"')).length; } catch {}
let helper = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "ignore"] });
await new Promise(resolve => helper.stdout.once("data", resolve));
appendFileSync(log, JSON.stringify({ backend: process.pid, helper: helper.pid }) + "\\n");
if (launches === 0) process.exit(3);
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test.skipIf(process.platform === "win32")(
	"a backend works in a clone of its own, made before it starts with its repository's objects copied, and adds nothing to the repository it came from",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				}),
		});
		let state = await mkdtemp(join(scratch, "worktree-state-"));
		let root = await checkout();
		let sandbox = hostSandbox();
		let clone = join(sandbox.work, "score");
		let started = async () => {
			let log = join(state, `launches-${crypto.randomUUID()}.jsonl`);
			let script = join(state, "backend.ts");
			await writeFile(script, BACKEND);
			let abort = new AbortController();
			let quiet = { write: () => true };
			let serving = servePlanners({
				sandbox,
				url: `http://127.0.0.1:${chopin.port}`,
				machine: MACHINE,
				documents: ["D_1"],
				command: [process.execPath, script, log],
				checkouts: localCheckouts({ "octo-org/score": root }),
				directory: state,
				output: createOutput(quiet, quiet, {}),
				signal: abort.signal,
			});
			try {
				await until(async () => (await entries(log)).length >= 1, 20_000);
				return (await entries(log))[0];
			} finally {
				abort.abort();
				await serving;
			}
		};
		try {
			let first = await started();
			expect(first.env.CHOPIN_WORKTREE).toBe(clone);
			expect(await realpath(first.cwd)).toBe(await realpath(clone));
			expect(await readFile(join(clone, "sample.txt"), "utf8")).toBe("sample");
			expect(git(clone, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
			// Its objects are its own: it reads nothing of where it came from once it is made.
			expect(existsSync(join(clone, ".git", "objects", "info", "alternates"))).toBe(false);
			expect(
				git(root, "worktree", "list", "--porcelain").split("\n")
					.filter(line => line.startsWith("worktree ")),
			).toHaveLength(1);
		} finally {
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a backend's credential files are made while Chopin mints its GitHub token, which its clone waits for",
	async () => {
		let state = await mkdtemp(join(scratch, "overlap-state-"));
		let sandbox = hostSandbox();
		let mcpAsked = Promise.withResolvers<void>();
		/** What the launch had made by the time Chopin answered for its GitHub token. */
		let made: { mcp: boolean } | undefined;
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/mcp-token") mcpAsked.resolve();
				if (path === "/api/connector/github-token") {
					// GitHub is slow to mint it: the launch goes on meanwhile, or waits out the five seconds.
					await Promise.race([mcpAsked.promise, Bun.sleep(5_000)]);
					let mcp = await Promise.race([
						mcpAsked.promise.then(() => true),
						Bun.sleep(0).then(() => false),
					]);
					made ??= { mcp };
				}
				return await answerTokens(request) ?? Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				});
			},
		});
		let root = await checkout();
		let script = join(state, "backend.ts");
		let log = join(state, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": root }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox,
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(made).toEqual({ mcp: true });
			// It still starts only once all of it is there, in its repository.
			let [launched] = await entries(log);
			expect(launched.worktree).toBe(join(sandbox.work, "score"));
			expect(await readFile(join(sandbox.work, "score", "sample.txt"), "utf8")).toBe("sample");
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner on people's AI accounts keeps its sessions in a login of its own to its repository's database, ended as it stops",
	async () => {
		let state = await mkdtemp(join(scratch, "repository-store-"));
		let adapter = join(state, "adapter");
		await mkdir(adapter, { recursive: true });
		await writeFile(join(adapter, "postgres.js"), "export default {};\n");
		let database = `r_${"d".repeat(40)}`;
		let login = `${database}_00000000000000bb`;
		let credential = `chopin_p_${"P".repeat(43)}`;
		let asked: unknown[] = [];
		let ended: unknown[] = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/repository-store") {
					asked.push(await request.json());
					return Response.json({
						url: `postgresql://${login}@db.example.com:5432/${database}?sslmode=verify-full`,
						password: "the-planner-database-password",
						login,
						expiresAt: Date.now() + 1_800_000,
						validMs: 1_800_000,
					});
				}
				if (path === "/api/connector/repository-store/end") {
					ended.push(await request.json());
					return Response.json({ ended: true });
				}
				return Response.json({
					token: credential,
					expiresAt: Date.now() + 15 * 60_000,
					ai: "chopin",
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				});
			},
		});
		let root = await checkout();
		let script = join(state, "backend.ts");
		let log = join(state, "launches.jsonl");
		await writeFile(
			script,
			`import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
let atomic = process.env.ATOMIC_CODING_AGENT_DIR;
let settings = JSON.parse(readFileSync(join(atomic, "settings.json"), "utf8"));
appendFileSync(process.argv[2], JSON.stringify({
	url: settings.storage.options.url,
	password: readFileSync(settings.storage.secrets.password.file, "utf8"),
}) + "\\n");
setInterval(() => {}, 1000);
`,
		);
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": root }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
			agentStore: new AgentStore(
				"postgresql://db.example.com:5432/m_1",
				adapter,
				{ url: `http://127.0.0.1:${chopin.port}`, machine: MACHINE },
			),
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(await entries(log)).toEqual([{
				url: `postgresql://${login}@db.example.com:5432/${database}?sslmode=verify-full`,
				password: "the-planner-database-password",
			}]);
			expect(asked).toEqual([{ planner: credential }]);
			expect(ended).toEqual([]);
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
		expect(ended).toEqual([{ login }]);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner a writer reset in Chopin since its disk was made starts on a new disk, which records that reset",
	async () => {
		let state = await mkdtemp(join(scratch, "reset-state-"));
		// Its disk while it runs here, from a start before the reset.
		let folder = join(state, "guests", "planners");
		await mkdir(folder, { recursive: true, mode: 0o700 });
		await writeFile(join(folder, "D_1.disk"), "made before the reset");
		await writeFile(join(folder, "D_1.reset"), "1000\n");
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request =>
				await answerTokens(request) ?? Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
					reset: 2000,
				}),
		});
		let root = await checkout();
		let script = join(state, "backend.ts");
		let log = join(state, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let abort = new AbortController();
		let said = "";
		let quiet = { write: () => true };
		let serving = servePlanners({
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": root }),
			directory: state,
			output: createOutput({ write: (text: string) => (said += text, true) }, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(await readFile(join(folder, "D_1.disk"), "utf8")).toBe("");
			expect((await readFile(join(folder, "D_1.reset"), "utf8")).trim()).toBe("2000");
			expect(said).toContain(
				"Removed the disk of D_1's Planner (octo-org/score): its Planner was "
					+ "reset in Chopin. Any commits on it that were never pushed went with it.",
			);
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a backend's own children are killed with it, whether it exits by itself or is stopped",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				}),
		});
		let directory = await mkdtemp(join(scratch, "forking-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, FORKING_BACKEND);
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
		});
		let helpers: number[] = [];
		try {
			await until(async () => (await entries(log)).length >= 2, 20_000);
			helpers = (await entries(log)).map(entry => entry.helper as number);
			// The first backend's helper went before the backend was started again.
			expect(alive(helpers[0]!)).toBe(false);
			expect(alive(helpers[1]!)).toBe(true);

			let stopping = Date.now();
			abort.abort();
			await serving;
			expect(Date.now() - stopping).toBeLessThan(5_000 + 2_000);
			await until(async () => !alive(helpers[1]!), 1_000);
		} finally {
			abort.abort();
			for (let pid of helpers) if (alive(pid)) process.kill(pid, "SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

/**
 * A backend whose first launch can't find its interpreter, as `#!/usr/bin/env node` can't, and then
 * says more on its standard output, as a backend's log is.
 */
const FAILING_BACKEND = `
import { appendFileSync, readFileSync } from "node:fs";
let log = process.argv[2];
let launches = 0;
try { launches = readFileSync(log, "utf8").split("\\n").filter(Boolean).length; } catch {}
appendFileSync(log, process.pid + "\\n");
if (launches === 0) {
	process.stderr.write("\\n/usr/bin/env: 'node': No such file or directory (ghp_${
	"A".repeat(20)
})\\n");
	setTimeout(() => {
		process.stdout.write("more\\n");
		process.exit(127);
	}, 100);
} else {
	process.on("SIGTERM", () => process.exit(0));
	setInterval(() => {}, 1000);
}
`;

test.skipIf(process.platform === "win32")(
	"chopin status shows a Planner backend that exits early, by how it ended and the last lines it printed on either stream, scrubbed, until one stays up",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				}),
		});
		let directory = await mkdtemp(join(scratch, "failing-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.log");
		await writeFile(script, FAILING_BACKEND);
		let release = await lockWorkspace(directory, directory, { plannerCommand: true });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let status = () =>
			collectStatus({ directory, server: "https://chopin.example", source: "config", host });
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			failures: startFailures(directory, directory),
			healthyMs: 1000,
		});
		try {
			await until(async () => !!(await status()).connectors[0]?.failures, 10_000);
			let report = await status();
			let [failure] = report.connectors[0]!.failures!;
			expect(failure).toEqual({
				kind: "planner",
				document: "D_1",
				how: "exit 127",
				lines: [
					{
						source: "backend",
						text: "/usr/bin/env: 'node': No such file or directory ([redacted])",
					},
					{ source: "backend", text: "more" },
				],
				at: expect.any(String),
				retryAt: expect.any(String),
			});
			expect(formatStatus(report, Date.parse(failure!.retryAt!) - 22_000)).toContain(
				"              Planner for D_1: failing (exit 127: more), retrying in 22s",
			);
			// Never a credential it printed.
			expect(JSON.stringify(report)).not.toContain("ghp_");
			// The next launch stays up, so the failure goes.
			await until(async () => !(await status()).connectors[0]?.failures, 10_000);
			expect(formatStatus(await status()).join("\n")).not.toContain("Planner for D_1");
		} finally {
			abort.abort();
			await serving;
			await release();
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner backend that prints its credential and an --env value leaves neither in the failures file, chopin status or chopin's own output",
	async () => {
		let token = `chopin_p_${"P".repeat(43)}`;
		let secret = "review-opaque-api-secret";
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					token,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score" },
				}),
		});
		let directory = await mkdtemp(join(scratch, "leaking-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(
			script,
			"process.stderr.write(`CHOPIN_PLANNER_TOKEN=${process.env.CHOPIN_PLANNER_TOKEN} "
				+ "OPAQUE_API_KEY=${process.env.OPAQUE_API_KEY}\\n`);\nprocess.exit(127);\n",
		);
		let release = await lockWorkspace(directory, directory, { plannerCommand: true });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let status = () =>
			collectStatus({ directory, server: "https://chopin.example", source: "config", host });
		// Everything chopin writes: its own lines, and the backend's stderr it passes on.
		let written = "";
		let capture = {
			write: (chunk: string | Uint8Array) => {
				written += String(chunk);
				return true;
			},
		};
		let stderr = process.stderr.write;
		process.stderr.write = capture.write as typeof process.stderr.write;
		let abort = new AbortController();
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(capture, capture, {}),
			signal: abort.signal,
			failures: startFailures(directory, directory),
			env: { OPAQUE_API_KEY: secret },
		});
		try {
			await until(async () => !!(await status()).connectors[0]?.failures, 10_000);
			abort.abort();
			await serving;
			let report = await status();
			// What it printed is kept, with neither in it.
			expect(report.connectors[0]!.failures![0]!.lines).toEqual([
				{ source: "backend", text: "CHOPIN_PLANNER_TOKEN=[redacted] OPAQUE_API_KEY=[redacted]" },
			]);
			let failures = await readFile(
				join(
					directory,
					`${new Bun.CryptoHasher("sha256").update(directory).digest("hex")}.failures.json`,
				),
				"utf8",
			);
			let shown = {
				failures,
				status: formatStatus(report).join("\n"),
				json: JSON.stringify(report, null, 2),
				written,
			};
			for (let [where, text] of Object.entries(shown)) {
				expect({ where, token: text.includes(token), secret: text.includes(secret) })
					.toEqual({ where, token: false, secret: false });
			}
			// This terminal says how it ended, and nothing it printed; Chopin hears only its kind.
			expect(written).toContain("Planner for D_1 exited (exit 127)");
			expect(written).not.toContain("CHOPIN_PLANNER_TOKEN=");
		} finally {
			process.stderr.write = stderr;
			abort.abort();
			await serving;
			await release();
			await chopin.stop(true);
		}
	},
	30_000,
);

/**
 * A backend that exits early on its first two launches, as one refusing its checkout does: it says
 * why, then prints a notice that it is exiting, which is not the reason. The third stays up.
 */
const REFUSING_BACKEND = `
import { appendFileSync, readFileSync } from "node:fs";
let [log, home] = process.argv.slice(2);
let launches = 0;
try { launches = readFileSync(log, "utf8").split("\\n").filter(Boolean).length; } catch {}
appendFileSync(log, process.pid + "\\n");
if (launches < 2) {
	process.stderr.write("2026-11-04T02:05:16.714Z Attaching the document.\\n");
	process.stderr.write("2026-11-04T02:05:16.715Z Stopped attaching: unsafe-checkout: " + home + "/src/score has a credential helper (ghp_${
	"A".repeat(20)
})\\n");
	process.stderr.write("2026-11-04T02:05:16.716Z Exiting with code 1; starting again with a fresh credential.\\n\\n");
	process.exit(1);
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

for (let takesLines of [false, true]) {
	test.skipIf(process.platform === "win32")(
		takesLines
			? "a Planner backend that keeps exiting early reports to a Chopin that takes them how it ended, the kind of failure and the last lines it printed, scrubbed, and clears it once one stays up"
			: "a Planner backend that keeps exiting early reports to an older Chopin how it ended and the kind of failure, never the lines it printed, and clears it once one stays up",
		async () => {
			let reports: Array<{ authorization: string | null; body: any }> = [];
			let chopin = serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request): Promise<Response> {
					if (new URL(request.url).pathname === "/api/connector/planner/failure") {
						reports.push({
							authorization: request.headers.get("authorization"),
							body: await request.json(),
						});
						return Response.json({ recorded: true });
					}
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
						...takesLines ? { takesLines: true } : {},
					});
				},
			});
			let directory = await mkdtemp(join(scratch, "reported-"));
			// The repository its launches clone, as GitHub has it.
			repository(directory);
			let script = join(directory, "backend.ts");
			await writeFile(script, REFUSING_BACKEND);
			let release = await lockWorkspace(directory, directory, { plannerCommand: true });
			let abort = new AbortController();
			let quiet = { write: () => true };
			let serving = servePlanners({
				sandbox: HOST_SANDBOX,
				url: `http://127.0.0.1:${chopin.port}`,
				machine: MACHINE,
				// Started by its address, as Chopin tells a connector; its reports name it by id.
				documents: ["https://chopin.example/octo-org/score/plan"],
				command: [process.execPath, script, join(directory, "launches.log"), userHome()],
				checkouts: localCheckouts({ "octo-org/score": directory }),
				directory,
				output: createOutput(quiet, quiet, {}),
				signal: abort.signal,
				healthyMs: 1000,
			});
			try {
				await until(async () => reports.length >= 3, 15_000);
				let [first, second, cleared] = reports;
				// How it ended and the kind of failure its last line tells; and, where Chopin takes them,
				// the last lines it printed, scrubbed of what can be a credential.
				let failure = (attempts: number) => ({
					attempts,
					how: "exit 1",
					reason: "other",
					...takesLines
						? {
							lines: [
								"2026-11-04T02:05:16.714Z Attaching the document.",
								`2026-11-04T02:05:16.715Z Stopped attaching: unsafe-checkout: ${userHome()}/src/score has a credential helper ([redacted])`,
								"2026-11-04T02:05:16.716Z Exiting with code 1; starting again with a fresh credential.",
							].map(text => ({ source: "backend", text })),
						}
						: {},
					at: expect.any(Number),
				});
				expect(first!.authorization).toBe(`Bearer ${MACHINE}`);
				expect(first!.body).toEqual({ document: "D_1", failure: failure(1) });
				expect(second!.body).toEqual({ document: "D_1", failure: failure(2) });
				// The third launch stays up, so what was reported goes.
				expect(cleared!.body).toEqual({ document: "D_1" });
				expect(JSON.stringify(reports)).not.toContain("ghp_");
			} finally {
				abort.abort();
				await serving;
				await release();
				await chopin.stop(true);
			}
		},
		30_000,
	);
}

test.skipIf(process.platform === "win32")(
	"a Planner the machine's pool had no room for tells neither Chopin nor the machine's records of the other launches the connector named",
	async () => {
		let reports: unknown[] = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				if (new URL(request.url).pathname === "/api/connector/planner/failure") {
					reports.push(await request.json());
					return Response.json({ recorded: true });
				}
				return Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
					takesLines: true,
				});
			},
		});
		let directory = await mkdtemp(join(scratch, "no-room-"));
		repository(directory);
		let release = await lockWorkspace(directory, directory, { plannerCommand: true });
		// Two other launches hold the machine; the connector's refusal names them.
		let others = ["the build run-of-another", "the Planner of another-document"];
		let full = hostSandbox({
			spawn: () =>
				awaitingStart("ignore", async () => {
					throw new NoRoom(
						roomRefusal(10, `2 agents (${others.join(", ")}) use 8 GiB of its 8 GiB memory limit`),
					);
				}),
		});
		let abort = new AbortController();
		let quiet = { write: () => true };
		let failures = startFailures(directory, directory);
		let serving = servePlanners({
			sandbox: full,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, "--version"],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			failures,
			healthyMs: 1000,
		});
		try {
			await until(async () => reports.length >= 1, 15_000);
			let kept = await readFile(
				join(
					directory,
					`${new Bun.CryptoHasher("sha256").update(directory).digest("hex")}.failures.json`,
				),
				"utf8",
			);
			for (let [where, text] of Object.entries({ reports: JSON.stringify(reports), kept })) {
				for (let other of ["run-of-another", "another-document", "no room"]) {
					expect({ where, other, told: text.includes(other) }).toEqual({
						where,
						other,
						told: false,
					});
				}
			}
			expect(reports[0]).toMatchObject({ document: "D_1", failure: { attempts: 1 } });
			expect((reports[0] as { failure: object }).failure).not.toHaveProperty("lines");
		} finally {
			abort.abort();
			await serving;
			await release();
			await chopin.stop(true);
		}
	},
	30_000,
);

test("the reason a backend exited is its last stderr line that says why, not that it is exiting", () => {
	// The reason comes before the notice that it is leaving, and loses its colors and its time.
	expect(startFailureReason([
		"2026-11-04T02:05:16.714Z Attaching the document.",
		"\u001b[31m2026-11-04T02:05:16.715Z error: no access to octo-org/score\u001b[0m",
		"2026-11-04T02:05:16.716Z Exiting with code 1; starting again.",
	])).toBe("error: no access to octo-org/score");
	// With nothing but a notice, the notice is all there is.
	expect(startFailureReason(["exited with code 3"])).toBe("exited with code 3");
	expect(startFailureReason([])).toBeUndefined();
	expect(startFailureReason(["  ", "\u001b[0m"])).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
	"a server that does not know the failure report is told once, not on every launch",
	async () => {
		let reports = 0;
		let credentials = 0;
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request): Response {
				if (new URL(request.url).pathname === "/api/connector/planner/failure") {
					reports++;
					return Response.json({ error: "not-found" }, { status: 404 });
				}
				if (new URL(request.url).pathname === "/api/connector/planner") credentials++;
				return Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: "D_1", repository: "octo-org/score", url: "http://x" },
				});
			},
		});
		let directory = await mkdtemp(join(scratch, "unknown-report-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(script, "process.exit(1);\n");
		let release = await lockWorkspace(directory, directory, { plannerCommand: true });
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			healthyMs: 1000,
		});
		try {
			// A third launch means two failures went by after the first one was reported.
			await until(async () => credentials >= 3, 15_000);
			expect(reports).toBe(1);
		} finally {
			abort.abort();
			await serving;
			await release();
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"chopin status shows a Planner stopped for good, not retrying, once Chopin refuses its credential",
	async () => {
		let asked = 0;
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				asked++
					? Response.json({}, { status: 404 })
					: Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 60_000,
						document: { id: "D_1", repository: "octo-org/score" },
					}),
		});
		let directory = await mkdtemp(join(scratch, "refused-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(script, "process.stderr.write('node: not found\\n');\nprocess.exit(127);\n");
		let release = await lockWorkspace(directory, directory, { plannerCommand: true });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let quiet = { write: () => true };
		let abort = new AbortController();
		// The backend exits 127, then Chopin refuses the next credential, which ends the Planner.
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			failures: startFailures(directory, directory),
		});
		let status = () =>
			collectStatus({ directory, server: "https://chopin.example", source: "config", host });
		try {
			await until(async () => !!(await status()).connectors[0]?.failures?.[0]?.stopped, 20_000);
			let report = await status();
			expect(report.connectors[0]!.failures).toEqual([{
				kind: "planner",
				document: "D_1",
				how: "Chopin refused the request (http-404).",
				stopped: true,
				at: expect.any(String),
			}]);
			expect(formatStatus(report, Date.now() + 60_000)).toContain(
				"              Planner for D_1: stopped: Chopin refused the request (http-404).",
			);
		} finally {
			abort.abort();
			await serving;
			await release();
			await chopin.stop(true);
		}
	},
	30_000,
);

test("on Windows a stopped backend's process tree is ended with taskkill", async () => {
	let backend = { pid: 4321, kill: mock(() => true) };
	let run = mock(async (_command: string[]) => 0);
	await stopBackend(backend, { platform: "win32", run, graceMs: 5_000 });
	expect(run.mock.calls).toEqual([[["taskkill", "/T", "/F", "/PID", "4321"]]]);
	expect(backend.kill).not.toHaveBeenCalled();

	// Where taskkill cannot end it, the backend itself still is.
	await stopBackend(backend, { platform: "win32", run: async () => 1, graceMs: 5_000 });
	expect(backend.kill).toHaveBeenCalledTimes(1);
});

test("stopBackend awaits stopSession for a session launch without invoking taskkill", async () => {
	let stopped: number[] = [];
	let backend = {
		pid: 4321,
		kill: mock(() => true),
		stopSession: async (graceMs: number) => {
			stopped.push(graceMs);
		},
	};
	let run = mock(async (_command: string[]) => 0);
	await stopBackend(backend, { platform: "win32", run, graceMs: 5_000 });
	await stopBackend(backend, { platform: "linux", run, graceMs: 2_500 });
	expect(stopped).toEqual([5_000, 2_500]);
	expect(run).not.toHaveBeenCalled();
	expect(backend.kill).not.toHaveBeenCalled();
});

test("a session Planner that exits on its own still awaits stopSession before dispatchedPlanners.stop returns", async () => {
	let root = await checkout();
	let directory = await mkdtemp(join(scratch, "planner-stop-session-"));
	let chopin = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return Response.json({
				token: `chopin_p_${"P".repeat(43)}`,
				expiresAt: Date.now() + 60_000,
				document: { id: "doc-self-exit", repository: "octo-org/score" },
			});
		},
	});
	let releaseStopSession = Promise.withResolvers<void>();
	let stopSessionCalled = Promise.withResolvers<void>();
	let stopSessionDone = false;
	let exitedSelf = Promise.withResolvers<void>();
	let sessionSandbox: Sandbox = {
		report: { engine: "windows" },
		work: process.cwd(),
		bridge: { command: process.execPath, args: [] },
		spawn() {
			let child = Object.assign(new EventEmitter(), {
				stdin: null,
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				pid: 9_999_992,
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
				child.exitCode = 0;
				child.emit("exit", 0, null);
				child.stdout.end();
				child.stderr.end();
				child.emit("close", 0, null);
				exitedSelf.resolve();
			}, 10);
			return child as unknown as Spawned;
		},
		close: async () => {},
	};
	let abort = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url.origin,
		machine: MACHINE,
		command: ["planner-backend"],
		checkouts: localCheckouts({ "octo-org/score": root }),
		directory,
		output: createOutput(),
		signal: abort.signal,
		sandbox: sessionSandbox,
	});
	try {
		planners.assign([{
			id: "doc-self-exit",
			url: `${chopin.url.origin}/documents/octo-org/score/self`,
		}]);
		await exitedSelf.promise;
		abort.abort();
		let stopped = false;
		let stopping = planners.stop().then(() => {
			stopped = true;
		});
		await Promise.race([
			stopSessionCalled.promise,
			Bun.sleep(1_000).then(() => {
				throw new Error("stopSession was not called after self-exit");
			}),
		]);
		await Bun.sleep(40);
		expect(stopped).toBe(false);
		expect(stopSessionDone).toBe(false);
		releaseStopSession.resolve();
		await stopping;
		expect(stopped).toBe(true);
		expect(stopSessionDone).toBe(true);
	} finally {
		releaseStopSession.resolve();
		abort.abort();
		await planners.stop().catch(() => {});
		await chopin.stop(true);
	}
});

test("--planner-command splits into words as a shell would, quotes and escapes included", () => {
	expect(commandWords(`my-planner --label="hello world" 'a b'c --x=\\"y\\" "C:\\\\dir"`))
		.toEqual(["my-planner", "--label=hello world", "a bc", '--x="y"', "C:\\dir"]);
	expect(commandWords(`node '/path with "quotes"/run.js' one\\ word "it's"`))
		.toEqual(["node", '/path with "quotes"/run.js', "one word", "it's"]);
	expect(commandWords(`  spaced   out  `)).toEqual(["spaced", "out"]);
	expect(commandWords(`say ""`)).toEqual(["say", ""]);
	expect(() => commandWords(`my-planner --label="hello`)).toThrow(/unmatched double quote/);
	expect(() => commandWords(`my-planner 'hello`)).toThrow(/unmatched single quote/);
});

test.skipIf(process.platform === "win32")(
	"connect --planner-command alone runs the Planners Chopin asks for, and stops one it no longer asks for",
	async () => {
		let { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
		let { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		let { CallToolRequestSchema, ListToolsRequestSchema } = await import(
			"@modelcontextprotocol/sdk/types.js"
		);
		let registered: Record<string, string | null>[] = [];
		let asked: unknown[] = [];
		/** Each Planner poll's `planners`, in order. */
		let polls: string[][] = [];
		let release = Promise.withResolvers<void>();
		let document = "";
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") return Response.json({ token: MACHINE });
				if (path === "/api/connector/connections") {
					registered.push({
						protocol: request.headers.get("chopin-connector-protocol"),
						planner: request.headers.get("chopin-connector-planner"),
						plannerCommand: request.headers.get("chopin-connector-planner-command"),
					});
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					asked.push(await request.json());
					return Response.json({
						token: `chopin_p_${String(asked.length).padStart(43, "P")}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: document },
					});
				}
				if (path === "/api/connector/machine") return Response.json({ login: "ada" });
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let mcp = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcp.setRequestHandler(CallToolRequestSchema, async call => {
					let args = (call.params.arguments ?? {}) as { planners?: string[] };
					let value: unknown = {};
					if (call.params.name === "wait_for_work" && args.planners) {
						polls.push(args.planners);
						if (polls.length === 1) {
							value = { kind: "planners", planners: [{ id: "D_1", url: document }] };
						} else if (polls.length === 2) {
							// Chopin places the document elsewhere, and says why.
							await release.promise;
							value = {
								kind: "planners",
								planners: [],
								stopped: { D_1: "Chopin moved this Planner to another pool machine." },
							};
						} else await new Promise(() => {});
					} else if (call.params.name === "wait_for_work") {
						// No work for this checkout; the work poll waits.
						await new Promise(() => {});
					}
					return { content: [{ type: "text", text: JSON.stringify(value) }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await mcp.connect(transport);
				return transport.handleRequest(request);
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		document = `${origin}/octo-org/score/plan`;
		let directory = await mkdtemp(join(scratch, "dispatched-"));
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let { folder: repositories, root } = await upstream();
		let state = await mkdtemp(join(scratch, "state-"));
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let status = () =>
			collectStatus({ directory: state, server: origin, source: "config", host, timeoutMs: 500 });
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			"--capability",
			"size:8",
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: state,
				CHOPIN_POOL_KEY: POOL_KEY,
				CHOPIN_TEST_REPOSITORIES: repositories,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = Promise.all([
			new Response(connector.stdout).text(),
			new Response(connector.stderr).text(),
		]);
		try {
			await until(async () => (await entries(log)).length >= 1, 15_000);
			// It said it can run Planners, without running any of its own.
			expect(registered[0]).toEqual({
				protocol: String(CONNECTOR_PROTOCOL),
				planner: null,
				plannerCommand: "1",
			});
			// Its credential is asked for by the id Chopin named, which Chopin finds without GitHub.
			expect(asked).toEqual([{ document: "D_1" }]);
			let [launched] = await entries(log);
			// A dispatched Planner gets its launch's own clone of its repository, and its repository in
			// its sandbox, its disk in a private folder.
			let guests = join(await realpath(state), "guests");
			expect(dirname(dirname(launched.checkout))).toBe(guests);
			expect(git(launched.checkout, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
			expect(launched.worktree).toBe(join(state, "work", "score"));
			let folder = join(guests, "planners");
			expect(((await stat(folder)).mode & 0o777).toString(8)).toBe("700");
			expect(existsSync(join(folder, "D_1.disk"))).toBe(true);
			await until(async () => polls.length >= 2, 5_000);
			expect(polls.slice(0, 2)).toEqual([[], ["D_1"]]);
			// chopin status says the machine can run Planners, and names none of its documents.
			let report = await status();
			expect(report.connectors[0]).toMatchObject({ running: true, canRunPlanners: true });
			expect(formatStatus(report)).toContain("              Can run the Planners Chopin asks for");
			expect(JSON.stringify(report)).not.toContain(document);

			release.resolve();
			await until(async () => (await entries(log)).some(entry => entry.stopped), 10_000);
			expect((await entries(log)).filter(entry => entry.stopped)).toEqual([{
				stopped: launched.pid,
			}]);
			await until(async () => polls.length >= 3, 5_000);
			expect(polls[2]).toEqual([]);
			// Not started again once Chopin stopped asking.
			await Bun.sleep(1_500);
			expect((await entries(log)).filter(entry => entry.pid)).toHaveLength(1);

			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			let [stdout, stderr] = await output;
			expect(`${stdout}${stderr}`).not.toContain("chopin_p_");
			// Its own output says why the Planner stopped, once.
			expect(stdout.split(`Stopped the Planner for D_1`)).toHaveLength(2);
			expect(stdout).toContain(
				"Stopped the Planner for D_1: Chopin moved this Planner to another pool machine.",
			);
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

/**
 * A Planner backend that exits 0 by itself shortly after it starts, as one does once Chopin closes
 * its link on a deliberate stop. Each launch is logged, and its exit before it happens.
 */
const LEAVING_BACKEND = `
import { appendFileSync } from "node:fs";
let log = process.argv[2];
appendFileSync(log, JSON.stringify({ pid: process.pid }) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setTimeout(() => {
	appendFileSync(log, JSON.stringify({ exited: process.pid }) + "\\n");
	process.exit(0);
}, 300);
`;

test.skipIf(process.platform === "win32")(
	"connect --planner-command does not start again a Planner whose link Chopin closed as it stopped asking for it",
	async () => {
		let { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
		let { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		let { CallToolRequestSchema, ListToolsRequestSchema } = await import(
			"@modelcontextprotocol/sdk/types.js"
		);
		let polls: string[][] = [];
		let told = false;
		let document = "";
		let directory = await mkdtemp(join(scratch, "withdrawn-"));
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, LEAVING_BACKEND);
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") return Response.json({ token: MACHINE });
				if (path === "/api/connector/connections") {
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: document },
					});
				}
				if (path === "/api/connector/machine") return Response.json({ login: "ada" });
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let mcp = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcp.setRequestHandler(CallToolRequestSchema, async call => {
					let args = (call.params.arguments ?? {}) as { planners?: string[] };
					let value: unknown = {};
					if (call.params.name === "wait_for_work" && args.planners) {
						polls.push(args.planners);
						if (polls.length === 1) {
							value = { kind: "planners", planners: [{ id: "D_1", url: document }] };
						} else if (!told) {
							// Chopin moves it elsewhere: it closes the backend's link, which exits 0, and
							// this answer, later than a restart's first backoff, stops asking for it. It goes to
							// every poll asked before then: the one out when it exited is asked again at once.
							await until(async () => (await entries(log)).some(entry => entry.exited), 10_000);
							await Bun.sleep(1_500);
							told = true;
							value = { kind: "planners", planners: [] };
						} else await new Promise(() => {});
					} else if (call.params.name === "wait_for_work") await new Promise(() => {});
					return { content: [{ type: "text", text: JSON.stringify(value) }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await mcp.connect(transport);
				return transport.handleRequest(request);
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		document = `${origin}/octo-org/score/plan`;
		let { folder: repositories } = await upstream();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			"--capability",
			"size:8",
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: state,
				CHOPIN_POOL_KEY: POOL_KEY,
				CHOPIN_TEST_REPOSITORIES: repositories,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = Promise.all([
			new Response(connector.stdout).text(),
			new Response(connector.stderr).text(),
		]);
		try {
			await until(async () => polls.length >= 3, 20_000);
			expect(polls[2]).toEqual([]);
			// The next poll is asked once Chopin's answer was taken.
			await until(async () => told && polls.length >= 4, 20_000);
			// Launched once: never started again between its exit and Chopin's answer.
			expect((await entries(log)).filter(entry => entry.pid)).toHaveLength(1);

			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			let [stdout] = await output;
			expect(stdout).not.toContain("starting it again");
			expect(stdout.split(`Stopped the Planner for D_1`)).toHaveLength(2);
			expect(stdout).toContain(
				`Stopped the Planner for D_1: Chopin no longer asks this machine to run it.`,
			);
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"connect --planner-command names a Planner stopped for good as held in its poll to a Chopin whose connection said it takes them",
	async () => {
		let { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
		let { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		let { CallToolRequestSchema, ListToolsRequestSchema } = await import(
			"@modelcontextprotocol/sdk/types.js"
		);
		let polls: Array<Record<string, unknown>> = [];
		let document = "";
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") return Response.json({ token: MACHINE });
				if (path === "/api/connector/connections") {
					return Response.json({ token: "connection-token", takesHeld: true });
				}
				// Chopin refuses the Planner its credential: it stops for good.
				if (path === "/api/connector/planner") {
					return Response.json({ error: "document-forbidden" }, { status: 403 });
				}
				if (path === "/api/connector/machine") return Response.json({ login: "ada" });
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let mcp = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcp.setRequestHandler(CallToolRequestSchema, async call => {
					let args = (call.params.arguments ?? {}) as { planners?: string[] };
					let value: unknown = {};
					if (call.params.name === "wait_for_work" && args.planners) {
						polls.push(args);
						if (polls.length === 1) {
							value = { kind: "planners", planners: [{ id: "D_1", url: document }] };
						} else await new Promise(() => {});
					} else if (call.params.name === "wait_for_work") await new Promise(() => {});
					return { content: [{ type: "text", text: JSON.stringify(value) }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await mcp.connect(transport);
				return transport.handleRequest(request);
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		document = `${origin}/octo-org/score/plan`;
		let { folder: repositories } = await upstream();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			"--capability",
			"size:8",
			"--planner-command",
			`${process.execPath} --version`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: state,
				CHOPIN_POOL_KEY: POOL_KEY,
				CHOPIN_TEST_REPOSITORIES: repositories,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await until(async () => polls.some(poll => poll.held), 20_000);
			expect(polls[0]).toEqual({ planners: [] });
			// Stopped for good and still assigned: named apart, at once, as running nowhere.
			expect(polls.at(-1)).toEqual({ planners: [], held: ["D_1"] });
			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"connect --planner-command starts a Planner that exited again at once when Chopin's Planner poll says a person asked for it",
	async () => {
		let { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
		let { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		let { CallToolRequestSchema, ListToolsRequestSchema } = await import(
			"@modelcontextprotocol/sdk/types.js"
		);
		let polls: string[][] = [];
		let told = false;
		let document = "";
		let directory = await mkdtemp(join(scratch, "asked-"));
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, LEAVING_BACKEND);
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") return Response.json({ token: MACHINE });
				if (path === "/api/connector/connections") {
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: document },
					});
				}
				if (path === "/api/connector/machine") return Response.json({ login: "ada" });
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let mcp = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcp.setRequestHandler(CallToolRequestSchema, async call => {
					let args = (call.params.arguments ?? {}) as { planners?: string[] };
					let value: unknown = {};
					if (call.params.name === "wait_for_work" && args.planners) {
						polls.push(args.planners);
						if (polls.length === 1) {
							value = { kind: "planners", planners: [{ id: "D_1", url: document }] };
						} else if (!told) {
							// Once the backend has exited, and the connector waits on this answer, Chopin still
							// asks for it, because a person asked now. It goes to every poll asked before then:
							// the one out when it exited is asked again at once.
							await until(async () => (await entries(log)).some(entry => entry.exited), 10_000);
							await Bun.sleep(500);
							told = true;
							value = {
								kind: "planners",
								planners: [{ id: "D_1", url: document }],
								retry: ["D_1"],
							};
						} else await new Promise(() => {});
					} else if (call.params.name === "wait_for_work") await new Promise(() => {});
					return { content: [{ type: "text", text: JSON.stringify(value) }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await mcp.connect(transport);
				return transport.handleRequest(request);
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		document = `${origin}/octo-org/score/plan`;
		let { folder: repositories } = await upstream();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			"--capability",
			"size:8",
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: state,
				CHOPIN_POOL_KEY: POOL_KEY,
				CHOPIN_TEST_REPOSITORIES: repositories,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = Promise.all([
			new Response(connector.stdout).text(),
			new Response(connector.stderr).text(),
		]);
		try {
			await until(async () => (await entries(log)).filter(entry => entry.pid).length >= 2, 20_000);
			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			let [stdout] = await output;
			expect(stdout).toContain(`Starting the Planner for D_1 again now, as someone asked.`);
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a dispatched Planner that exits by itself starts again only once Chopin's Planner poll still asks for it",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request =>
				new URL(request.url).pathname === "/api/connector/planner"
					? Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: "http://x/plan" },
					})
					: new Response(null, { status: 404 }),
		});
		let directory = await mkdtemp(join(scratch, "confirm-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, LEAVING_BACKEND);
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		});
		let launches = async () => (await entries(log)).filter(entry => entry.pid).length;
		let exits = async () => (await entries(log)).filter(entry => entry.exited).length;
		try {
			planners.assign([{ id: "D_1", url: "http://x/plan" }]);
			expect(planners.running()).toEqual(["D_1"]);
			let poke = planners.changed!();
			await until(async () => await exits() === 1, 10_000);
			// Until Chopin answers, the Planner poll no longer names it, and it waits.
			await until(async () => planners.running().length === 0, 5_000);
			// The poll is asked again at once, so Chopin hears it now.
			expect(poke.aborted).toBe(true);
			await Bun.sleep(1_500);
			expect(await launches()).toBe(1);

			// Chopin still asks for it: it starts again, on the reconnect backoff.
			planners.assign([{ id: "D_1", url: "http://x/plan" }]);
			await until(async () => await launches() === 2, 5_000);
			expect(said).toContain("Planner for D_1 exited (exit 0); starting it again in");
			await until(async () => await exits() === 2, 10_000);
			await until(async () => planners.running().length === 0, 5_000);

			// Chopin answered a poll that no longer named it without a change: it was withdrawn.
			planners.unchanged([]);
			await Bun.sleep(1_500);
			expect(await launches()).toBe(2);
			expect(said).toContain(
				"Stopped the Planner for D_1: Chopin no longer asks this machine to run it.",
			);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner whose person must sign in again says so, and where, in Chopin's words, and keeps asking",
	async () => {
		let asked = 0;
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => {
				if (new URL(request.url).pathname !== "/api/connector/planner") {
					return new Response(null, { status: 404 });
				}
				asked++;
				return Response.json({
					error: "requester-sign-in-required",
					message: "@member isn't signed in to Chopin now, so their Planner can't run on this "
						+ "machine. They can sign in again at https://chopin.test.",
				}, { status: 409 });
			},
		});
		let directory = await mkdtemp(join(scratch, "signed-out-"));
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			command: [process.execPath, "-e", ""],
			checkouts: localCheckouts({}),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		});
		try {
			planners.assign([{ id: "D_1", url: "http://x/plan" }]);
			await until(async () => asked >= 2, 10_000);
			expect(said).toContain(
				"@member isn't signed in to Chopin now, so their Planner can't run on this machine. They "
					+ "can sign in again at https://chopin.test. Asking again in",
			);
			expect(said).not.toContain("Can't get a Planner credential");
			expect(planners.running()).toEqual(["D_1"]);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"a dispatched Planner that exited starts again at once when Chopin says a person asked, and a running one is left as it is",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request =>
				new URL(request.url).pathname === "/api/connector/planner"
					? Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "octo-org/score", url: "http://x/plan" },
					})
					: new Response(null, { status: 404 }),
		});
		let directory = await mkdtemp(join(scratch, "retry-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let leaving = join(directory, "leaving.ts");
		let staying = join(directory, "staying.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(leaving, LEAVING_BACKEND);
		await writeFile(staying, STAYING_BACKEND);
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let options = {
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		};
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			...options,
			command: [process.execPath, leaving, log],
		});
		let launches = async () => (await entries(log)).filter(entry => entry.pid).length;
		let random = Math.random;
		// Every restart waits the longest its backoff allows: 1 s, then 2 s, then 4 s.
		Math.random = () => 0.999;
		let D_1 = [{ id: "D_1", url: "http://x/plan" }];
		let exited = async (count: number) => {
			await until(
				async () => (await entries(log)).filter(entry => entry.exited).length === count,
				10_000,
			);
			await until(async () => planners.running().length === 0, 5_000);
		};
		try {
			planners.assign(D_1);
			await exited(1);
			// Asked for again as usual: it waits out its backoff before it starts.
			let asked = Date.now();
			planners.assign(D_1);
			await until(async () => await launches() === 2, 5_000);
			expect(Date.now() - asked).toBeGreaterThanOrEqual(900);
			await exited(2);

			// Asked for again because a person asked: it starts at once, without the 2 s backoff. That
			// it skipped the wait is what it says as it starts, not how long a busy machine took to
			// launch it.
			let hurried = () =>
				said.split("Starting the Planner for D_1 again now, as someone asked.").length - 1;
			planners.assign(D_1, undefined, ["D_1"]);
			await until(async () => await launches() === 3, 5_000);
			expect(hurried()).toBe(1);
			await exited(3);

			// Already waiting out its 4 s backoff when a person asks: the wait is cut short.
			planners.assign(D_1);
			await Bun.sleep(300);
			expect(await launches()).toBe(3);
			planners.assign(D_1, undefined, ["D_1"]);
			await until(async () => await launches() === 4, 5_000);
			expect(hurried()).toBe(2);
		} finally {
			Math.random = random;
			abort.abort();
			await planners.stop();
		}

		// A backend that is running is never stopped or started twice for it.
		let alive = new AbortController();
		let runs = join(directory, "staying.jsonl");
		let kept = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			...options,
			signal: alive.signal,
			command: [process.execPath, staying, runs],
		});
		try {
			kept.assign(D_1);
			await until(
				async () => (await entries(runs)).filter(entry => entry.pid).length === 1,
				10_000,
			);
			kept.assign(D_1, undefined, ["D_1"]);
			await Bun.sleep(1_500);
			expect((await entries(runs)).filter(entry => entry.pid)).toHaveLength(1);
			expect((await entries(runs)).filter(entry => entry.stopped)).toHaveLength(0);
			expect(kept.running()).toEqual(["D_1"]);
		} finally {
			alive.abort();
			await kept.stop();
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner Chopin stopped because its document was deleted says why, and its disk goes once it has exited, never before",
	async () => {
		const DOCUMENT = "00000000-0000-4000-8000-0000000000d1";
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request =>
				new URL(request.url).pathname === "/api/connector/planner"
					? Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: DOCUMENT, repository: "octo-org/score", url: "http://x/plan" },
					})
					: new Response(null, { status: 404 }),
		});
		let url = `http://127.0.0.1:${chopin.port}`;
		let directory = await mkdtemp(join(scratch, "deleted-"));
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url,
			machine: MACHINE,
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		});
		let slot = guestPlannerSlot(directory, DOCUMENT);
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			await until(async () => (await entries(log)).some(entry => entry.pid), 10_000);
			// The disk its sandbox would run on, which its launch holds.
			await writeFile(plannerDisk(slot), "");
			planners.assign([], { [DOCUMENT]: "ana deleted this document." });
			// Only a yielded Planner is named as leaving, which a Chopin that never yields one refuses.
			expect(planners.leaving!()).toEqual([]);
			expect(said).toContain(`Stopped the Planner for ${DOCUMENT}: ana deleted this document.`);
			await until(async () => !existsSync(plannerDisk(slot)), 10_000);
			// Gone only once its backend had exited and let go of the disk.
			expect((await entries(log)).some(entry => entry.stopped)).toBe(true);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	40_000,
);

/**
 * A Planner backend that exits by itself once `close` exists, as one whose link Chopin closed does
 * once its sessions are closed, and otherwise runs until it is told to stop.
 */
const YIELDING_BACKEND = `
import { appendFileSync, existsSync } from "node:fs";
let [log, close] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ pid: process.pid }) + "\\n");
process.on("SIGTERM", () => {
	appendFileSync(log, JSON.stringify({ stopped: process.pid }) + "\\n");
	process.exit(0);
});
setInterval(() => {
	if (!existsSync(close)) return;
	appendFileSync(log, JSON.stringify({ exited: process.pid }) + "\\n");
	process.exit(0);
}, 100);
`;

/**
 * A connector's dispatched Planners for one document of octo-org/score, run by `YIELDING_BACKEND`.
 * With `refusedAfterMs`, Chopin refuses the launch's GitHub token, that long after it was asked.
 */
async function yielding(name: string, options: { refusedAfterMs?: number } = {}) {
	const DOCUMENT = "00000000-0000-4000-8000-0000000000e1";
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/github-token" && options.refusedAfterMs !== undefined) {
				await Bun.sleep(options.refusedAfterMs);
				return await answerTokens(request, { "octo-org/score": "repository-forbidden" })
					?? new Response(null, { status: 404 });
			}
			return await answerTokens(request) ?? (path === "/api/connector/planner"
				? Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: DOCUMENT, repository: "octo-org/score", url: "http://x/plan" },
				})
				: new Response(null, { status: 404 }));
		},
	});
	let directory = await mkdtemp(join(scratch, name));
	repository(directory);
	let script = join(directory, "backend.ts");
	let log = join(directory, "launches.jsonl");
	let close = join(directory, "close");
	await writeFile(script, YIELDING_BACKEND);
	let abort = new AbortController();
	let said = "";
	let sink = {
		write: (text: string) => {
			said += text;
			return true;
		},
	};
	let planners = dispatchedPlanners({
		sandbox: HOST_SANDBOX,
		url: `http://127.0.0.1:${chopin.port}`,
		machine: MACHINE,
		command: [process.execPath, script, log, close],
		checkouts: localCheckouts({ "octo-org/score": directory }),
		directory,
		output: createOutput(sink, sink, {}),
		signal: abort.signal,
		yieldCloseMs: 1_500,
	});
	let slot = guestPlannerSlot(directory, DOCUMENT);
	return {
		DOCUMENT,
		planners,
		slot,
		/** Whether a launch of its has a folder of its own here, its tokens in it. */
		launched: async () =>
			(await readdir(join(directory, "guests")).catch(() => [] as string[])).some(name =>
				name.startsWith("planner-")
			),
		close,
		said: () => said,
		launches: async () => (await entries(log)).filter(entry => entry.pid).length,
		stopped: async () => (await entries(log)).filter(entry => entry.stopped).length,
		exited: async () => (await entries(log)).filter(entry => entry.exited).length,
		/** Its launch has started, and has its disk, as its sandbox's would be. */
		started: async (count = 1) => {
			await until(
				async () => (await entries(log)).filter(entry => entry.pid).length === count,
				10_000,
			);
			await writeFile(plannerDisk(slot), "");
		},
		async end() {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		},
	};
}

test.skipIf(process.platform === "win32")(
	"a Planner Chopin withdraws as it yields exits by itself, isn't started again, and its disk and launch go, while the poll names it as leaving",
	async () => {
		let it = await yielding("yield-");
		let { planners, DOCUMENT, slot } = it;
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			await it.started();
			expect(await it.launched()).toBe(true);
			let poke = planners.changed!();

			planners.assign([], undefined, undefined, [DOCUMENT]);
			expect(planners.running()).toEqual([]);
			expect(planners.leaving!()).toEqual([DOCUMENT]);
			// It has its time to close its sessions and exit: nothing stops it, and its disk stays.
			await Bun.sleep(700);
			expect(await it.stopped()).toBe(0);
			expect(planners.leaving!()).toEqual([DOCUMENT]);
			expect(existsSync(plannerDisk(slot))).toBe(true);
			expect(poke.aborted).toBe(false);

			// Its link closed: it exits by itself, and once its slot is gone it is no longer leaving.
			await writeFile(it.close, "");
			await until(async () => planners.leaving!().length === 0, 10_000);
			expect(await it.exited()).toBe(1);
			expect(await it.stopped()).toBe(0);
			expect(existsSync(plannerDisk(slot))).toBe(false);
			expect(await it.launched()).toBe(false);
			// The Planner poll is asked again at once, so Chopin hears it has gone.
			expect(poke.aborted).toBe(true);
			await Bun.sleep(1_500);
			expect(await it.launches()).toBe(1);
		} finally {
			await it.end();
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a yielded Planner that doesn't exit in its time is stopped, and one placed here again meanwhile starts once it has gone",
	async () => {
		let it = await yielding("yield-late-");
		let { planners, DOCUMENT } = it;
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			await it.started();
			let yielded = Date.now();
			planners.assign([], undefined, undefined, [DOCUMENT]);
			// Chopin places it here again before the last launch has gone: both are named.
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			expect(planners.running()).toEqual([DOCUMENT]);
			expect(planners.leaving!()).toEqual([DOCUMENT]);
			await Bun.sleep(700);
			expect(await it.launches()).toBe(1);

			await until(async () => await it.stopped() === 1, 10_000);
			expect(Date.now() - yielded).toBeGreaterThanOrEqual(1_400);
			await until(async () => planners.leaving!().length === 0, 10_000);
			// The new launch started only after the last had gone, on a slot of its own.
			await it.started(2);
			expect(await it.exited()).toBe(0);
			expect(planners.running()).toEqual([DOCUMENT]);
		} finally {
			await it.end();
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner withdrawn as it yields before its backend starts still leaves no disk of its own here",
	async () => {
		let it = await yielding("yield-cold-", { refusedAfterMs: 2_500 });
		let { planners, DOCUMENT, slot } = it;
		// Its disk from an earlier time it ran here.
		await mkdir(dirname(slot), { recursive: true });
		await writeFile(plannerDisk(slot), "");
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			// Its launch waits on its GitHub token, which comes refused after its time to close.
			await until(it.launched, 10_000);
			planners.assign([], undefined, undefined, [DOCUMENT]);
			await until(async () => planners.leaving!().length === 0, 15_000);
			expect(await it.launches()).toBe(0);
			expect(existsSync(plannerDisk(slot))).toBe(false);
		} finally {
			await it.end();
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a dispatched Planner whose document was renamed starts again at its new address, and the machine's terminal names it by its id alone",
	async () => {
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request =>
				new URL(request.url).pathname === "/api/connector/planner"
					? Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: {
							id: "D_1",
							repository: "octo-org/score",
							url: ((await request.json()) as { document: string }).document,
						},
					})
					: new Response(null, { status: 404 }),
		});
		let directory = await mkdtemp(join(scratch, "renamed-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(
			script,
			`import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, document: process.env.CHOPIN_DOCUMENT }) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setTimeout(() => process.exit(0), 1_000);
`,
		);
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		});
		let launched = async () => (await entries(log)).filter(entry => entry.pid);
		try {
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/old-name" }]);
			await until(async () => (await launched()).length === 1, 10_000);
			expect(said).toContain("Planner for D_1 started.");
			// Renamed while it runs: Chopin's next answer names the same document at its new address.
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/new-name" }]);
			expect(planners.running()).toEqual(["D_1"]);
			// It is not restarted for the rename; once it exits by itself, it starts again at the new one.
			await until(async () => planners.running().length === 0, 10_000);
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/new-name" }]);
			await until(async () => (await launched()).length === 2, 10_000);
			expect(said).toContain("Planner for D_1 exited (exit 0)");
			// Its address names its title, which the machine's terminal never does.
			expect(said).not.toContain("-name");
			expect((await launched()).map(entry => entry.document)).toEqual([
				"http://x/documents/o/r/old-name",
				"http://x/documents/o/r/new-name",
			]);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"one machine runs the Planners of documents in several repositories, each in its own clone of its repository",
	async () => {
		let repositories: Record<string, string> = {
			D_score: "octo-org/score",
			D_notes: "octo-org/notes",
			D_site: "octo-org/site",
		};
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			// Chopin gives no token to push to the repository with no checkout here.
			refusing: { "octo-org/site": "repository-forbidden" },
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path !== "/api/connector/planner") return new Response(null, { status: 404 });
				let { document } = await request.json() as { document: string };
				let id = document.split("/").at(-1)!;
				return Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id, repository: repositories[id], url: document },
				});
			},
		});
		let directory = await realpath(await mkdtemp(join(scratch, "repositories-")));
		let score = await realpath(await mkdtemp(join(scratch, "score-")));
		let notes = await realpath(await mkdtemp(join(scratch, "notes-")));
		repository(score);
		repository(notes);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		// Each launch records what it was given and stays up.
		await writeFile(
			script,
			`import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, env: process.env }) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
		);
		let abort = new AbortController();
		let said = "";
		let sink = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let origin = `http://127.0.0.1:${chopin.port}`;
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: origin,
			machine: MACHINE,
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": score, "octo-org/notes": notes }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
		});
		try {
			planners.assign(
				Object.keys(repositories).map(id => ({ id, url: `${origin}/documents/${id}` })),
			);
			await until(async () => (await entries(log)).filter(entry => entry.pid).length >= 2, 10_000);
			let launched = new Map(
				(await entries(log)).filter(entry => entry.pid).map(entry => [
					entry.env.CHOPIN_DOCUMENT.split("/").at(-1),
					entry,
				]),
			);
			// Each in its launch's own clone of its own repository, and that repository in its sandbox.
			for (let [id, name] of [["D_score", "score"], ["D_notes", "notes"]] as const) {
				let { env } = launched.get(id)!;
				expect(env.CHOPIN_WORKTREE).toBe(join(HOST_SANDBOX.work, name));
				expect(dirname(dirname(env.CHOPIN_CHECKOUT))).toBe(join(directory, "guests"));
				expect(git(env.CHOPIN_CHECKOUT, "remote", "get-url", "origin")).toBe(
					`https://github.com/octo-org/${name}.git`,
				);
			}
			expect(launched.get("D_score")!.env.CHOPIN_CHECKOUT).not.toBe(
				launched.get("D_notes")!.env.CHOPIN_CHECKOUT,
			);
			// A repository Chopin gives no GitHub token for never starts; it says why.
			expect(launched.has("D_site")).toBe(false);
			await until(async () => said.includes("D_site"), 5_000);
			expect(said).toContain(
				`Stopped the Planner for D_site: ${githubRefusal("repository-forbidden", "octo-org/site")}`,
			);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	40_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner stopped for good, as Chopin refused its GitHub token or its credential, is held: named apart, not started again by Chopin naming it unchanged, and started again when a person asks",
	async () => {
		for (let refused of ["github", "credential"] as const) {
			let asked = { github: 0, credential: 0 };
			let chopin = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					let path = new URL(request.url).pathname;
					if (path === "/api/connector/github-token") {
						asked.github++;
						return Response.json({ error: "repository-forbidden" }, { status: 403 });
					}
					if (path === "/api/connector/planner") {
						asked.credential++;
						if (refused === "credential") {
							return Response.json({ error: "document-forbidden" }, { status: 403 });
						}
						return Response.json({
							token: `chopin_p_${"P".repeat(43)}`,
							expiresAt: Date.now() + 15 * 60_000,
							document: { id: "D_1", repository: "octo-org/score" },
						});
					}
					return new Response(null, { status: 404 });
				},
			});
			let directory = await mkdtemp(join(scratch, `held-${refused}-`));
			repository(directory);
			let said = "";
			let sink = {
				write: (text: string) => {
					said += text;
					return true;
				},
			};
			let abort = new AbortController();
			let planners = dispatchedPlanners({
				sandbox: HOST_SANDBOX,
				url: `http://127.0.0.1:${chopin.port}`,
				machine: MACHINE,
				command: [process.execPath, "-e", ""],
				checkouts: localCheckouts({ "octo-org/score": directory }),
				directory,
				output: createOutput(sink, sink, {}),
				signal: abort.signal,
			});
			/** Its launches' folders left on the host, apart from its document's disk. */
			let launches = async () =>
				(await readdir(join(directory, "guests")).catch(() => [] as string[])).filter(name =>
					name !== "planners"
				);
			try {
				let poked = planners.changed();
				planners.assign([{ id: "D_1", url: "D_1" }]);
				await until(async () => planners.held().includes("D_1"), 10_000);
				// Nothing of its launch is left while it waits.
				await until(async () => (await launches()).length === 0, 10_000);
				expect(said).toContain("Stopped the Planner for D_1");
				// Still what it names, as Chopin still assigns it here; the poll is asked again at once.
				expect(planners.running()).toEqual(["D_1"]);
				expect(poked.aborted).toBe(true);
				expect(asked[refused]).toBe(1);
				// Chopin naming it again, unchanged, doesn't start it: it would be refused the same way.
				planners.assign([{ id: "D_1", url: "D_1" }]);
				planners.unchanged(["D_1"]);
				await Bun.sleep(1_000);
				expect(asked[refused]).toBe(1);
				// A person asking for it again does, and it's held again once refused again.
				planners.assign([{ id: "D_1", url: "D_1" }], undefined, ["D_1"]);
				await until(async () => asked[refused] === 2, 10_000);
				await until(async () => planners.held().includes("D_1"), 10_000);
				await until(async () => (await launches()).length === 0, 10_000);
				// And again: no retry leaves a launch's folder behind.
				planners.assign([{ id: "D_1", url: "D_1" }], undefined, ["D_1"]);
				await until(async () => asked[refused] === 3, 10_000);
				await until(async () => planners.held().includes("D_1"), 10_000);
				await until(async () => (await launches()).length === 0, 10_000);
			} finally {
				abort.abort();
				await planners.stop();
				await chopin.stop(true);
			}
		}
	},
	40_000,
);

/** A Planner backend that records what it was given for GitHub, then reads its token file again. */
/** A Planner backend that records what it was given for GitHub, then reads its token file again. */
const GITHUB_BACKEND = `
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
let log = process.argv[2];
// Where git, under this environment, would fetch or push the repository's https address.
let url = spawnSync("git", ["ls-remote", "--get-url", "https://github.com/octo-org/score.git"], { encoding: "utf8" }).stdout.trim();
let file = process.env.CHOPIN_GITHUB_TOKEN_FILE;
let seen = () => file ? { content: readFileSync(file, "utf8"), mode: (statSync(file).mode & 0o777).toString(8) } : null;
let hosts = process.env.GH_CONFIG_DIR ? readFileSync(process.env.GH_CONFIG_DIR + "/hosts.yml", "utf8") : "";
appendFileSync(log, JSON.stringify({
	token: process.env.CHOPIN_GITHUB_TOKEN ?? null,
	expiresAt: process.env.CHOPIN_GITHUB_TOKEN_EXPIRES_AT ?? null,
	file: file ?? null,
	url,
	ghToken: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null,
	gh: hosts.match(/^    oauth_token: "(.*)"$/m)?.[1] ?? null,
	author: [process.env.GIT_AUTHOR_NAME, process.env.GIT_AUTHOR_EMAIL],
	starter: process.env.CHOPIN_STARTER_LOGIN ?? null,
	mcp: process.env.CHOPIN_MCP_TOKEN_FILE ? readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE, "utf8").trim() : null,
	argv: process.argv,
	seen: seen(),
}) + "\\n");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => appendFileSync(log, JSON.stringify({ later: seen() }) + "\\n"), 200);
`;

/** A fake Chopin that issues Planner credentials and answers GitHub token requests with `github`. */
function githubChopin(github: (asked: number) => Response) {
	let asked = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/github-token") {
				expect(await request.json()).toEqual({
					repository: "octo-org/score",
					purpose: "planner",
					document: "D_1",
				});
				expect(request.headers.get("authorization")).toBe(`Bearer ${MACHINE}`);
				return github(asked++);
			}
			if (path === "/api/connector/mcp-token") {
				expect(await request.json()).toEqual({ planner: `chopin_p_${"P".repeat(43)}` });
				return Response.json({ token: "chopin_mcp_planner", expiresAt: Date.now() + 900_000 });
			}
			return Response.json({
				token: `chopin_p_${"P".repeat(43)}`,
				expiresAt: Date.now() + 15 * 60_000,
				document: { id: "D_1", repository: "octo-org/score" },
			});
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		asked: () => asked,
		stop: () => server.stop(true),
	};
}

test.skipIf(process.platform === "win32")(
	"a Planner command gets Chopin's GitHub token for its document, in a private file and gh's own configuration kept fresh, commits as Chopin's App, and the files go when it stops",
	async () => {
		let tokens = [`ghs_${"A".repeat(36)}`, `ghs_${"B".repeat(36)}`];
		let expiries: number[] = [];
		let chopin = githubChopin(asked => {
			// Short-lived, so the connector replaces it before it expires.
			expiries.push(Date.now() + 1_500);
			return Response.json({
				token: tokens[Math.min(asked, 1)],
				expiresAt: expiries.at(-1),
				identity: BOT,
				starter: STARTER,
			});
		});
		let directory = await mkdtemp(join(scratch, "github-"));
		// The repository its launches clone, as GitHub has it.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, GITHUB_BACKEND);
		// The machine's Git configuration sends GitHub over SSH, which a launch can't use.
		let global = join(directory, "gitconfig");
		await writeFile(global, '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n');
		let saved = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = global;
		let written = "";
		let capture = {
			write: (chunk: string | Uint8Array) => {
				written += String(chunk);
				return true;
			},
		};
		let abort = new AbortController();
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: chopin.url,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": directory }),
			directory,
			output: createOutput(capture, capture, {}),
			signal: abort.signal,
			renewGitHubBeforeMs: 1_000,
		});
		try {
			await until(async () => (await entries(log)).some(entry => entry.token), 10_000);
			let [first] = await entries(log);
			// In its launch's own folder.
			let file = first.file as string;
			expect(dirname(dirname(dirname(file)))).toBe(join(directory, "guests"));
			expect(file.endsWith(join("launch.tokens", "github"))).toBe(true);
			expect(first).toMatchObject({
				token: tokens[0],
				expiresAt: new Date(expiries[0]!).toISOString(),
				file,
				seen: { content: `${tokens[0]}\n`, mode: "600" },
				// Its own git and its agent's keep to https for this repository, rewrite or not.
				url: "https://github.com/octo-org/score.git",
				// gh finds the same token in the launch's own configuration, and nothing overrides it.
				ghToken: null,
				gh: tokens[0],
				author: [BOT.name, BOT.email],
				starter: STARTER.login,
				// Chopin's own tools take a Chopin token, minted from the Planner's credential.
				mcp: "chopin_mcp_planner",
			});
			// Never in its arguments.
			expect(JSON.stringify(first.argv)).not.toContain("ghs_");
			// Replaced before it expires, without restarting the command.
			await until(
				async () => (await entries(log)).some(entry => entry.later?.content === `${tokens[1]}\n`),
				10_000,
			);
			expect((await entries(log)).filter(entry => entry.token)).toHaveLength(1);
			expect((await entries(log)).at(-1).later.mode).toBe("600");
			abort.abort();
			await serving;
			expect(await stat(file).catch(() => "missing")).toBe("missing");
			for (let token of tokens) expect(written).not.toContain(token);
		} finally {
			if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = saved;
			abort.abort();
			await chopin.stop();
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner Chopin refuses a GitHub token never starts, says why naming the repository, and one Chopin can't answer is tried again",
	async () => {
		for (
			let answer of [
				"app-cannot-push",
				"repository-forbidden",
				"starter-cannot-push",
				"unavailable",
			]
		) {
			let chopin = githubChopin(() =>
				Response.json({ error: answer }, { status: answer === "unavailable" ? 503 : 403 })
			);
			let directory = await mkdtemp(join(scratch, "github-refused-"));
			// The repository its launches clone, as GitHub has it.
			repository(directory);
			let script = join(directory, "backend.ts");
			let log = join(directory, "launches.jsonl");
			await writeFile(script, GITHUB_BACKEND);
			let said = "";
			let capture = {
				write: (chunk: string | Uint8Array) => {
					said += String(chunk);
					return true;
				},
			};
			let abort = new AbortController();
			let serving = servePlanners({
				sandbox: HOST_SANDBOX,
				url: chopin.url,
				machine: MACHINE,
				documents: ["D_1"],
				command: [process.execPath, script, log],
				checkouts: localCheckouts({ "octo-org/score": directory }),
				directory,
				output: createOutput(capture, capture, {}),
				signal: abort.signal,
			});
			try {
				if (answer === "unavailable") {
					await until(async () => chopin.asked() >= 1, 10_000);
					expect(said).toContain("Couldn't get a GitHub token for octo-org/score from Chopin");
				} else {
					let stopped = `Stopped the Planner for D_1: ${githubRefusal(answer, "octo-org/score")}`;
					await until(async () => said.includes(stopped), 10_000);
					// It stays stopped: Chopin is asked no more.
					await Bun.sleep(1_500);
					expect(chopin.asked()).toBe(1);
				}
				// Never started without one, and never with the machine's own login.
				expect(existsSync(log)).toBe(false);
			} finally {
				abort.abort();
				await serving;
				await chopin.stop();
			}
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a running Planner's credential is renewed by the document's id, and the Planner runs on",
	async () => {
		let asked: unknown[] = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				if (new URL(request.url).pathname !== "/api/connector/planner") {
					return new Response(null, { status: 503 });
				}
				let body = (await request.json()) as { document: string };
				asked.push(body);
				// As Chopin answers a document it doesn't know by that name.
				if (body.document !== "D_1") return Response.json({ error: "not-found" }, { status: 404 });
				return Response.json({
					token: `chopin_p_${String(asked.length).padStart(43, "P")}`,
					// The launch's credential is due for renewal at once; the next one isn't.
					expiresAt: Date.now() + (asked.length === 1 ? 5 * 60_000 + 200 : 15 * 60_000),
					document: { id: "D_1", repository: "octo-org/score", url: document },
					guest: true,
				});
			},
		});
		let origin = `http://127.0.0.1:${chopin.port}`;
		let document = `${origin}/documents/octo-org/score/plan`;
		let state = await realpath(await mkdtemp(join(scratch, "renewal-state-")));
		let script = join(state, "backend.ts");
		let log = join(state, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let quiet = { write: () => true };
		let abort = new AbortController();
		let serving = servePlanners({
			url: origin,
			machine: MACHINE,
			documents: [{ id: "D_1", url: document }],
			command: [process.execPath, script, log],
			checkouts: localCheckouts({ "octo-org/score": await checkout() }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
		});
		try {
			await until(async () => asked.length >= 2, 15_000);
			// Long enough for a backend stopped by its renewal to have started again.
			await Bun.sleep(1_500);
			expect(asked).toEqual([{ document: "D_1" }, { document: "D_1" }]);
			expect((await entries(log)).filter(entry => entry.pid)).toHaveLength(1);
			expect((await entries(log)).filter(entry => entry.stopped)).toEqual([]);
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner woken from its base is behind only when the checkout's head isn't the base's commit",
	async () => {
		let folder = await mkdtemp(join(tmpdir(), "base-moved-"));
		try {
			let env = {
				...process.env,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "Mona",
				GIT_AUTHOR_EMAIL: "mona@example.test",
				GIT_COMMITTER_NAME: "Mona",
				GIT_COMMITTER_EMAIL: "mona@example.test",
			};
			let run = (...args: string[]) =>
				Bun.spawnSync(["git", ...args], { cwd: folder, env }).stdout.toString().trim();
			run("init", "-q");
			run("commit", "-q", "--allow-empty", "-m", "base");
			let base = run("rev-parse", "HEAD");
			let grant = (commit?: string) =>
				({ base: commit ? { commit } : {} }) as unknown as Parameters<typeof baseMoved>[0];
			expect(baseMoved(grant(base), folder)).toBeUndefined();
			expect(baseMoved(grant(), folder)).toBeUndefined();
			run("commit", "-q", "--allow-empty", "-m", "after the base");
			let head = run("rev-parse", "HEAD");
			expect(baseMoved(grant(base), folder)).toEqual({
				baseCommit: base,
				head,
				source: await realpath(join(folder, ".git")),
			});
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

test("a restored Planner's every launch clears the folder its image named, and only a moved one moves", () => {
	/** An image that names its folder only once a launch is to move, as `PlannerImage` does. */
	let image = () => {
		let named: string | undefined;
		return {
			fastForwardFolder: (move: boolean) =>
				named ??= move ? ".chopin-fast-forward.0123456789abcdef" : undefined,
		};
	};
	let moved = { source: "/home/mona/src/app/.git", head: "c".repeat(40) };
	let fresh = image();
	expect(restoredLaunch(fresh)).toBeUndefined();
	expect(restoredLaunch(fresh, moved)).toEqual({
		folder: ".chopin-fast-forward.0123456789abcdef",
		...moved,
	});
	// Its branch back where the base was: nothing to move to, but its folder is still cleared.
	expect(restoredLaunch(fresh)).toEqual({ folder: ".chopin-fast-forward.0123456789abcdef" });
});
