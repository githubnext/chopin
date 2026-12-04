import { afterAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { checkouts, type Resolved } from "./checkouts";
import { createOutput } from "./output";
import { servePlanners } from "./planner";
import { runWork } from "./run";
import type { Launch } from "./sandbox";
import { hostSandbox } from "./testing/host-sandbox";
import { answerTokens, testGitHubToken } from "./testing/github-grant";
import { git } from "./workspace";
import type { remote } from "./mcp";
import { AgentStore } from "./machine-store";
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
 * The machine's checkouts with the owner's registered, where a guest launch's own clone comes from
 * `upstream` as it would from GitHub, with the launch's own token: which token file each clone was
 * made with, and every repository the owner's checkouts were asked for.
 */
function machineCheckouts(directory: string, owner: string, upstream: string) {
	let registered = checkouts({ directory, registered: { "org/repo": owner } });
	let cloned: Array<{ path: string; token: string }> = [];
	let resolved: string[] = [];
	return {
		cloned,
		resolved,
		checkouts: {
			...registered,
			async resolve(repository: string, token?: Parameters<typeof registered.resolve>[1]) {
				resolved.push(repository);
				return await registered.resolve(repository, token);
			},
			async guest(
				_repository: string,
				token: Parameters<typeof registered.guest>[1],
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

/** Runs one build claimed for `guest` or the owner on a machine whose owner registered `owner`. */
async function build(
	state: string,
	repos: Awaited<ReturnType<typeof repositories>>,
	guest: boolean,
	options: { ai?: boolean; agentStore?: AgentStore; pool?: boolean } = {},
) {
	let launches: Launch[] = [];
	/** What each launch's own folders held as its microVM booted. */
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
	let machine = machineCheckouts(state, repos.owner, repos.upstream);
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
		...guest ? { guest: true } : {},
	}, {
		sandbox,
		checkouts: machine.checkouts,
		directory: state,
		command: [
			process.execPath,
			new URL("./testing/fake-agent.ts", import.meta.url).pathname,
		],
		url: "http://127.0.0.1:1",
		signal: new AbortController().signal,
		heartbeatMs: 20,
		output: createOutput(terminal, terminal, { CHOPIN_DEBUG: "1" }),
		github: request => testGitHubToken(request.folder),
		env: { OWNER_SETTING: "the-owner-s-own-value" },
		agentEnv: { ATOMIC_ACP_HEADLESS: "1" },
		...options.agentStore ? { agentStore: options.agentStore } : {},
		...options.pool ? { pool: true } : {},
		...options.ai === false ? {} : {
			ai: { launch: async () => structuredClone(LAUNCH), end: async () => {} },
		},
	});
	return { id, launches, present, calls, printed, ...machine };
}

/** Every host place a run's first microVM was given. */
function given(ran: Awaited<ReturnType<typeof build>>) {
	let launch = ran.launches[0]!;
	return [launch.repository!.source, ...launch.own ?? [], launch.agentHome!];
}

/** Whether `path` is `folder` or inside it. */
function inside(path: string, folder: string) {
	return path === folder || path.startsWith(folder + sep);
}

test.skipIf(process.platform === "win32")(
	"a guest build clones its repository with its own token into a folder of its own, reads nothing of the owner's checkout, --env or runs, and leaves nothing behind",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, true);
		let [launch] = ran.launches;
		expect(launch).toBeDefined();
		expect(ran.calls.at(-1)?.[1]).toMatchObject({ state: "stopped" });
		// Never the owner's checkout or a clone of the machine's: one of its own, made with its token.
		expect(ran.resolved).toEqual([]);
		let [clone] = ran.cloned;
		let guests = join(state, "guests");
		let folder = clone!.path.slice(0, clone!.path.lastIndexOf(sep));
		expect(inside(folder, guests) && folder !== guests).toBe(true);
		expect(inside(clone!.token, folder)).toBe(true);
		// Every place its microVM is given is in that folder, and was there as it booted.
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
		expect(launch!.guest).toBe(true);
		expect(ran.present).toEqual([true]);
		// None of the owner's --env, only the built-in agent's own variables, and nothing of the
		// machine's environment: its paths and names are its owner's.
		expect(launch!.env.OWNER_SETTING).toBeUndefined();
		expect(launch!.env.ATOMIC_ACP_HEADLESS).toBe("1");
		expect(launch!.env.USER).toBeUndefined();
		expect(launch!.env.LOGNAME).toBeUndefined();
		// What it left goes as it ends: its clone, tokens, agent state and journal; no run is kept.
		expect(await readdir(guests)).toEqual([]);
		expect(await readdir(join(state, "runs")).catch(() => [])).toEqual([]);
		// The owner's checkout is as they left it.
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
	"the owner's own build still runs from their registered checkout, with their --env, and is kept among the runs",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, false);
		let [launch] = ran.launches;
		expect(ran.resolved).toEqual(["org/repo"]);
		expect(ran.cloned).toEqual([]);
		expect(inside(launch!.repository!.source, repos.owner)).toBe(true);
		expect(launch!.env.OWNER_SETTING).toBe("the-owner-s-own-value");
		expect(ran.printed).toContain("The requester's private plan");
		expect(launch!.guest).toBeUndefined();
		expect((await readdir(join(state, "runs"))).filter(name => name.endsWith(".json"))).toEqual([
			`${ran.id}.json`,
		]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"on a pool machine every build is a guest's, whatever its claim says, and gets the operator's --env",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, false, { pool: true });
		let [launch] = ran.launches;
		expect(ran.resolved).toEqual([]);
		expect(ran.cloned).toHaveLength(1);
		expect(launch!.guest).toBe(true);
		expect(inside(launch!.repository!.source, join(state, "guests"))).toBe(true);
		// A pool machine's --env is its operator's, the same for every launch.
		expect(launch!.env.OWNER_SETTING).toBe("the-owner-s-own-value");
		expect(await readdir(join(state, "guests"))).toEqual([]);
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"two guests' builds side by side each get a folder of their own, which neither's microVM is given of the other",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let [first, second] = await Promise.all([
			build(state, repos, true),
			build(state, repos, true),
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
	"a guest build Chopin gives no AI launch starts no agent on the machine's own setup, and leaves nothing behind",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let ran = await build(state, repos, true, { ai: false });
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
	"a guest Planner reads its launch's own clone, never the owner's checkout or --env, keeps its disk only while it runs here, and prints nothing to the machine's log",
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
		let machine = machineCheckouts(state, repos.owner, repos.upstream);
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
			let serving = servePlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				documents: [address],
				command: [process.execPath, script, log],
				checkouts: machine.checkouts,
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox,
				env: { OWNER_SETTING: "the-owner-s-own-value" },
			});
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
			// Its checkout is its own clone, made with its own token; nothing of the owner's.
			expect(machine.resolved).toEqual([]);
			expect(launch!.guest).toBe(true);
			expect(launch!.reads).toEqual([clone!.path]);
			expect(given.checkout).toBe(clone!.path);
			expect(given.owner).toBeNull();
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
			await serving;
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
		{ url: "postgresql://m_machine@db.example.com:5432/m_machine", password: "machine-password" },
		join(scratch, "no-adapter"),
		{ url: `http://127.0.0.1:${server.port}`, machine: `chopin_m_${"M".repeat(43)}` },
	);
	return { store, asked: () => asked, stop: () => server.stop(true) };
}

