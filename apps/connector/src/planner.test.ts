import { afterAll, expect, mock, test } from "bun:test";
import { HOST_SANDBOX, hostSandbox } from "./testing/host-sandbox";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { answerTokens, BOT, STARTER } from "./testing/github-grant";
import { githubRefusal } from "./told-chopin";
import { userHome } from "./home";
import { existsSync } from "node:fs";
import { forgettablePlanners, machineFile } from "./machine";
import { createOutput } from "./output";
import {
	commandWords,
	dispatchedPlanners,
	servePlanners,
	startFailureReason,
	stopBackend,
} from "./planner";
import type { ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import {
	git,
	lockWorkspace,
	plannerDisk,
	plannerServer,
	plannerSlot,
	startFailures,
} from "./workspace";
import { sweepPlannerDisks } from "./planner-disks";
import { checkouts } from "./checkouts";
import { AgentStore } from "./machine-store";
import { CONNECTOR_PROTOCOL } from "./version";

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

const MACHINE = `chopin_m_${"M".repeat(43)}`;
/**
 * These connectors start every Planner cold, as a command from before spare mode is: a spare (see
 * planner-spare.test.ts) would be one more launch of the backend they count.
 */
const COLD = { CHOPIN_PLANNER_SPARE: "0" };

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

/** Makes `path` a git checkout of octo-org/score with one commit, as a registered checkout is. */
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

test(
	"connect --planner starts the backend with a fresh credential in its environment, restarts it and stops it on Ctrl-C",
	async () => {
		let issued: string[] = [];
		let asked: Array<{ authorization: string | null; body: unknown }> = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
				if (path === "/api/connector/connections") {
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					asked.push({
						authorization: request.headers.get("authorization"),
						body: await request.json(),
					});
					let token = `chopin_p_${String(issued.length).padStart(43, "P")}`;
					issued.push(token);
					return Response.json({
						token,
						expiresAt: Date.now() + 15 * 60_000,
						document: {
							id: "D_1",
							repository: "octo-org/score",
							url: `${origin}/octo-org/score/plan`,
						},
					});
				}
				// Chopin is out of reach for the build channel; the Planner keeps going regardless.
				return new Response(null, { status: 503 });
			},
		});
		let origin: string = `http://127.0.0.1:${chopin.port}`;
		let directory = await mkdtemp(join(scratch, "backend-"));
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, BACKEND);
		let root = await checkout();
		let document = `${origin}/octo-org/score/plan`;
		let state = await mkdtemp(join(scratch, "state-"));
		// The Planner's folder: stable per document, under the base dir. Beside it are its tokens and
		// the disk its microVM keeps its own clone on.
		let worktree = join(state, "planners", "octo-org", "score", "D_1");
		// Its repository, as its microVM has it (the stand-in's guests keep theirs in `work`).
		let clone = join(state, "work", "score");
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner",
			document,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--env",
			"SOME_FLAG=1",
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_CONNECTOR_STATE_DIR: state,
				...COLD,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = Promise.all([
			new Response(connector.stdout).text(),
			new Response(connector.stderr).text(),
		]);
		try {
			await until(async () => (await entries(log)).filter(entry => entry.argv).length >= 2, 15_000);
			let launches = (await entries(log)).filter(entry => entry.argv);
			let checkoutRoot = await realpath(root);
			expect(launches.map(launch => launch.env)).toEqual([
				{
					CHOPIN_URL: origin,
					CHOPIN_DOCUMENT: document,
					CHOPIN_PLANNER_TOKEN: issued[0],
					CHOPIN_PLANNER_TOKEN_FILE: join(`${worktree}.tokens`, "planner"),
					CHOPIN_CHECKOUT: checkoutRoot,
					CHOPIN_WORKTREE: clone,
					SOME_FLAG: "1",
				},
				{
					CHOPIN_URL: origin,
					CHOPIN_DOCUMENT: document,
					CHOPIN_PLANNER_TOKEN: issued[1],
					CHOPIN_PLANNER_TOKEN_FILE: join(`${worktree}.tokens`, "planner"),
					CHOPIN_CHECKOUT: checkoutRoot,
					CHOPIN_WORKTREE: clone,
					SOME_FLAG: "1",
				},
			]);
			// The connector makes the folders above it private, and the Planner's disk beside them; no
			// worktree of the checkout is made on the host.
			for (let folder of [join(state, "planners"), dirname(dirname(worktree)), dirname(worktree)]) {
				expect(((await stat(folder)).mode & 0o777).toString(8)).toBe("700");
			}
			expect(await stat(worktree).catch(() => "missing")).toBe("missing");
			expect(existsSync(`${worktree}.disk`)).toBe(true);
			expect(
				git(root, "worktree", "list", "--porcelain").split("\n")
					.filter(line => line.startsWith("worktree ")),
			).toHaveLength(1);
			expect(launches.map(launch => launch.argv.slice(1))).toEqual([[script, log], [script, log]]);
			expect(asked).toEqual([
				{ authorization: `Bearer ${MACHINE}`, body: { document } },
				{ authorization: `Bearer ${MACHINE}`, body: { document } },
			]);

			// The running backend can read its current credential, privately, whenever its link needs one.
			let tokenFile = join(`${worktree}.tokens`, "planner");
			expect(((await stat(tokenFile)).mode & 0o777).toString(8)).toBe("600");
			expect((await readFile(tokenFile, "utf8")).trim()).toBe(issued[1]);

			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			expect(await stat(tokenFile).catch(() => "missing")).toBe("missing");
			let running = launches[1].pid as number;
			expect((await entries(log)).filter(entry => entry.stopped)).toEqual([{ stopped: running }]);
			expect(() => process.kill(running, 0)).toThrow();
			let [stdout, stderr] = await output;
			for (let token of issued) {
				expect(stdout).not.toContain(token);
				expect(stderr).not.toContain(token);
			}
			expect(stdout).toContain("Planner for");
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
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

test(
	"on a terminal, a machine paired again after its token was revoked stops the old Planner backend and starts one with a credential from its new token",
	async () => {
		const REVOKED = `chopin_m_${"R".repeat(43)}`;
		let directory = await mkdtemp(join(scratch, "repair-"));
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, STAYING_BACKEND);
		let issued: Array<{ machine: string; token: string }> = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				let bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
				if (path === "/api/connector/connections") {
					if (bearer === MACHINE) return Response.json({ token: "connection-token" });
					// The machine is revoked once its Planner backend is already running.
					await until(async () => (await entries(log)).length >= 1, 15_000);
					return Response.json({ error: "machine-revoked" }, { status: 401 });
				}
				if (path === "/api/connector/planner") {
					let token = `chopin_p_${String(issued.length).padStart(43, "P")}`;
					issued.push({ machine: bearer, token });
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
		let home = await mkdtemp(join(scratch, "home-"));
		await writeFile(
			machineFile(home),
			JSON.stringify({ servers: { [origin]: { token: REVOKED, label: "box" } } }),
			{ mode: 0o600 },
		);
		let root = await checkout();
		let output = "";
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner",
			document,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: home,
				CHOPIN_CONNECTOR_STATE_DIR: "",
				...COLD,
			},
			terminal: {
				cols: 200,
				rows: 24,
				data(_terminal, data) {
					output += new TextDecoder().decode(data);
				},
			},
		});
		try {
			await until(async () => (await entries(log)).filter(entry => entry.pid).length >= 2, 20_000);
			let [first, stopped, second] = await entries(log);
			expect(output).toContain("needs pairing with Chopin again");
			expect(issued.map(credential => credential.machine)).toEqual([REVOKED, MACHINE]);
			// The old backend stopped before the new one started, which holds the new token's credential.
			expect(stopped).toEqual({ stopped: first.pid });
			expect(first.token).toBe(issued[0]!.token);
			expect(second.token).toBe(issued[1]!.token);
			expect(alive(first.pid)).toBe(false);

			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			expect((await entries(log)).at(-1)).toEqual({ stopped: second.pid });
		} finally {
			connector.kill("SIGKILL");
			connector.terminal?.close();
			await chopin.stop(true);
		}
	},
	40_000,
);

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
	"a backend works in a clone of its own, made before it starts with the checkout's objects copied, kept between its starts, and adds nothing to the person's repository",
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
				checkouts: checkouts({ directory: state, registered: { "octo-org/score": root } }),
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
			// Its objects are its own: it reads nothing of the person's once it is made.
			expect(existsSync(join(clone, ".git", "objects", "info", "alternates"))).toBe(false);
			expect(
				git(root, "worktree", "list", "--porcelain").split("\n")
					.filter(line => line.startsWith("worktree ")),
			).toHaveLength(1);
			// What it keeps on its disk is there at its next start, however the checkout moved since.
			await writeFile(join(clone, "notes.md"), "kept");
			git(root, "commit", "-q", "--allow-empty", "-m", "moved on");
			await started();
			expect(await readFile(join(clone, "notes.md"), "utf8")).toBe("kept");
		} finally {
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a backend's credential files and its disk are made while Chopin mints its GitHub token",
	async () => {
		let state = await mkdtemp(join(scratch, "overlap-state-"));
		let disk = join(state, "planners", "octo-org", "score", "D_1.disk");
		let sandbox = hostSandbox();
		let mcpAsked = Promise.withResolvers<void>();
		/** What the launch had made by the time Chopin answered for its GitHub token. */
		let made: { mcp: boolean; disk: boolean } | undefined;
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/mcp-token") mcpAsked.resolve();
				if (path === "/api/connector/github-token") {
					// GitHub is slow to mint it: the launch goes on meanwhile, or waits out the five seconds.
					let ready = async () => {
						await mcpAsked.promise;
						await until(async () => existsSync(disk), 5_000);
					};
					await Promise.race([ready(), Bun.sleep(5_000)]).catch(() => {});
					let mcp = await Promise.race([
						mcpAsked.promise.then(() => true),
						Bun.sleep(0).then(() => false),
					]);
					made ??= { mcp, disk: existsSync(disk) };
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
			checkouts: checkouts({ directory: state, registered: { "octo-org/score": root } }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox,
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(made).toEqual({ mcp: true, disk: true });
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
			checkouts: checkouts({ directory: state, registered: { "octo-org/score": root } }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
			agentStore: new AgentStore(
				{ url: "postgresql://m_1@db.example.com:5432/m_1", password: "the-machine-password" },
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
	"a Planner Chopin refuses its repository's login keeps its sessions on the machine, never in the machine's own database",
	async () => {
		let state = await mkdtemp(join(scratch, "repository-store-refused-"));
		let adapter = join(state, "adapter");
		await mkdir(adapter, { recursive: true });
		await writeFile(join(adapter, "postgres.js"), "export default {};\n");
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/repository-store") {
					return Response.json({ error: "repository-forbidden" }, { status: 403 });
				}
				return Response.json({
					token: `chopin_p_${"P".repeat(43)}`,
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
			`import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
let path = join(process.env.ATOMIC_CODING_AGENT_DIR, "settings.json");
let settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
appendFileSync(process.argv[2], JSON.stringify({ storage: settings.storage ?? null }) + "\\n");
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
			checkouts: checkouts({ directory: state, registered: { "octo-org/score": root } }),
			directory: state,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
			agentStore: new AgentStore(
				{ url: "postgresql://m_1@db.example.com:5432/m_1", password: "the-machine-password" },
				adapter,
				{ url: `http://127.0.0.1:${chopin.port}`, machine: MACHINE },
			),
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(await entries(log)).toEqual([{ storage: null }]);
		} finally {
			abort.abort();
			await serving;
			await chopin.stop(true);
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner a writer reset in Chopin since its disk was made starts on a new disk, which records that reset",
	async () => {
		let state = await mkdtemp(join(scratch, "reset-state-"));
		let folder = join(state, "planners", "octo-org", "score");
		await mkdir(join(folder, "D_1.agent"), { recursive: true });
		await writeFile(join(folder, "D_1.disk"), "made before the reset");
		await writeFile(join(folder, "D_1.agent", "session.json"), "{}");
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
			checkouts: checkouts({ directory: state, registered: { "octo-org/score": root } }),
			directory: state,
			output: createOutput({ write: (text: string) => (said += text, true) }, quiet, {}),
			signal: abort.signal,
			sandbox: hostSandbox(),
		});
		try {
			await until(async () => (await entries(log)).length >= 1, 20_000);
			expect(await readFile(join(folder, "D_1.disk"), "utf8")).toBe("");
			expect(existsSync(join(folder, "D_1.agent", "session.json"))).toBe(false);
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
		// Its checkout too, as a registered one is: a git checkout.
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
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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

/** A backend whose first launch can't find its interpreter, as `#!/usr/bin/env node` can't. */
const FAILING_BACKEND = `
import { appendFileSync, readFileSync } from "node:fs";
let log = process.argv[2];
let launches = 0;
try { launches = readFileSync(log, "utf8").split("\\n").filter(Boolean).length; } catch {}
appendFileSync(log, process.pid + "\\n");
if (launches === 0) {
	process.stderr.write("\\n/usr/bin/env: 'node': No such file or directory (ghp_${
	"A".repeat(20)
})\\nmore\\n");
	process.exit(127);
}
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

test.skipIf(process.platform === "win32")(
	"chopin status shows a Planner backend that exits early until one stays up",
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
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.log");
		await writeFile(script, FAILING_BACKEND);
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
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
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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
				stderr: "/usr/bin/env: 'node': No such file or directory ([redacted])",
				at: expect.any(String),
				retryAt: expect.any(String),
			});
			expect(formatStatus(report, Date.parse(failure!.retryAt!) - 22_000)).toContain(
				"              Planner for D_1: failing (exit 127: /usr/bin/env: 'node': No such file or "
					+ "directory ([redacted])), retrying in 22s",
			);
			// The next launch stays up, so the failure goes.
			await until(async () => !(await status()).connectors[0]?.failures, 10_000);
			expect(formatStatus(await status())).toContain("              Planner for D_1");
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
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(
			script,
			"process.stderr.write(`CHOPIN_PLANNER_TOKEN=${process.env.CHOPIN_PLANNER_TOKEN} "
				+ "OPAQUE_API_KEY=${process.env.OPAQUE_API_KEY}\\n`);\nprocess.exit(127);\n",
		);
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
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
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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
			expect(report.connectors[0]!.failures![0]!.stderr).toBe(
				"CHOPIN_PLANNER_TOKEN=[redacted] OPAQUE_API_KEY=[redacted]",
			);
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
			// The line it printed is this terminal's, through its masking; Chopin hears only its kind.
			expect(written).toContain(
				"Planner for D_1 exited (exit 127): CHOPIN_PLANNER_TOKEN=[redacted] OPAQUE_API_KEY=[redacted]",
			);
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

test.skipIf(process.platform === "win32")(
	"a Planner stderr line too long to mask is dropped whole, so a credential split across it leaks nowhere",
	async () => {
		let token = `chopin_p_${"Kq4Zt9Wm".repeat(6).slice(0, 43)}`;
		let marker = "[chopin: dropped a stderr line longer than 65536 characters]";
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
		let directory = await mkdtemp(join(scratch, "long-line-"));
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		// The first 8 characters of the credential end a 65,545-character piece without a newline;
		// the rest comes after a pause, then a normal line. Only the first start prints it: the
		// Planner starts again on a backoff that may be a few milliseconds, and a second start
		// printing the line before the test stops it would be a second, legitimate drop.
		await writeFile(
			script,
			[
				"import { existsSync, writeFileSync } from 'node:fs';",
				`let ran = ${JSON.stringify(join(directory, "ran"))};`,
				"if (existsSync(ran)) setInterval(() => {}, 1000);",
				"else {",
				"writeFileSync(ran, '');",
				"let token = process.env.CHOPIN_PLANNER_TOKEN;",
				"process.stderr.write(`${'x'.repeat(65536)} ${token.slice(0, 8)}`, () => setTimeout(() => {",
				"\tprocess.stderr.write(`${token.slice(8)}\\nnext CHOPIN_PLANNER_TOKEN=${token}\\n`,",
				"\t\t() => process.exit(127));",
				"}, 300));",
				"}",
				"",
			].join("\n"),
		);
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let status = () =>
			collectStatus({ directory, server: "https://chopin.example", source: "config", host });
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
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
			directory,
			output: createOutput(capture, capture, {}),
			signal: abort.signal,
			failures: startFailures(directory, directory),
		});
		try {
			await until(async () => !!(await status()).connectors[0]?.failures, 10_000);
			abort.abort();
			await serving;
			let report = await status();
			let failures = await readFile(
				join(
					directory,
					`${new Bun.CryptoHasher("sha256").update(directory).digest("hex")}.failures.json`,
				),
				"utf8",
			);
			let pieces = Array.from({ length: token.length - 7 }, (_, at) => token.slice(at, at + 8));
			let shown = { failures, status: formatStatus(report).join("\n"), written };
			for (let [where, text] of Object.entries(shown)) {
				expect({ where, leaked: pieces.filter(piece => text.includes(piece)) })
					.toEqual({ where, leaked: [] });
			}
			expect(written.split(marker).length - 1).toBe(1);
			expect(written).toContain(`${marker}\nnext CHOPIN_PLANNER_TOKEN=[redacted]\n`);
			expect(report.connectors[0]!.failures![0]!.stderr).toBe(marker);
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

test.skipIf(process.platform === "win32")(
	"a Planner backend that keeps exiting early reports to Chopin how it ended and the kind of failure, never the line it printed, and clears it once one stays up",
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
				});
			},
		});
		let directory = await mkdtemp(join(scratch, "reported-"));
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(script, REFUSING_BACKEND);
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			// Started by its address, as Chopin tells a connector; its reports name it by id.
			documents: ["https://chopin.example/octo-org/score/plan"],
			command: [process.execPath, script, join(directory, "launches.log"), userHome()],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
			directory,
			output: createOutput(quiet, quiet, {}),
			signal: abort.signal,
			healthyMs: 1000,
		});
		try {
			await until(async () => reports.length >= 3, 15_000);
			let [first, second, cleared] = reports;
			// Chopin hears only how it ended and the kind of failure its last line tells: the line,
			// which can echo a credential, stays in this terminal and the log.
			let failure = (attempts: number) => ({
				attempts,
				how: "exit 1",
				reason: "other",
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
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(script, "process.exit(1);\n");
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let abort = new AbortController();
		let quiet = { write: () => true };
		let serving = servePlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: ["D_1"],
			command: [process.execPath, script],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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
					: Response.json({ token: `chopin_p_${"P".repeat(43)}`, expiresAt: Date.now() + 60_000 }),
		});
		let directory = await mkdtemp(join(scratch, "refused-"));
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		await writeFile(script, "process.stderr.write('node: not found\\n');\nprocess.exit(127);\n");
		let release = await lockWorkspace(directory, directory, { planners: ["D_1"] });
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let quiet = { write: () => true };
		try {
			// The backend exits 127, then Chopin refuses the next credential, which ends the Planner.
			await servePlanners({
				sandbox: HOST_SANDBOX,
				url: `http://127.0.0.1:${chopin.port}`,
				machine: MACHINE,
				documents: ["D_1"],
				command: [process.execPath, script],
				checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
				directory,
				output: createOutput(quiet, quiet, {}),
				signal: new AbortController().signal,
				failures: startFailures(directory, directory),
			});
			let report = await collectStatus({
				directory,
				server: "https://chopin.example",
				source: "config",
				host,
			});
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
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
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
							// Its owner chooses another machine for the document, and Chopin says why.
							await release.promise;
							value = {
								kind: "planners",
								planners: [],
								stopped: {
									D_1:
										"octocat chose studio for this document, so build-box stopped running its Planner.",
								},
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
		let root = await checkout();
		let state = await mkdtemp(join(scratch, "state-"));
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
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
			root,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_CONNECTOR_STATE_DIR: state,
				...COLD,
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
			// A dispatched Planner gets its checkout and its repository as well, its disk beside its
			// private folders.
			expect(launched.checkout).toBe(await realpath(root));
			expect(launched.worktree).toBe(join(state, "work", "score"));
			let folder = join(state, "planners", "octo-org", "score");
			expect(((await stat(folder)).mode & 0o777).toString(8)).toBe("700");
			expect(existsSync(join(folder, "D_1.disk"))).toBe(true);
			await until(async () => polls.length >= 2, 5_000);
			expect(polls.slice(0, 2)).toEqual([[], ["D_1"]]);
			// chopin status lists it beside any --planner one, and says the machine can run Planners.
			await until(async () => !!(await status()).connectors[0]?.chosenPlanners, 5_000);
			let report = await status();
			expect(report.connectors[0]).toMatchObject({
				running: true,
				canRunPlanners: true,
				chosenPlanners: [document],
			});
			expect(report.connectors[0]!.planners).toBeUndefined();
			let text = formatStatus(report);
			expect(text).toContain(
				"              Can run Planners for documents that choose this machine",
			);
			expect(text).toContain(`              Planner for ${document} (chosen in Chopin)`);

			release.resolve();
			await until(async () => (await entries(log)).some(entry => entry.stopped), 10_000);
			expect((await entries(log)).filter(entry => entry.stopped)).toEqual([{
				stopped: launched.pid,
			}]);
			await until(async () => polls.length >= 3, 5_000);
			expect(polls[2]).toEqual([]);
			await until(async () => !(await status()).connectors[0]?.chosenPlanners, 5_000);
			expect(formatStatus(await status()).join("\n")).not.toContain("(chosen in Chopin)");
			// Not started again once Chopin stopped asking.
			await Bun.sleep(1_500);
			expect((await entries(log)).filter(entry => entry.pid)).toHaveLength(1);

			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			let [stdout, stderr] = await output;
			expect(`${stdout}${stderr}`).not.toContain("chopin_p_");
			// Its own output says why the Planner stopped, once.
			expect(stdout.split(`Stopped the Planner for ${document}`)).toHaveLength(2);
			expect(stdout).toContain(
				`Stopped the Planner for ${document}: octocat chose studio for this document, so build-box stopped running its Planner.`,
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
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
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
							// Its owner chooses Automatic: Chopin closes the backend's link, which exits 0, and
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
		let root = await checkout();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: { ...process.env, CHOPIN_URL: origin, CHOPIN_CONNECTOR_STATE_DIR: state, ...COLD },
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
			expect(stdout.split(`Stopped the Planner for ${document}`)).toHaveLength(2);
			expect(stdout).toContain(
				`Stopped the Planner for ${document}: Chopin no longer asks this machine to run it.`,
			);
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
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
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
		let root = await checkout();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--",
			process.execPath,
		], {
			env: { ...process.env, CHOPIN_URL: origin, CHOPIN_CONNECTOR_STATE_DIR: state, ...COLD },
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
			expect(stdout).toContain(`Starting the Planner for ${document} again now, as someone asked.`);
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
		// Its checkout too, as a registered one is: a git checkout.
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
			documents: [],
			command: [process.execPath, script, log],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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
			expect(said).toContain("Planner for http://x/plan exited (exit 0); starting it again in");
			await until(async () => await exits() === 2, 10_000);
			await until(async () => planners.running().length === 0, 5_000);

			// Chopin answered a poll that no longer named it without a change: it was withdrawn.
			planners.unchanged([]);
			await Bun.sleep(1_500);
			expect(await launches()).toBe(2);
			expect(said).toContain(
				"Stopped the Planner for http://x/plan: Chopin no longer asks this machine to run it.",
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
		// Its checkout too, as a registered one is: a git checkout.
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
			documents: [],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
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

			// Asked for again because a person asked: it starts at once, without the 2 s backoff.
			asked = Date.now();
			planners.assign(D_1, undefined, ["D_1"]);
			await until(async () => await launches() === 3, 5_000);
			expect(Date.now() - asked).toBeLessThan(900);
			await exited(3);

			// Already waiting out its 4 s backoff when a person asks: the wait is cut short.
			planners.assign(D_1);
			await Bun.sleep(300);
			expect(await launches()).toBe(3);
			asked = Date.now();
			planners.assign(D_1, undefined, ["D_1"]);
			await until(async () => await launches() === 4, 5_000);
			expect(Date.now() - asked).toBeLessThan(900);
			expect(said).toContain("Starting the Planner for http://x/plan again now, as someone asked.");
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
	"a Planner Chopin stopped because its document was deleted says who deleted it, and its disk goes once it has exited, never before",
	async () => {
		const DOCUMENT = "00000000-0000-4000-8000-0000000000d1";
		let kept: string[][] = [];
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: DOCUMENT, repository: "octo-org/score", url: "http://x/plan" },
					});
				}
				// The document is gone: Chopin says to forget its disk.
				if (path === "/api/connector/planner/kept") {
					let { documents } = await request.json() as { documents: Array<{ id: string }> };
					kept.push(documents.map(item => item.id));
					return Response.json({ forget: documents.map(item => item.id), reset: [] });
				}
				return new Response(null, { status: 404 });
			},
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
		let output = createOutput(sink, sink, {});
		let sweeps: Array<Promise<string[]>> = [];
		let sweep = () =>
			sweepPlannerDisks({
				directory,
				server: url,
				output,
				ask: documents => forgettablePlanners(url, MACHINE, documents),
			});
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url,
			machine: MACHINE,
			documents: [],
			command: [process.execPath, script, log],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
			directory,
			output,
			signal: abort.signal,
			withdrawn: () => void sweeps.push(sweep()),
		});
		let slot = await plannerSlot(directory, "octo-org/score", DOCUMENT);
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			await until(async () => (await entries(log)).some(entry => entry.pid), 10_000);
			// The disk its microVM would run on, which its launch holds.
			await writeFile(plannerDisk(slot), "");
			await writeFile(plannerServer(slot), `${url}\n`);
			expect(await sweep()).toEqual([]);
			expect(existsSync(plannerDisk(slot))).toBe(true);

			planners.assign([], {
				[DOCUMENT]: "ana deleted this document, so Build box stopped running its Planner.",
			});
			// Only a yielded Planner is named as leaving, which a Chopin that never yields one refuses.
			expect(planners.leaving!()).toEqual([]);
			expect(said).toContain(
				"Stopped the Planner for http://x/plan: ana deleted this document, so Build box stopped "
					+ "running its Planner.",
			);
			await until(async () => sweeps.length === 1, 10_000);
			// Asked only once its backend had exited and let go of the disk.
			expect((await entries(log)).some(entry => entry.stopped)).toBe(true);
			expect(await sweeps[0]).toEqual([DOCUMENT]);
			expect(existsSync(plannerDisk(slot))).toBe(false);
			expect(kept.at(-1)).toEqual([DOCUMENT]);
			expect(said).toContain("Chopin no longer has its document");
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
		documents: [],
		command: [process.execPath, script, log, close],
		checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
		directory,
		output: createOutput(sink, sink, {}),
		signal: abort.signal,
		yieldCloseMs: 1_500,
	});
	let slot = await plannerSlot(directory, "octo-org/score", DOCUMENT);
	return {
		DOCUMENT,
		planners,
		slot,
		close,
		said: () => said,
		launches: async () => (await entries(log)).filter(entry => entry.pid).length,
		stopped: async () => (await entries(log)).filter(entry => entry.stopped).length,
		exited: async () => (await entries(log)).filter(entry => entry.exited).length,
		/** Its launch has started, and has its disk, as its microVM's would be. */
		started: async (count = 1) => {
			await until(
				async () => (await entries(log)).filter(entry => entry.pid).length === count,
				10_000,
			);
			await writeFile(plannerDisk(slot), "");
			await writeFile(plannerServer(slot), `http://127.0.0.1:${chopin.port}\n`);
		},
		async end() {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		},
	};
}

