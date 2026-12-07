import { afterAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Resolved } from "./checkouts";
import type { GitHubToken } from "./github-token";
import { createOutput } from "./output";
import { dispatchedPlanners } from "./planner";
import { runWork } from "./run";
import type { Launch } from "./sandbox";
import { hostSandbox } from "./testing/host-sandbox";
import { answerTokens, testGitHubToken } from "./testing/github-grant";
import { git, startFailures } from "./workspace";
import type { remote } from "./mcp";
import {
	AgentStore,
	MACHINE_STORE_UNAVAILABLE_LINE,
	type MachineStores,
	machineStores,
} from "./machine-store";
import { runsGuestLaunches } from "./guests";

let scratch = await realpath(await mkdtemp(join(tmpdir(), "chopin-guests-")));
afterAll(() => rm(scratch, { recursive: true, force: true }));

/**
 * A repository as GitHub has it, and the machine owner's checkout of it: a clone with a branch of
 * the owner's own that was never pushed and a file they haven't committed, which no guest launch
 * may read.
 */
async function repositories() {
	let upstream = await mkdtemp(join(scratch, "upstream-"));
	git(upstream, "init", "-q", "--initial-branch=main");
	git(upstream, "config", "user.name", "Fixture");
	git(upstream, "config", "user.email", "fixture@example.test");
	await writeFile(join(upstream, "README.md"), "shared\n");
	git(upstream, "add", ".");
	git(upstream, "commit", "-q", "-m", "fixture");
	let owner = join(scratch, `owner-${crypto.randomUUID()}`);
	spawnSync("git", ["clone", "-q", upstream, owner]);
	git(owner, "remote", "set-url", "origin", "https://github.com/org/repo.git");
	git(owner, "config", "user.name", "Owner");
	git(owner, "config", "user.email", "owner@example.test");
	git(owner, "checkout", "-q", "-b", "owner-unpushed");
	await writeFile(join(owner, "notes.txt"), "the owner's own work\n");
	git(owner, "add", ".");
	git(owner, "commit", "-q", "-m", "the owner's own");
	git(owner, "checkout", "-q", "main");
	await writeFile(join(owner, "uncommitted.txt"), "not committed\n");
	return { upstream, owner, commit: git(upstream, "rev-parse", "HEAD") };
}

/**
 * The machine's checkouts, where a launch's own clone comes from `upstream` as it would from GitHub,
 * with the launch's own token: which token file each clone was made with.
 */
function machineCheckouts(upstream: string) {
	let cloned: Array<{ path: string; token: string }> = [];
	return {
		cloned,
		checkouts: {
			async guest(
				_repository: string,
				token: () => Promise<GitHubToken>,
				path: string,
				files = false,
			): Promise<Resolved> {
				cloned.push({ path, token: (await token()).file });
				spawnSync("git", ["clone", "-q", ...files ? [] : ["--no-checkout"], upstream, path]);
				git(path, "remote", "set-url", "origin", "https://github.com/org/repo.git");
				return { root: await realpath(path), env: {} };
			},
		},
	};
}

const LAUNCH = {
	launch: "chopin_launch_guest",
	expiresAt: Date.now() + 3_600_000,
	providers: [{
		provider: "github-copilot" as const,
		baseUrl: "http://127.0.0.1:9/api/v1/ai/github-copilot",
		placeholder: "chopin_ai_guest",
		keyVariable: "COPILOT_GITHUB_TOKEN",
	}],
	withheld: [],
};