test.skipIf(process.platform === "win32")(
	"a guest build Chopin can't give its own login to its repository's database doesn't start, rather than keep its sessions in the machine's",
	async () => {
		let state = await mkdtemp(join(scratch, "state-"));
		let repos = await repositories();
		let chopin = refusingStore();
		try {
			let ran = await build(state, repos, true, { agentStore: chopin.store });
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

test("only a sandbox that runs guest launches apart says so to Chopin", () => {
	// A person's machine: only an NVX microVM.
	let own = { pool: false };
	expect(runsGuestLaunches({ engine: "nvx", hypervisor: "kvm" }, own)).toBe(true);
	expect(runsGuestLaunches({ engine: "mxc" }, own)).toBe(false);
	expect(runsGuestLaunches({ engine: "windows" }, own)).toBe(false);
	expect(runsGuestLaunches({ engine: "none", reason: "no /dev/kvm" }, own)).toBe(false);
	// A pool machine: any sandbox that runs each launch apart.
	let pool = { pool: true };
	expect(runsGuestLaunches({ engine: "nvx", hypervisor: "kvm" }, pool)).toBe(true);
	expect(runsGuestLaunches({ engine: "mxc" }, pool)).toBe(true);
	expect(runsGuestLaunches({ engine: "windows" }, pool)).toBe(true);
	expect(runsGuestLaunches({ engine: "none", reason: "no MXC" }, pool)).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"a guest Planner Chopin can't give its own login to its repository's database doesn't start, rather than keep its sessions in the machine's",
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
			let serving = servePlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				documents: ["D_1"],
				command: [process.execPath, script, log],
				checkouts: machineCheckouts(state, repos.owner, repos.upstream).checkouts,
				directory: state,
				output: createOutput(terminal, terminal, {}),
				signal: abort.signal,
				sandbox: hostSandbox(),
				agentStore: store.store,
			});
			for (let deadline = Date.now() + 20_000; !said.includes("Can't start the Planner");) {
				if (Date.now() > deadline) throw new Error(`It never said so: ${said}`);
				await Bun.sleep(50);
			}
			expect(said).toContain(
				"Can't start the Planner for D_1: Chopin couldn't give this launch a login to its repository's database",
			);
			expect(await Bun.file(log).exists()).toBe(false);
			abort.abort();
			await serving;
		} finally {
			abort.abort();
			store.stop();
			await chopin.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"on a pool machine every Planner is a guest's, whatever its credential says: its own clone and folder, its disk in guests",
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
					// No `guest`, as a Chopin from before, or a mistaken one, would answer.
					return Response.json({
						token: `chopin_p_${"P".repeat(43)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: "D_1", repository: "org/repo" },
						ai: "chopin",
					});
				}
				return Response.json({ error: "not-found" }, { status: 404 });
			},
		});
		let log = join(state, "backend.jsonl");
		let script = join(state, "backend.mjs");
		await writeFile(script, BACKEND);
		let launches: Launch[] = [];
		let sandbox = hostSandbox({}, {
			heard: (event, launch) => void (event === "boot" && launches.push(launch)),
		});
		let machine = machineCheckouts(state, repos.owner, repos.upstream);
		let quiet = { write: () => true };
		let out = spyOn(process.stdout, "write").mockImplementation(() => true);
		let err = spyOn(process.stderr, "write").mockImplementation(() => true);
		let abort = new AbortController();
		try {
			let serving = servePlanners({
				url: `http://127.0.0.1:${chopin.port}`,
				machine: `chopin_m_${"M".repeat(43)}`,
				documents: ["D_1"],
				command: [process.execPath, script, log],
				checkouts: machine.checkouts,
				directory: state,
				output: createOutput(quiet, quiet, {}),
				signal: abort.signal,
				sandbox,
				pool: true,
			});
			for (let deadline = Date.now() + 20_000; !launches.length;) {
				if (Date.now() > deadline) throw new Error("The backend never started.");
				await Bun.sleep(50);
			}
			let [launch] = launches;
			expect(machine.resolved).toEqual([]);
			expect(machine.cloned).toHaveLength(1);
			expect(launch!.guest).toBe(true);
			expect(launch!.disk).toBe(join(state, "guests", "planners", "D_1.disk"));
			abort.abort();
			await serving;
		} finally {
			abort.abort();
			out.mockRestore();
			err.mockRestore();
			await chopin.stop(true);
		}
		expect(existsSync(join(state, "guests", "planners", "D_1.disk"))).toBe(false);
	},
	60_000,
);