test.skipIf(process.platform === "win32")(
	"a Planner Chopin withdraws as it yields exits by itself, isn't started again, and its slot goes, an owner's too, while the poll names it as leaving",
	async () => {
		let it = await yielding("yield-");
		let { planners, DOCUMENT, slot } = it;
		try {
			planners.assign([{ id: DOCUMENT, url: "http://x/plan" }]);
			await it.started();
			expect(existsSync(`${slot}.tokens`)).toBe(true);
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
			expect(existsSync(plannerServer(slot))).toBe(false);
			expect(existsSync(`${slot}.tokens`)).toBe(false);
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
		let { planners, DOCUMENT, slot } = it;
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
			await until(async () => existsSync(`${slot}.tokens`), 10_000);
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
	"a dispatched Planner whose document was renamed goes by its new address, in status, output and its next start",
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
		// Its checkout too, as a registered one is: a git checkout.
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
		let recorded: string[][] = [];
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: [],
			command: [process.execPath, script, log],
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
			chosen: {
				record: async documents => {
					recorded.push(documents);
				},
			},
		});
		let launched = async () => (await entries(log)).filter(entry => entry.pid);
		try {
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/old-name" }]);
			await until(async () => (await launched()).length === 1, 10_000);
			expect(said).toContain("Planner for http://x/documents/o/r/old-name started.");
			// Renamed while it runs: Chopin's next answer names the same document at its new address.
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/new-name" }]);
			expect(recorded.at(-1)).toEqual(["http://x/documents/o/r/new-name"]);
			expect(planners.running()).toEqual(["D_1"]);
			// It is not restarted for the rename; once it exits by itself, it starts again at the new one.
			await until(async () => planners.running().length === 0, 10_000);
			planners.assign([{ id: "D_1", url: "http://x/documents/o/r/new-name" }]);
			await until(async () => (await launched()).length === 2, 10_000);
			expect(said).toContain("Planner for http://x/documents/o/r/new-name exited (exit 0)");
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
	"one machine runs the Planners of documents in several repositories, each in its repository's checkout",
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
		await writeFile(script, BACKEND);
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
			documents: [],
			command: [process.execPath, script, log],
			checkouts: checkouts({
				directory,
				registered: { "octo-org/score": score, "Octo-Org/Notes": notes },
			}),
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
			// Each with its own repository's checkout, in a clone of that repository.
			expect(launched.get("D_score")).toMatchObject({
				env: {
					CHOPIN_CHECKOUT: score,
					CHOPIN_WORKTREE: join(HOST_SANDBOX.work, "score"),
				},
			});
			expect(launched.get("D_notes")).toMatchObject({
				env: {
					CHOPIN_CHECKOUT: notes,
					CHOPIN_WORKTREE: join(HOST_SANDBOX.work, "notes"),
				},
			});
			// A repository Chopin gives no GitHub token for never starts; it says why.
			expect(launched.has("D_site")).toBe(false);
			await until(async () => said.includes("D_site"), 5_000);
			expect(said).toContain(
				`Stopped the Planner for ${origin}/documents/D_site: `
					+ githubRefusal("repository-forbidden", "octo-org/site"),
			);
		} finally {
			abort.abort();
			await planners.stop();
			await chopin.stop(true);
		}
	},
	40_000,
);