/** Runs one build on a machine where `repos.owner`, someone's checkout, is on the host too. */
async function build(
	state: string,
	repos: Awaited<ReturnType<typeof repositories>>,
	options: { ai?: boolean; agentStore?: AgentStore; machineStore?: MachineStores } = {},
) {
	let launches: Launch[] = [];
	/** What each launch's own folders held as its sandbox started. */
	let present: boolean[] = [];
	let sandbox = hostSandbox({}, {
		heard(event, launch) {
			if (event !== "boot") return;
			launches.push(launch);
			present.push(
				[...launch.own ?? [], launch.repository?.source ?? ""].every(path => existsSync(path)),
			);
		},
	});
	let machine = machineCheckouts(repos.upstream);
	let calls: Array<[string, Record<string, unknown>]> = [];
	let api = {
		call: async (name: string, args: Record<string, unknown> = {}) => {
			calls.push([name, args]);
			return {};
		},
	} as unknown as Awaited<ReturnType<typeof remote>>;
	let id = crypto.randomUUID();
	let printed = "";
	let terminal = {
		write: (text: string) => {
			printed += text;
			return true;
		},
	};
	await runWork(api, "implementation", {
		documentId: crypto.randomUUID(),
		build: {
			id,
			repositoryId: "R_repo",
			checkout: { repository: "org/repo", commit: repos.commit },
		},
		title: "The requester's private plan",
		runToken: "token",
		modelChoice: {},
	}, {
		sandbox,
		checkouts: machine.checkouts,
		directory: state,
		command: [
			process.execPath,
			fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
		],
		url: "http://127.0.0.1:1",
		signal: new AbortController().signal,
		heartbeatMs: 20,
		output: createOutput(terminal, terminal, { CHOPIN_DEBUG: "1" }),
		github: request => testGitHubToken(request.folder),
		env: { OPERATOR_SETTING: "the-operator-s-value" },
		...options.agentStore ? { agentStore: options.agentStore } : {},
		...options.machineStore ? { machineStore: options.machineStore } : {},
		...options.ai === false ? {} : {
			ai: { launch: async () => structuredClone(LAUNCH), end: async () => {} },
		},
	});
	return { id, launches, present, calls, printed, ...machine };
}

/** Every host place a run's first sandbox was given. */
function given(ran: Awaited<ReturnType<typeof build>>) {
	let launch = ran.launches[0]!;
	return [launch.repository!.source, ...launch.own ?? [], launch.agentHome!];
}

/** Whether `path` is `folder` or inside it. */
function inside(path: string, folder: string) {
	return path === folder || path.startsWith(folder + sep);
}

test.skipIf(process.platform === "win32")(
	"a build clones its repository with its own token into a folder of its own, reads nothing of a checkout on the machine, and leaves nothing behind",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos);
		let [launch] = ran.launches;
		expect(launch).toBeDefined();
		expect(ran.calls.at(-1)?.[1]).toMatchObject({ state: "stopped" });
		// Never a checkout on the machine: one of its own, made with its token.
		let [clone] = ran.cloned;
		let guests = join(state, "guests");
		let folder = clone!.path.slice(0, clone!.path.lastIndexOf(sep));
		expect(inside(folder, guests) && folder !== guests).toBe(true);
		expect(inside(clone!.token, folder)).toBe(true);
		// Every place its sandbox is given is in that folder, and was there as it started.
		let places = [
			launch!.repository!.source,
			...launch!.own ?? [],
			launch!.agentHome!,
		];
		for (let place of places) {
			expect({ place, inside: inside(place, folder) }).toEqual({ place, inside: true });
		}
		expect(places.some(place => inside(place, repos.owner))).toBe(false);
		expect(launch!.reads ?? []).toEqual([]);
		expect(ran.present).toEqual([true]);
		// The operator's --env, the same for every launch, and nothing of the machine's environment.
		expect(launch!.env.OPERATOR_SETTING).toBe("the-operator-s-value");
		expect(launch!.env.USER).toBeUndefined();
		expect(launch!.env.LOGNAME).toBeUndefined();
		// What it left goes as it ends: its clone, tokens, agent state and journal; no run is kept.
		expect(await readdir(guests)).toEqual([]);
		expect(await readdir(join(state, "runs")).catch(() => [])).toEqual([]);
		// The checkout on the machine is as it was.
		expect(git(repos.owner, "status", "--porcelain")).toBe("?? uncommitted.txt");
		// The machine's terminal and log name the run by its id, never its document's title, and
		// nothing its agent said reaches them, even when debugging.
		expect(ran.printed).toContain(ran.id);
		expect(ran.printed).not.toContain("The requester's private plan");
		expect(ran.printed).not.toContain("agent │");
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"two builds side by side each get a folder of their own, which neither's sandbox is given of the other",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let [first, second] = await Promise.all([
			build(state, repos),
			build(state, repos),
		]);
		let folderOf = (ran: typeof first) =>
			ran.cloned[0]!.path.slice(0, ran.cloned[0]!.path.lastIndexOf(sep));
		let [a, b] = [folderOf(first), folderOf(second)];
		expect(a).not.toBe(b);
		expect(given(first).some(place => inside(place, b))).toBe(false);
		expect(given(second).some(place => inside(place, a))).toBe(false);
		expect(await readdir(join(state, "guests"))).toEqual([]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a build Chopin gives no AI launch starts no agent on the machine's own setup, and leaves nothing behind",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, { ai: false });
		expect(ran.launches).toEqual([]);
		expect(ran.calls.at(-1)).toEqual([
			"report_implementation_build",
			expect.objectContaining({
				state: "failed",
				error: "Chopin couldn't give this run its AI models, so it didn't start.",
			}),
		]);
		expect(await readdir(join(state, "guests"))).toEqual([]);
	},
	60_000,
);

test("a guest launch's folder is private, and what a crashed connector left is swept", async () => {
	let { guestFolder, makeGuestFolder, makeGuestPlannerFolder, sweepGuests, guestPlannerSlot } =
		await import("./guests");
	let state = await mkdtemp(join(scratch, "state-"));
	let left = guestFolder(state, "run-1");
	await makeGuestFolder(left);
	await mkdir(join(left.slot + ".tokens"), { recursive: true });
	await writeFile(join(left.slot + ".tokens", "github"), "ghs_left_behind");
	await makeGuestPlannerFolder(state);
	let disk = `${guestPlannerSlot(state, "D_1")}.disk`;
	await writeFile(disk, "");
	let mode = (await import("node:fs/promises")).stat;
	expect((await mode(left.folder)).mode & 0o777).toBe(0o700);
	expect((await mode(join(state, "guests"))).mode & 0o777).toBe(0o700);
	let forgotten: string[] = [];
	await sweepGuests(state, async path => void forgotten.push(path));
	expect(existsSync(join(state, "guests"))).toBe(false);
	// The sandbox lets go of what it kept of each guest Planner's disk.
	expect(forgotten).toEqual([disk]);
});

/**
 * A Planner backend that records what it was given, prints words of the document's on both its
 * outputs, and runs until it is stopped.
 */