/**
 * A Planner backend that prints its credential and an --env value on stdout, the credential once
 * split across a line too long to mask, then exits as a failing backend does.
 */
const STDOUT_LEAKING_BACKEND = `
import { appendFileSync } from "node:fs";
let token = process.env.CHOPIN_PLANNER_TOKEN;
appendFileSync(process.argv[2], JSON.stringify({ document: process.env.CHOPIN_DOCUMENT, token }) + "\\n");
process.stdout.write(\`\${"x".repeat(65536)} \${token.slice(0, 8)}\`, () => setTimeout(() => {
	process.stdout.write(
		\`\${token.slice(8)}\\nCHOPIN_PLANNER_TOKEN=\${token} OPAQUE_API_KEY=\${process.env.OPAQUE_API_KEY}\\n\`,
		() => process.exit(127),
	);
}, 300));
`;

test.skipIf(process.platform === "win32")(
	"a Planner backend's stdout reaches chopin's output masked, for --planner and dispatched backends alike",
	async () => {
		let { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
		let { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		let { CallToolRequestSchema, ListToolsRequestSchema } = await import(
			"@modelcontextprotocol/sdk/types.js"
		);
		let secret = "review-opaque-api-secret";
		let issued: string[] = [];
		let own = "";
		let assigned = "";
		let polls = 0;
		let chopin = serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request): Promise<Response> {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/pairings") {
					return Response.json({ id: "pairing", secret: "secret", url: "http://x", code: "AB" });
				}
				if (path === "/api/connector/pairings/pairing/claim") {
					return Response.json({ token: MACHINE });
				}
				if (path === "/api/connector/connections") {
					return Response.json({ token: "connection-token" });
				}
				if (path === "/api/connector/planner") {
					let { document } = await request.json() as { document: string };
					let token = `chopin_p_${
						Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
					}`;
					issued.push(token);
					return Response.json({
						token,
						expiresAt: Date.now() + 15 * 60_000,
						document: document === own
							? { id: "D_1", url: own, repository: "octo-org/score" }
							: { id: "D_2", url: assigned, repository: "octo-org/score" },
					});
				}
				if (path !== "/connector/mcp") return new Response(null, { status: 404 });
				let mcp = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcp.setRequestHandler(CallToolRequestSchema, async call => {
					let args = (call.params.arguments ?? {}) as { planners?: string[] };
					let value: unknown = {};
					// Chopin asks this machine to run the second document's Planner, then waits.
					if (call.params.name === "wait_for_work" && args.planners && polls++ === 0) {
						value = { kind: "planners", planners: [{ id: "D_2", url: assigned }] };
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
		own = `${origin}/octo-org/score/plan`;
		assigned = `${origin}/octo-org/score/other`;
		let directory = await mkdtemp(join(scratch, "stdout-"));
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, STDOUT_LEAKING_BACKEND);
		let root = await checkout();
		let state = await mkdtemp(join(scratch, "state-"));
		let connector = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"connect",
			root,
			"--planner",
			own,
			"--planner-command",
			`${process.execPath} ${script} ${log}`,
			"--env",
			`OPAQUE_API_KEY=${secret}`,
			"--",
			process.execPath,
		], {
			env: { ...process.env, CHOPIN_URL: origin, CHOPIN_CONNECTOR_STATE_DIR: state, ...COLD },
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = Promise.all([
			new Response(connector.stdout).text(),
			new Response(connector.stderr).text(),
		]);
		let host: ServiceHost = {
			platform: "linux",
			home: directory,
			user: "ada",
			uid: 501,
			env: {},
			run: async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		let status = () =>
			collectStatus({ directory: state, server: "https://chopin.example", source: "config", host });
		try {
			// Both backends, the --planner one and the dispatched one, ran and failed.
			await until(async () => {
				let documents = new Set((await entries(log)).map(entry => entry.document));
				return documents.has(own) && documents.has(assigned)
					&& (await status()).connectors[0]?.failures?.length === 2;
			}, 20_000);
			let report = await status();
			// Read while it runs: a connector that stops clears its failures.
			let failures = await Promise.all(
				(await readdir(state)).filter(name => name.endsWith(".failures.json"))
					.map(name => readFile(join(state, name), "utf8")),
			);
			expect(failures).toHaveLength(1);
			connector.kill("SIGINT");
			expect(await Promise.race([connector.exited, Bun.sleep(10_000).then(() => "timed out")]))
				.toBe(0);
			let [stdout, stderr] = await output;
			let shown = {
				stdout,
				stderr,
				failures: failures.join("\n"),
				status: formatStatus(report).join("\n"),
				json: JSON.stringify(report),
			};
			let pieces = issued.flatMap(token =>
				Array.from({ length: token.length - 7 }, (_, at) => token.slice(at, at + 8))
					.filter(piece => !"chopin_p_".includes(piece))
			);
			for (let [where, text] of Object.entries(shown)) {
				// status --json reports the saved connect settings, --env values among them.
				let secrets = where === "json" ? pieces : [...pieces, secret];
				expect({ where, leaked: secrets.filter(piece => text.includes(piece)) })
					.toEqual({ where, leaked: [] });
			}
			// What the backends printed still reaches chopin's output, masked.
			expect(stdout).toContain("CHOPIN_PLANNER_TOKEN=[redacted] OPAQUE_API_KEY=[redacted]");
			expect(stdout).toContain("[chopin: dropped a stdout line longer than 65536 characters]");
		} finally {
			connector.kill("SIGKILL");
			await chopin.stop(true);
		}
	},
	40_000,
);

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
		// Its checkout too, as a registered one is: a git checkout.
		repository(directory);
		let script = join(directory, "backend.ts");
		let log = join(directory, "launches.jsonl");
		await writeFile(script, GITHUB_BACKEND);
		// The person's own Git configuration sends GitHub over SSH, which a service can't use.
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
			checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
			directory,
			output: createOutput(capture, capture, {}),
			signal: abort.signal,
			renewGitHubBeforeMs: 1_000,
		});
		try {
			await until(async () => (await entries(log)).some(entry => entry.token), 10_000);
			let [first] = await entries(log);
			let file = join(directory, "planners", "octo-org", "score", "D_1.tokens", "github");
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
			// Its checkout too, as a registered one is: a git checkout.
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
				checkouts: checkouts({ directory, registered: { "octo-org/score": directory } }),
				directory,
				output: createOutput(capture, capture, {}),
				signal: abort.signal,
			});
			try {
				if (answer === "unavailable") {
					await until(async () => chopin.asked() >= 1, 10_000);
					expect(said).toContain("Couldn't get a GitHub token for octo-org/score from Chopin");
				} else {
					await serving;
					expect(said).toContain(
						`Stopped the Planner for D_1: ${githubRefusal(answer, "octo-org/score")}`,
					);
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

test("a machine that drains starts no Planner Chopin newly asks for, and counts one Chopin stopped asking for until it is over", async () => {
	let asked = 0;
	let chopin = serve({
		hostname: "127.0.0.1",
		port: 0,
		// Chopin takes its time to give a credential, as one under load does.
		fetch: async () => {
			asked++;
			await Bun.sleep(30_000);
			return Response.json({ error: "not-found" }, { status: 404 });
		},
	});
	let directory = await mkdtemp(join(scratch, "draining-"));
	let abort = new AbortController();
	let sink = { write: () => true };
	let draining = true;
	try {
		let planners = dispatchedPlanners({
			sandbox: HOST_SANDBOX,
			url: `http://127.0.0.1:${chopin.port}`,
			machine: MACHINE,
			documents: [],
			command: ["planner"],
			checkouts: checkouts({ directory, registered: {} }),
			directory,
			output: createOutput(sink, sink, {}),
			signal: abort.signal,
			draining: () => draining,
		});
		planners.assign([{ id: "D_1", url: "http://x/plan" }]);
		await Bun.sleep(100);
		// Nothing started: no credential was asked for, and nothing runs or is still stopping.
		expect(asked).toBe(0);
		expect(planners.running()).toEqual([]);
		expect(planners.serving()).toBe(0);
		expect(planners.paused()).toBe(true);
		draining = false;
		expect(planners.paused()).toBe(false);
		// One it runs, then is no longer asked for: it isn't running, but a drain still waits for it
		// to be over.
		planners.assign([{ id: "D_2", url: "http://x/other" }]);
		await until(async () => asked === 1, 5_000);
		expect(planners.serving()).toBe(1);
		planners.assign([]);
		expect(planners.running()).toEqual([]);
		expect(planners.serving()).toBe(1);
		await until(async () => planners.serving() === 0, 5_000);
	} finally {
		abort.abort();
		await chopin.stop(true);
	}
});