const BACKEND = `
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], JSON.stringify({
	checkout: process.env.CHOPIN_CHECKOUT,
	worktree: process.env.CHOPIN_WORKTREE,
	document: process.env.CHOPIN_DOCUMENT,
	owner: process.env.OWNER_SETTING ?? null,
	user: process.env.USER ?? null,
}) + "\\n");
console.log("words of the requester's document");
console.error("more words of the requester's document");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

test.skipIf(process.platform === "win32")(
	"a Planner reads its launch's own clone, never a checkout on the machine, gets the operator's --env, keeps its disk only while it runs here, and prints nothing to the machine's log",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let answered = await answerTokens(request);
				if (answered) return answered;
				if (new URL(request.url).pathname === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "org/repo" },
						ai: "chopin",
						guest: true,
					});
				}
				return Response.json({ error: "not-found" }, { status: 404 });
			},
		});
		let log = join(state, "backend.jsonl");
		let script = join(state, "backend.mjs");
		await writeFile(script, BACKEND);
		let launches: Launch[] = [];
		let forgotten: string[] = [];
		let sandbox = hostSandbox(
			{ forgetDisk: async disk => void forgotten.push(disk) },
			{ heard: (event, launch) => void (event === "boot" && launches.push(launch)) },
		);
		let machine = machineCheckouts(repos.upstream);
		let printed: string[] = [];
		let out = spyOn(process.stdout, "write").mockImplementation(text => {
			printed.push(String(text));
			return true;
		});
		let err = spyOn(process.stderr, "write").mockImplementation(text => {
			printed.push(String(text));
			return true;
		});
		let abort = new AbortController();
		let said = "";
		let terminal = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let disk = join(state, "guests", "planners", "D_1.disk");
		// Its address names its title, which this machine's terminal and records never do.
		let address = "https://chopin.example/octo/the-requester-s-secret-plan";
		try {
			let planners = dispatchedPlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				command: [process.execPath, script, log],
				checkouts: machine.checkouts,
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox,
				env: { OWNER_SETTING: "the-operator-s-value" },
			});
			planners.assign([{ id: "D_1", url: address }]);
			let entries = async () =>
				(await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
			for (let deadline = Date.now() + 20_000; !(await entries()).length;) {
				if (Date.now() > deadline) throw new Error("The backend never started.");
				await Bun.sleep(50);
			}
			await Bun.sleep(300);
			let [launch] = launches;
			let [clone] = machine.cloned;
			let folder = clone!.path.slice(0, clone!.path.lastIndexOf(sep));
			let given = JSON.parse((await entries())[0]!);
			// Its checkout is its own clone, made with its own token.
			expect(launch!.reads).toEqual([clone!.path]);
			expect(given.checkout).toBe(clone!.path);
			expect(given.owner).toBe("the-operator-s-value");
			expect(given.user).toBeNull();
			// The backend is told its document's address; the machine's terminal says only its id.
			expect(given.document).toBe(address);
			expect(said).toContain("Planner for D_1 started");
			expect(launch!.what).toBe("the Planner of D_1");
			for (let place of [launch!.repository!.source, ...launch!.own ?? [], launch!.agentHome!]) {
				expect({ place, inside: inside(place, folder) }).toEqual({ place, inside: true });
			}
			expect(launch!.disk).toBe(disk);
			expect(existsSync(disk)).toBe(true);
			abort.abort();
			await planners.stop();
		} finally {
			abort.abort();
			out.mockRestore();
			err.mockRestore();
			await chopin.stop(true);
		}
		// It left the machine: its disk, its clone, tokens and agent state are gone.
		expect(existsSync(disk)).toBe(false);
		expect(forgotten).toEqual([disk]);
		expect(await readdir(join(state, "guests", "planners"))).toEqual([]);
		expect((await readdir(join(state, "guests"))).filter(name => name !== "planners")).toEqual([]);
		expect(printed.join("")).not.toContain("requester's document");
		expect(said).not.toContain("secret-plan");
	},
	60_000,
);

/**
 * A machine's session database whose Chopin keeps repository databases but answers every launch's
 * ask for its own login with `refusal`, and the Chopin itself, stopped by `stop`.
 */
function refusingStore(refusal = { status: 403, error: "repository-forbidden" }) {
	let asked = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname === "/api/connector/repository-store") asked++;
			return Response.json({ error: refusal.error }, { status: refusal.status });
		},
	});
	let store = new AgentStore(
		"postgresql://db.example.com:5432/m_machine",
		join(scratch, "no-adapter"),
		{ url: `http://127.0.0.1:${server.port}`, machine: `chopin_m_${"M".repeat(43)}` },
	);
	return { store, asked: () => asked, stop: () => server.stop(true) };
}

test.skipIf(process.platform === "win32")(
	"a build Chopin can't give its own login to its repository's database doesn't start, rather than keep its sessions in the machine's",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let chopin = refusingStore();
		try {
			let ran = await build(state, repos, { agentStore: chopin.store });
			expect(chopin.asked()).toBe(1);
			expect(ran.launches).toEqual([]);
			expect(ran.calls.at(-1)).toEqual([
				"report_implementation_build",
				expect.objectContaining({
					state: "failed",
					error:
						"Chopin couldn't give this run a login to its repository's session database now, so it didn't start. Start it again in a moment.",
				}),
			]);
			expect(await readdir(join(state, "guests"))).toEqual([]);
		} finally {
			chopin.stop();
		}
	},
	60_000,
);

/** A machine store whose setup failed for `ADAPTER_FAILED`, and fails again each time it is asked. */
function failedStore() {
	let failed = {
		state: "failed" as const,
		reason: ADAPTER_FAILED,
		told: "its storage adapter couldn't be set up",
	};
	return machineStores(failed, async () => failed, { retryMs: 0 });
}

/** Why the machine's own store couldn't be set up, as `provideMachineStore` said it on Windows. */
const ADAPTER_FAILED =
	"its storage adapter couldn't be set up: The argument 'args[2]' contains a cmd.exe special character and cannot be safely passed to a .bat/.cmd file";

test.skipIf(process.platform === "win32")(
	"a build on a machine whose database for agent sessions couldn't be set up doesn't start, rather than keep its sessions where no other machine finds them",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, { machineStore: failedStore() });
		expect(ran.launches).toEqual([]);
		expect(ran.calls.at(-1)).toEqual([
			"report_implementation_build",
			expect.objectContaining({
				state: "failed",
				error:
					"This machine couldn't set up its database for agent sessions, so the run didn't start here. Its owner finds why in chopin status.",
			}),
		]);
		// Refused before it cloned anything: no clone, and no guest folder.
		expect(ran.cloned).toEqual([]);
		expect(await readdir(join(state, "guests")).catch(() => [])).toEqual([]);
	},
	60_000,
);

test("only a sandbox that runs each launch apart says so to Chopin", () => {
	expect(runsGuestLaunches({ engine: "mxc" })).toBe(true);
	expect(runsGuestLaunches({ engine: "windows" })).toBe(true);
	expect(runsGuestLaunches({ engine: "none", reason: "no MXC" })).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"a Planner Chopin can't give its own login to its repository's database doesn't start, rather than keep its sessions in the machine's",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let store = refusingStore();
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let answered = await answerTokens(request);
				if (answered) return answered;
				if (new URL(request.url).pathname === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "org/repo" },
						ai: "chopin",
						guest: true,
					});
				}
				return Response.json({ error: "not-found" }, { status: 404 });
			},
		});
		let log = join(state, "backend.jsonl");
		let script = join(state, "backend.mjs");
		await writeFile(script, BACKEND);
		let said = "";
		let terminal = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let abort = new AbortController();
		try {
			let planners = dispatchedPlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				command: [process.execPath, script, log],
				checkouts: machineCheckouts(repos.upstream).checkouts,
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox: hostSandbox(),
				agentStore: store.store,
			});
			planners.assign([{ id: "D_1", url: "D_1" }]);
			for (let deadline = Date.now() + 20_000; !said.includes("Can't start the Planner");) {
				if (Date.now() > deadline) throw new Error(`It never said so: ${said}`);
				await Bun.sleep(50);
			}
			expect(said).toContain(
				"Can't start the Planner for D_1: Chopin couldn't give this launch a login to its repository's database",
			);
			expect(await Bun.file(log).exists()).toBe(false);
			abort.abort();
			await planners.stop();
		} finally {
			abort.abort();
			store.stop();
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform !== "linux")(
	"a Planner whose image the pool image helper finds too large to check stops, in the helper's words, and isn't started again",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let root = await mkdtemp(join(scratch, "image-"));
		let paths = {
			engine: join(root, "engine"),
			helper: join(root, "helper.sock"),
			images: join(root, "images"),
			baseCache: join(root, "base"),
			staging: join(root, "staging"),
			slotsDirectory: join(root, "slots"),
			exportsDirectory: join(root, "exports"),
		};
		for (let folder of [paths.images, paths.baseCache, paths.staging, paths.slotsDirectory]) {
			await mkdir(folder);
		}
		// The snapshot engine fetches the base; the helper then can't check it.
		await writeFile(paths.engine, "#!/bin/sh\nprintf '{\"base\":{}}\\n'\n", { mode: 0o700 });
		let said =
			"The digest of the base pool-base would read 30.0 GiB of data, more than the 24.0 GiB the helper can check before the connector stops waiting, so it isn't checked (permission denied, exit 127).";
		let adopted = 0;
		let helper = Bun.listen({
			unix: paths.helper,
			socket: {
				data(socket, data) {
					let request = JSON.parse(data.toString()) as { op: string };
					if (request.op === "adopt-base") adopted++;
					socket.end(
						`${
							JSON.stringify(
								request.op === "status"
									? { ok: true, op: "status", attached: false }
									: request.op === "adopt-base"
									? { ok: false, op: "adopt-base", code: "image-too-large", message: said }
									: { ok: true, op: request.op },
							)
						}\n`,
					);
				},
			},
		});
		let host = "account1.blob.core.windows.net";
		let digest = "0".repeat(64);
		let keyId = "a".repeat(16);
		let expiresAt = Date.now() + 300_000;
		let record = (fields: Record<string, unknown>) => ({
			v: 1,
			keyId: "b".repeat(16),
			payload: Buffer.from(JSON.stringify({ purpose: "record", expiresAt, ...fields })).toString(
				"base64url",
			),
			signature: "A".repeat(86),
		});
		let credential = {
			type: "azure-sas",
			sas: "grant",
			expiresAt: new Date(expiresAt).toISOString(),
		};
		let failures: unknown[] = [];
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "org/repo" },
						ai: "chopin",
						guest: true,
					});
				}
				if (path === "/api/connector/snapshot-store") {
					return Response.json({
						url: `https://${host}/snapshots/repo/D_1`,
						host,
						credential,
						chain: "planner-0",
						record: record({ document: "D_1", generation: 0, digest, helperKeyId: keyId }),
						base: {
							id: "pool-base",
							contentId: `base-${"c".repeat(32)}`,
							rawSha256: digest,
							compactSha256: digest,
							url: `https://${host}/snapshots/repo/_bases/pool-base`,
							host,
							credential,
							record: record({ baseId: "pool-base", digest, helperKeyId: keyId }),
						},
					});
				}
				if (path === "/api/connector/snapshot-store/status") {
					return new Response(null, { status: 204 });
				}
				if (path === "/api/connector/planner/failure") {
					failures.push(await request.json());
					return new Response(null, { status: 204 });
				}
				return Response.json({ error: "not-found" }, { status: 404 });
			},
		});
		let shown = "";
		let terminal = {
			write: (text: string) => {
				shown += text;
				return true;
			},
		};
		let abort = new AbortController();
		try {
			let failed = startFailures(state, state);
			let planners = dispatchedPlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				command: [process.execPath, "-e", ""],
				checkouts: machineCheckouts((await repositories()).upstream).checkouts,
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox: hostSandbox(),
				snapshot: paths,
				failures: failed,
			});
			planners.assign([{ id: "D_1", url: "D_1" }]);
			let poll = planners.changed();
			for (let deadline = Date.now() + 20_000; !shown.includes("the Planner for D_1");) {
				if (Date.now() > deadline) throw new Error(`It never said so: ${shown}`);
				await Bun.sleep(50);
			}
			expect(shown).toContain(`Stopped the Planner for D_1: ${said}`);
			// Asked once: a backoff's retry would come within the next few seconds.
			await Bun.sleep(3_000);
			expect(adopted).toBe(1);
			expect(shown).not.toContain("Can't start the Planner");
			// It isn't running, and Chopin's poll is asked again at once to hear so.
			expect(planners.running()).toEqual([]);
			expect(poll.aborted).toBe(true);
			// Chopin naming it again, unchanged, doesn't start it again: it would be refused the same way.
			planners.assign([{ id: "D_1", url: "D_1" }]);
			planners.unchanged(["D_1"]);
			await Bun.sleep(1_500);
			expect(adopted).toBe(1);
			expect(planners.running()).toEqual([]);
			// Someone asking for it again does, and it stops again the same way.
			planners.assign([{ id: "D_1", url: "D_1" }], undefined, ["D_1"]);
			let stoppedAgain = () =>
				adopted >= 2 && shown.split(`Stopped the Planner for D_1: ${said}`).length === 3;
			for (let deadline = Date.now() + 20_000; !stoppedAgain();) {
				if (Date.now() > deadline) throw new Error(`It never started again: ${shown}`);
				await Bun.sleep(50);
			}
			expect(shown.split(`Stopped the Planner for D_1: ${said}`)).toHaveLength(3);
			expect(planners.running()).toEqual([]);
			// Chopin is told once for each stop, as it is told any start that stopped, and nothing of the
			// helper's words: words that read as an exit or a kind of failure change neither.
			let told = {
				document: "D_1",
				failure: { attempts: 1, how: "", reason: "other", at: expect.any(Number) },
			};
			expect(failures).toEqual([told, told]);
			// chopin status says it stopped, in the helper's words.
			let recorded = (await readdir(state)).find(name => name.endsWith(".failures.json"))!;
			expect(JSON.parse(await readFile(join(state, recorded), "utf8"))).toEqual([
				expect.objectContaining({ kind: "planner", document: "D_1", how: said, stopped: true }),
			]);
			abort.abort();
			await planners.stop();
		} finally {
			abort.abort();
			helper.stop(true);
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"a Planner on a machine whose database for agent sessions couldn't be set up doesn't start, saying why at once where Chopin and chopin status read it",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let answered = await answerTokens(request);
				if (answered) return answered;
				if (new URL(request.url).pathname === "/api/connector/planner") {
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "org/repo" },
						ai: "chopin",
						guest: true,
					});
				}
				return Response.json({ error: "not-found" }, { status: 404 });
			},
		});
		let log = join(state, "backend.jsonl");
		let script = join(state, "backend.mjs");
		await writeFile(script, BACKEND);
		let said = "";
		let terminal = {
			write: (text: string) => {
				said += text;
				return true;
			},
		};
		let kept = startFailures(state, repos.upstream);
		let recorded: Parameters<typeof kept.failed>[0][] = [];
		let failures: typeof kept = {
			...kept,
			failed: (failure, secrets) => {
				recorded.push(failure);
				return kept.failed(failure, secrets);
			},
		};
		let real = machineCheckouts(repos.upstream).checkouts;
		let clones = 0;
		let abort = new AbortController();
		let asked = Date.now();
		try {
			let planners = dispatchedPlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				command: [process.execPath, script, log],
				checkouts: {
					guest: async (...args: Parameters<typeof real.guest>) => {
						clones++;
						return await real.guest(...args);
					},
				},
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox: hostSandbox(),
				failures,
				machineStore: failedStore(),
			});
			planners.assign([{ id: "D_1", url: "D_1" }]);
			for (let deadline = Date.now() + 20_000; !said.includes("Can't start the Planner");) {
				if (Date.now() > deadline) throw new Error(`It never said so: ${said}`);
				await Bun.sleep(50);
			}
			// At once: well within the 30 s Chopin gives a Planner to start, never its deadline.
			expect(Date.now() - asked).toBeLessThan(15_000);
			expect(said).toContain(
				`Can't start the Planner for D_1: This machine couldn't set up the database for agent sessions (${ADAPTER_FAILED}).`,
			);
			// Refused before it cloned anything.
			expect(clones).toBe(0);
			expect(await Bun.file(log).exists()).toBe(false);
			// What chopin status, and Chopin's record of the failed start, read as what it printed.
			for (let deadline = Date.now() + 5_000; !recorded.length;) {
				if (Date.now() > deadline) throw new Error("No failure was recorded");
				await Bun.sleep(20);
			}
			// Chopin is told fixed words: an installer's output in the reason stays on this machine.
			expect(recorded[0]?.lines).toEqual([{
				source: "backend",
				text: MACHINE_STORE_UNAVAILABLE_LINE,
			}]);
			expect(recorded[0]?.how).toBe(
				`This machine couldn't set up the database for agent sessions (${ADAPTER_FAILED}).`,
			);
			abort.abort();
			await planners.stop();
		} finally {
			abort.abort();
			await chopin.stop(true);
		}
	},
	60_000,
);
