import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { basename, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { privateAgentState } from "./ai-agent";
import { clonePath } from "./checkouts";
import { readConfig } from "./config";
import { TOOLCHAIN_PACKAGES } from "./guest-packages";
import { builtInRecipe, INSTALL_FROM, vmBuilder } from "./images";
import { artifactsAt, UNSUPPORTED_LEAD } from "./nvx";
import { AgentStore } from "./machine-store";
import { machineRecipes, openMachineSandbox } from "./machine-sandbox";
import { createOutput } from "./output";
import {
	cgroupCap,
	hostSize,
	type NoCap,
	type PoolCap,
	resourcePool,
	systemdDelegates,
} from "./resources";
import { plannerEnvironment, servePlanners } from "./planner";
import { plannerSpares } from "./planner-spare";
import { type LaunchGate, launchGate } from "./launch-gate";
import {
	createSandbox,
	guestUser,
	type Launch,
	makeDisk,
	runVm,
	type Sandbox,
	type Spawned,
	startNvx,
	type StartOptions,
	type Unsupported,
} from "./sandbox";
import { answerTokens } from "./testing/github-grant";
import { diskImage, type SpareState } from "./workspace";
import { guestFolder } from "./guests";
import { fetchTo } from "./download";

/**
 * Real microVMs, on this machine's KVM: what a guest can reach, write and keep. They run where
 * CHOPIN_NVX_ROOT names an extracted NVX package and this user can use /dev/kvm, and skip, saying
 * so, elsewhere (CI runners without KVM). The image is built once into CHOPIN_NVX_TEST_BASE where
 * that is set, else into a temporary state directory, which takes a minute.
 */
function kvm() {
	try {
		accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}
let artifacts = process.env.CHOPIN_NVX_ROOT
	? artifactsAt(process.env.CHOPIN_NVX_ROOT)
	: undefined;
let usable = process.platform === "linux" && kvm() && !!artifacts;
if (!usable) {
	// CI's microVM job sets CHOPIN_NVX_REQUIRED, so a runner that lost KVM fails rather than skips.
	if (process.env.CHOPIN_NVX_REQUIRED) {
		throw new Error(
			"The microVM tests need CHOPIN_NVX_ROOT and /dev/kvm, which this machine lacks.",
		);
	}
	console.warn("Skipping the microVM tests: set CHOPIN_NVX_ROOT and give this user /dev/kvm.");
}

// The microVMs' failures to start are made with strace, as OpenVMM's under heavy load: io_uring
// can't be set up, and its disk can't be either.
let strace = Bun.which("strace");
if (usable && !strace && process.env.CHOPIN_NVX_REQUIRED) {
	throw new Error("The microVM tests need strace to make a start fail.");
}

let scratch = mkdtempSync(join(tmpdir(), "chopin-nvx-vm-"));
let base = process.env.CHOPIN_NVX_TEST_BASE ?? join(scratch, "state");
let sandbox: Sandbox;
/**
 * This machine's own resources: held together by a cgroup where these tests run as a systemd unit
 * whose cgroup is delegated to them, as chopin's service is (`systemd-run --user -p Delegate=yes`,
 * with `-p DelegateSubgroup=connector` on systemd 254 or later, or without), and by nothing
 * elsewhere, as a terminal's `chopin connect`.
 */
function ownUnit() {
	let own = readFileSync("/proc/self/cgroup", "utf8").match(/^0::(.*)$/m)?.[1] ?? "";
	return own.split("/").filter(Boolean).toReversed().find(name => name !== "connector");
}
let unit = usable ? ownUnit() : undefined;
/** The user manager the test preload hides, which says whether this unit is delegated. */
let manager = JSON.parse(process.env.CHOPIN_TEST_USER_MANAGER ?? "{}") as NodeJS.ProcessEnv;
let cap: PoolCap | NoCap = unit
	? cgroupCap({
		service: true,
		unit,
		delegated: name => systemdDelegates(name, { ...process.env, ...manager }),
	})
	: { reason: "not-service" };
let pool = resourcePool({ host: hostSize(), ...!("reason" in cap) ? { cap } : {} });
let chopin: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let repository = join(scratch, "repo");
/** How many of the next starts of a microVM fail as OpenVMM's did under heavy load. */
let failing = 0;
let retried: string[] = [];
/** Whether the next start's OpenVMM may not open /dev/kvm, as when logind took back the access. */
let denying = false;
let unsupported: Unsupported[] = [];

/**
 * `nvx`, or `nvx` under strace with io_uring refused, as OpenVMM is refused it under heavy load, or
 * with /dev/kvm refused, as when this user's access to it was taken back.
 */
function start(program: string, words: string[], launch: StartOptions) {
	if (denying && strace) {
		denying = false;
		return startNvx(
			strace,
			[
				"-f",
				"-qq",
				"-o",
				"/dev/null",
				"-P",
				"/dev/kvm",
				"-e",
				"inject=openat:error=EACCES",
				program,
				...words,
			],
			launch,
		);
	}
	if (failing <= 0 || !strace) return startNvx(program, words, launch);
	failing--;
	return startNvx(
		strace,
		["-f", "-qq", "-o", "/dev/null", "-e", "inject=io_uring_setup:error=ENOMEM", program, ...words],
		launch,
	);
}

/**
 * How long setting the suite up may take, under the hook's own 10 minutes, so that setup which
 * runs out of time fails naming what it was still waiting on; and how long each microVM it starts
 * may run: an image's build, and a disk made or an image checked.
 */
const SETUP_MS = 9 * 60_000;
const SETUP_VM_MS = { build: 6 * 60_000, other: 2 * 60_000 };

/**
 * What setting the suite up waits on, said on stderr as it goes: each download that fails or takes
 * a while, each microVM as it starts and ends, and every minute what is still going and for how
 * long. A download has its own deadlines (`DOWNLOAD_LIMITS` in download.ts), a microVM `SETUP_VM_MS`, and setup
 * as a whole `SETUP_MS`, so a hang fails fast and names its step rather than running out the
 * hook's time with nothing said.
 */
let settingUp = {
	started: performance.now(),
	over: false,
	going: new Map<object, { what: string; since: number }>(),
	vms: new Set<Spawned>(),
	/** The image being built, whose microVMs these are. */
	image: "",
};

function since(start: number) {
	return `${((performance.now() - start) / 1000).toFixed(1)} s`;
}

function howLong(ms: number) {
	return ms < 60_000 ? `${ms / 1000} s` : `${ms / 60_000} min`;
}

function setupSays(line: string) {
	console.error(`[microVM test setup, ${since(settingUp.started)}] ${line}`);
}

function stillGoing() {
	let steps = [...settingUp.going.values()].map(step => `${step.what} (for ${since(step.since)})`);
	return steps.length ? steps.join("; ") : "nothing";
}

/** A download of setup's, which says how long it took, where that was long, and how it failed. */
async function setupDownload(url: string, path: string) {
	let step = {};
	let started = performance.now();
	settingUp.going.set(step, { what: `the download of ${url}`, since: started });
	try {
		await fetchTo(url, path);
		if (performance.now() - started > 10_000) setupSays(`downloaded ${url} in ${since(started)}`);
	} catch (error) {
		setupSays(`after ${since(started)}: ${error instanceof Error ? error.message : error}`);
		throw error;
	} finally {
		settingUp.going.delete(step);
	}
}

/**
 * A microVM setup started (`words` are nvx's), said as it starts and ends, and ended once it runs
 * past its deadline: the build or check that started it then fails with the last of its output.
 * Once setup is over, the tests' own microVMs are left to them.
 */
function setupVm(child: Spawned, words: string[]) {
	if (settingUp.over) return child;
	let command = words
		.slice(words.indexOf("--arg=chopin-launch") + 1)
		.filter(word => word.startsWith("--arg="))
		.map(word => word.slice("--arg=".length))
		.join(" ")
		.slice(0, 80);
	let limit = command.includes("/in/build.sh") ? SETUP_VM_MS.build : SETUP_VM_MS.other;
	let step = {};
	let started = performance.now();
	let what = `the microVM running \`${command}\`${
		settingUp.image ? ` for ${settingUp.image}'s image` : ""
	}`;
	settingUp.going.set(step, { what, since: started });
	settingUp.vms.add(child);
	setupSays(`started ${what}`);
	let deadline = setTimeout(() => {
		setupSays(`${what} ran past ${howLong(limit)}: ended it`);
		try {
			process.kill(-child.pid!, "SIGKILL");
		} catch { /* Gone already. */ }
	}, limit);
	child.once("exit", (code, signal) => {
		clearTimeout(deadline);
		settingUp.going.delete(step);
		settingUp.vms.delete(child);
		setupSays(`${what} ended (${signal ?? `exit ${code}`}) after ${since(started)}`);
	});
	return child;
}

function git(cwd: string, ...args: string[]) {
	let result = spawnSync("git", [
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"-c",
		"commit.gpgsign=false",
		...args,
	], {
		cwd,
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

/** Runs `launch` to its end; its stdout and stderr, and how it exited. */
function run(launch: Launch): Promise<{ code: number | null; out: string; err: string }> {
	let child = sandbox.spawn(launch);
	let out = "";
	let err = "";
	child.stdout.on("data", chunk => out += chunk);
	child.stderr.on("data", chunk => err += chunk);
	return new Promise(resolve => child.once("close", code => resolve({ code, out, err })));
}

beforeAll(async () => {
	if (!usable) return;
	settingUp.started = performance.now();
	let heartbeat = setInterval(() => setupSays(`still going: ${stillGoing()}`), 60_000);
	try {
		await setUp();
	} finally {
		clearInterval(heartbeat);
		settingUp.over = true;
	}
	setupSays("done");
}, 600_000);

/**
 * The repository, Chopin and the sandbox with every image built, within `SETUP_MS`: past it, setup
 * fails saying what was still going, and ends the microVMs it started.
 */
async function setUp() {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			let going = stillGoing();
			for (let child of settingUp.vms) {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch { /* Gone already. */ }
			}
			reject(
				new Error(
					`Setting the microVM tests up took over ${howLong(SETUP_MS)}. Still going: ${going}.`,
				),
			);
		}, SETUP_MS);
	});
	try {
		await Promise.race([prepare(), late]);
	} finally {
		clearTimeout(timer);
	}
}

async function prepare() {
	mkdirSync(base, { recursive: true, mode: 0o700 });
	// What images are made from, kept between runs where CHOPIN_NVX_TEST_DOWNLOADS names a folder,
	// as CI's cache does: each file is named by its SHA-256 and checked against it as it is used, so
	// one kept is as good as one fetched, and a mirror that fails then is never asked.
	let downloads = process.env.CHOPIN_NVX_TEST_DOWNLOADS;
	let cache = join(base, "images", "cache");
	if (downloads && !existsSync(cache)) {
		mkdirSync(downloads, { recursive: true });
		mkdirSync(join(base, "images"), { recursive: true, mode: 0o700 });
		symlinkSync(downloads, cache);
		setupSays(`${readdirSync(downloads).length} downloads kept from earlier runs`);
	}
	mkdirSync(repository);
	git(repository, "init", "-q", "-b", "main");
	writeFileSync(join(repository, "README.md"), "the repository\n");
	git(repository, "add", ".");
	git(repository, "commit", "-qm", "initial");
	writeFileSync(join(repository, "notes.txt"), "not committed\n");
	chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/connector/mcp") return new Response("chopin\n");
			if (request.headers.get("authorization") !== "Bearer chopin_r_run") {
				return new Response(null, { status: 401 });
			}
			let server = new Server({ name: "fake-chopin", version: "1" }, {
				capabilities: { tools: {} },
			});
			server.setRequestHandler(ListToolsRequestSchema, () => ({
				tools: ["read_investigation", "upload_investigation_image"].map(name => ({
					name,
					inputSchema: { type: "object" as const },
				})),
			}));
			let transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await server.connect(transport);
			return transport.handleRequest(request);
		},
	});
	other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other\n") });
	let recipe = builtInRecipe("copilot")!;
	// What an install reads from the host (--install-from), in a folder only its owner may read.
	let inputs = join(scratch, "inputs");
	mkdirSync(inputs, { mode: 0o700 });
	writeFileSync(join(inputs, "tool"), "#!/bin/sh\necho installed from the host folder\n", {
		mode: 0o700,
	});
	// A program that builds Rust in its guest, as a project's own build would, with Rust's
	// standalone installers in its image.
	let rust = join(scratch, "rust-inputs");
	mkdirSync(rust, { mode: 0o700 });
	writeFileSync(
		join(rust, "hello-rust"),
		[
			"#!/bin/sh",
			"set -e",
			'cd "$(mktemp -d)"',
			`printf '%s\\n' 'fn main() { println!("hello from rust"); }' > hello.rs`,
			"rustc -o hello hello.rs",
			"./hello",
			"",
		].join("\n"),
		{ mode: 0o700 },
	);
	// Rust's servers are reached from the build's guest: a download that stalls (under 1 KB/s for
	// 30 s) or fails is tried again, a little later each time, rather than holding the build.
	let rustInstall = (component: string, sha256: string) =>
		`curl -fsSL --connect-timeout 30 --speed-limit 1024 --speed-time 30 --retry 3 --retry-all-errors -o /tmp/${component}.tar.gz https://static.rust-lang.org/dist/2026-11-27/${component}-1.100.1-x86_64-unknown-linux-gnu.tar.gz && echo "${sha256}  /tmp/${component}.tar.gz" | sha256sum -c - && mkdir /tmp/${component} && tar -xzf /tmp/${component}.tar.gz -C /tmp/${component} --strip-components=1 && bash /tmp/${component}/install.sh --prefix="$npm_config_prefix/rust" --disable-ldconfig`;
	sandbox = await createSandbox({
		directory: base,
		server: `http://127.0.0.1:${chopin.port}`,
		pool,
		setup: { artifacts: artifacts!, hypervisor: "kvm" },
		recipes: new Map([
			// With a folder its guests may install into, as an image's tools can need.
			[
				"bash",
				{
					...recipe,
					install: [
						...recipe.install,
						'mkdir "$npm_config_prefix/tools" && chmod 1777 "$npm_config_prefix/tools"',
					],
					programs: ["bash"],
				},
			],
			[
				"from-tool",
				{
					name: "from-tool",
					install: [`cp ${INSTALL_FROM}/tool "$npm_config_prefix/bin/from-tool"`],
					programs: ["from-tool"],
					from: inputs,
				},
			],
			[
				"hello-rust",
				{
					name: "hello-rust",
					install: [
						rustInstall(
							"rustc",
							"11c38d8d8e935a7ad871227d51053eb7f8d0a9e3c998b6f500d7ad35eb4120d9",
						),
						rustInstall(
							"rust-std",
							"ceaa1fd4662ec04a1d3008f3d4bfe9f781773ae6e25eedb3419b348a72a9db40",
						),
						'ln -s ../rust/bin/rustc "$npm_config_prefix/bin/rustc"',
						`cp ${INSTALL_FROM}/hello-rust "$npm_config_prefix/bin/hello-rust"`,
					],
					programs: ["hello-rust", "rustc"],
					from: rust,
				},
			],
		]),
		start: (program, words, launch) => setupVm(start(program, words, launch), words),
		download: setupDownload,
		building: recipes => {
			settingUp.image = recipes.map(recipe => recipe.name).join(" and ");
			setupSays(`building ${settingUp.image}'s image`);
		},
		retrying: detail => retried.push(detail),
		unsupported: problem => unsupported.push(problem),
	});
}

afterAll(async () => {
	await sandbox?.close();
	chopin?.stop(true);
	other?.stop(true);
	rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!usable)("an image's build", () => {
	test(
		"an install that writes more than the build's memory holds builds on a disk of its own, which goes with the build",
		async () => {
			let setup = { artifacts: artifacts!, hypervisor: "kvm" as const };
			let builder = vmBuilder({
				base,
				layer: artifacts!.layer,
				user: guestUser(),
				run: spec => runVm(spec, setup, base),
				makeDisk: path => makeDisk(path, setup, base, 1),
				download: fetchTo,
				// The install reaches nothing beyond the guest.
				proxyPort: 1,
			});
			// Where an image is kept, beside the others: a build moves its layer there.
			let layer = join(base, "images", "large-install-test.erofs");
			rmSync(layer, { force: true });
			// More than the build's 4 GiB of memory could hold, as a large toolchain's unpacking is.
			await builder.build(
				{
					name: "large-install",
					install: ["head -c 5G /dev/zero > /tmp/unpacked && rm /tmp/unpacked"],
					programs: [],
				},
				{
					key: "large-install",
					layer,
					uuid: "6b1d6a2e-3c1f-4c55-9d1e-2f3a4b5c6d7e",
					name: "large-install",
				},
			);
			expect(statSync(layer).size).toBeGreaterThan(0);
			expect(readdirSync(join(base, "images")).filter(name => name.includes(".building-")))
				.toEqual([]);
			rmSync(layer, { force: true });
		},
		900_000,
	);
});

describe.skipIf(!usable)("an agent in its microVM", () => {
	test(
		"works in a clone of its own, reads the person's git directory and never writes it",
		async () => {
			let tokens = join(base, "runs", "vm-run.tokens");
			mkdirSync(tokens, { recursive: true });
			let commit = git(repository, "rev-parse", "HEAD");
			let { code, out, err } = await run({
				kind: "build",
				command: [
					"bash",
					"-c",
					[
						"pwd",
						"git branch --show-current",
						"echo change > changed.txt && git add changed.txt && git -c user.name=a -c user.email=a@a commit -qm work && git rev-list --count HEAD",
						`(echo planted > ${repository}/.git/hooks/post-commit) 2>&1 | grep -o 'Read-only file system'`,
					].join("; "),
				],
				cwd: "/work/repo",
				env: {},
				stdin: "ignore",
				own: [tokens],
				repository: {
					source: join(repository, ".git"),
					path: "/work/repo",
					commit,
					branch: "chopin/implement-vm",
					origin: "https://github.com/octo-org/repo.git",
				},
			});
			expect({ code, err: err.replace(/^>>.*\n/gm, "") }).toEqual({ code: 0, err: "" });
			expect(out.trim().split("\n")).toEqual([
				"/work/repo",
				"chopin/implement-vm",
				"2",
				"Read-only file system",
			]);
			// Nothing of the guest's commit or files reached the person's repository.
			expect(git(repository, "rev-list", "--count", "--all")).toBe("1");
			expect(readdirSync(join(repository, ".git", "hooks")).includes("post-commit")).toBe(false);
		},
		120_000,
	);

	test(
		"a guest launch reads only its own folder: never another guest launch's, the owner's checkout or the state directory",
		async () => {
			// Two guests' launches, each with its own clone, tokens and agent state.
			let launchOf = (name: string) => {
				let guest = guestFolder(base, name);
				mkdirSync(`${guest.slot}.tokens`, { recursive: true, mode: 0o700 });
				mkdirSync(`${guest.slot}.agent`, { recursive: true, mode: 0o700 });
				writeFileSync(join(`${guest.slot}.tokens`, "github"), `ghs_${name}_token\n`);
				spawnSync("git", ["clone", "-q", "--no-checkout", repository, guest.repo]);
				return guest;
			};
			let first = launchOf("guest-a");
			let second = launchOf("guest-b");
			let launch = (guest: typeof first, script: string): Launch => ({
				kind: "build",
				command: ["bash", "-c", script],
				cwd: "/work/repo",
				env: {},
				stdin: "ignore",
				guest: true,
				own: [`${guest.slot}.tokens`, `${guest.slot}.agent`],
				agentHome: `${guest.slot}.agent`,
				repository: { source: join(guest.repo, ".git"), path: "/work/repo" },
			});
			let seen = (path: string) => `(test -e ${path} && echo seen ${path}) || echo hidden`;
			try {
				// The first writes in its own agent state.
				let kept = await run(launch(first, `echo kept by the first > ${first.slot}.agent/kept`));
				expect(kept.code).toBe(0);
				expect(readFileSync(join(`${first.slot}.agent`, "kept"), "utf8")).toBe(
					"kept by the first\n",
				);
				// The second, with the first's folder still on the host, finds none of it.
				let other = await run(launch(
					second,
					[
						`cat ${second.slot}.tokens/github`,
						"git log --oneline | wc -l",
						seen(first.folder),
						seen(`${first.slot}.tokens/github`),
						seen(`${first.slot}.agent/kept`),
						seen(repository),
						// Where its own folder is shared, the folders above it are there to hold it, and
						// hold nothing else.
						`ls -A ${join(base, "guests")}`,
						`ls -A ${base}`,
					].join("; "),
				));
				expect(other.code).toBe(0);
				expect(other.out.trim().split("\n")).toEqual([
					"ghs_guest-b_token",
					"1",
					"hidden",
					"hidden",
					"hidden",
					"hidden",
					basename(second.folder),
					"guests",
				]);
			} finally {
				rmSync(first.folder, { recursive: true, force: true });
				rmSync(second.folder, { recursive: true, force: true });
			}
		},
		180_000,
	);

	test(
		"a Planner reads the person's uncommitted files and keeps its repository on its disk between starts",
		async () => {
			let folder = join(base, "planners", "octo-org", "repo", "doc-vm");
			mkdirSync(`${folder}.tokens`, { recursive: true });
			await sandbox.makeDisk!(`${folder}.disk`);
			let planner = (script: string): Launch => ({
				kind: "planner",
				command: ["bash", "-c", script],
				cwd: "/work/repo",
				env: {},
				stdin: "ignore",
				own: [`${folder}.tokens`],
				reads: [repository],
				repository: { source: join(repository, ".git"), path: "/work/repo", dissociate: true },
				disk: `${folder}.disk`,
			});
			let first = await run(
				planner(`cat ${repository}/notes.txt; cat README.md; echo kept > state.txt`),
			);
			expect(first.code).toBe(0);
			expect(first.out).toBe("not committed\nthe repository\n");
			let second = await run(
				planner("cat state.txt; test ! -e .git/objects/info/alternates && echo own-objects"),
			);
			expect(second.out).toBe("kept\nown-objects\n");
		},
		180_000,
	);

	test(
		"a Planner's clone counts as pushed only what its source last fetched from GitHub, so a commit never pushed is in its snapshot",
		async () => {
			// A person's checkout: `pushed` is on GitHub, `local-only` only here, and HEAD is on it.
			let person = join(scratch, "person");
			mkdirSync(person);
			git(person, "init", "-q", "--bare", "-b", "main", "github.git");
			git(person, "clone", "-q", "github.git", "checkout");
			let checkout = join(person, "checkout");
			git(checkout, "commit", "-q", "--allow-empty", "-m", "base");
			git(checkout, "push", "-q", "origin", "HEAD:main");
			git(checkout, "checkout", "-q", "-b", "pushed");
			git(checkout, "commit", "-q", "--allow-empty", "-m", "pushed");
			git(checkout, "push", "-q", "origin", "pushed");
			git(checkout, "checkout", "-q", "-b", "local-only");
			git(checkout, "commit", "-q", "--allow-empty", "-m", "never pushed");
			git(checkout, "fetch", "-q");
			let folder = join(base, "planners", "octo-org", "person", "doc-refs");
			mkdirSync(`${folder}.tokens`, { recursive: true });
			await sandbox.makeDisk!(`${folder}.disk`);
			let result = await run({
				kind: "planner",
				command: [
					"bash",
					"-c",
					"git for-each-ref --format='%(refname)' refs/remotes/; git log --format=%s HEAD --not --remotes",
				],
				cwd: "/work/person",
				env: {},
				stdin: "ignore",
				own: [`${folder}.tokens`],
				reads: [checkout],
				repository: {
					source: join(checkout, ".git"),
					path: "/work/person",
					dissociate: true,
					origin: "https://github.com/octo-org/person.git",
					commit: git(checkout, "rev-parse", "HEAD"),
				},
				disk: `${folder}.disk`,
			});
			expect(result.code).toBe(0);
			let lines = result.out.trim().split("\n");
			expect(lines).toContain("refs/remotes/origin/pushed");
			expect(lines).not.toContain("refs/remotes/origin/local-only");
			expect(lines.at(-1)).toBe("never pushed");
		},
		180_000,
	);

	test(
		"a Planner's disk booted on an earlier image loses what its guest left in the image's paths, and keeps its repository",
		async () => {
			let folder = join(base, "planners", "octo-org", "repo", "doc-image");
			mkdirSync(`${folder}.tokens`, { recursive: true });
			let disk = `${folder}.disk`;
			await sandbox.makeDisk!(disk);
			let planner = (script: string): Launch => ({
				kind: "planner",
				command: ["bash", "-c", script],
				cwd: "/work/repo",
				env: {},
				stdin: "ignore",
				own: [`${folder}.tokens`],
				reads: [repository],
				repository: { source: join(repository, ".git"), path: "/work/repo", dissociate: true },
				disk,
			});
			// As a failed install leaves it: an empty folder of the guest's own in the image's paths,
			// which hides whatever a later image puts there.
			let first = await run(
				planner("mkdir -p /opt/chopin/agent/tools/leftover && echo kept > state.txt && echo made"),
			);
			expect(first.out).toBe("made\n");
			let booted = readFileSync(diskImage(disk), "utf8").trim();
			expect(booted).toMatch(/^[0-9a-f-]{36}$/);
			// The machine's image changed since.
			writeFileSync(diskImage(disk), "00000000-0000-0000-0000-000000000000\n");
			let second = await run(
				planner(
					"test ! -e /opt/chopin/agent/tools/leftover && echo cleared; cat state.txt; test -x /opt/chopin/agent/bin/bash -o -d /opt/chopin/agent/node && echo image",
				),
			);
			expect(second.out).toBe("cleared\nkept\nimage\n");
			expect(readFileSync(diskImage(disk), "utf8").trim()).toBe(booted);
		},
		180_000,
	);

	test(
		"a Planner's new disk takes on the host only what its guest writes, not ext4's tables",
		async () => {
			let folder = join(base, "planners", "octo-org", "repo", "doc-sparse");
			mkdirSync(`${folder}.tokens`, { recursive: true });
			await sandbox.makeDisk!(`${folder}.disk`);
			// ext4 zeroes its inode tables a while after a first mount unless it was told they are.
			let { code } = await run({
				kind: "build",
				command: ["bash", "-c", "sleep 40"],
				cwd: "/work/repo",
				env: {},
				stdin: "ignore",
				own: [`${folder}.tokens`],
				reads: [repository],
				repository: { source: join(repository, ".git"), path: "/work/repo", dissociate: true },
				disk: `${folder}.disk`,
			});
			expect(code).toBe(0);
			// Allocated, in MiB: the clone of a one-commit repository and ext4's own few, not 512.
			expect(statSync(`${folder}.disk`).blocks * 512 / 1024 ** 2).toBeLessThan(64);
		},
		180_000,
	);

	test(
		"a link a Planner's guest leaves in its agent state is never followed at its next start",
		async () => {
			let slot = join(base, "planners", "octo-org", "repo", "doc-links");
			let home = `${slot}.agent`;
			mkdirSync(home, { recursive: true });
			let victim = join(scratch, "victim");
			mkdirSync(victim);
			let { code } = await run({
				kind: "build",
				command: ["bash", "-c", `rm -rf ${home}/atomic; ln -s ${victim} ${home}/atomic`],
				cwd: home,
				env: {},
				stdin: "ignore",
				own: [home],
				agentHome: home,
			});
			expect(code).toBe(0);
			let store = new AgentStore(
				{ url: "postgresql://m_1@db.example.com:5432/m_1", password: "the-database-password" },
				join(scratch, "adapter"),
			);
			mkdirSync(join(scratch, "adapter"), { recursive: true });
			plannerEnvironment(true, slot, {}, store);
			expect(readdirSync(victim)).toEqual([]);
			expect(readFileSync(join(home, "atomic", "storage-password"), "utf8")).toBe(
				"the-database-password",
			);
		},
		120_000,
	);

	test(
		"a launch whose base dir is reached through a link writes its agent state where the host has it",
		async () => {
			// As on a machine whose ~/.local is a link to another disk: the launch names its paths
			// through the link, and its guest has only where they really are.
			let linked = join(scratch, "linked-state");
			symlinkSync(base, linked);
			let home = join(linked, "runs", "vm-linked.agent");
			let tokens = join(linked, "runs", "vm-linked.tokens");
			mkdirSync(tokens, { recursive: true });
			let { code, err } = await run({
				kind: "build",
				command: [
					"bash",
					"-c",
					'mkdir -p "$ATOMIC_CODING_AGENT_DIR/sessions" && echo kept > "$ATOMIC_CODING_AGENT_DIR/sessions/one" && echo copilot > "$COPILOT_HOME/state"',
				],
				cwd: home,
				env: privateAgentState(home),
				stdin: "ignore",
				own: [tokens, home],
				agentHome: home,
			});
			expect({ code, err: err.replace(/^>>.*\n/gm, "") }).toEqual({ code: 0, err: "" });
			let real = join(realpathSync(base), "runs", "vm-linked.agent");
			expect(readFileSync(join(real, "atomic", "sessions", "one"), "utf8")).toBe("kept\n");
			expect(readFileSync(join(real, "copilot", "state"), "utf8")).toBe("copilot\n");
		},
		120_000,
	);

	test(
		"boots with the machine's memory limit as it was let in, and the most vCPUs its CPU limit allows",
		async () => {
			let tokens = join(base, "runs", "vm-size.tokens");
			mkdirSync(tokens, { recursive: true });
			let size = async () => {
				let { code, out } = await run({
					kind: "build",
					command: ["bash", "-c", "grep MemTotal /proc/meminfo; nproc"],
					cwd: tokens,
					env: {},
					stdin: "ignore",
					own: [tokens],
				});
				expect(code).toBe(0);
				let [, kib] = /MemTotal:\s+(\d+) kB/.exec(out) ?? [];
				return { mib: Number(kib) / 1024, processors: out.trim().split("\n").at(-1) };
			};
			try {
				// 1 GiB of each limit is left for what running the microVM costs the host.
				pool.update({ memoryMib: 3072, cpus: 2 });
				let small = await size();
				// The guest's kernel keeps a little of it for itself.
				expect(small.mib).toBeGreaterThan(1700);
				expect(small.mib).toBeLessThanOrEqual(2048);
				expect(small.processors).toBe("2");
				// A CPU limit is at most the machine's processors: a runner with 4 boots 4 under a limit of 8.
				let most = [8, 4, 2, 1].find(count => count <= availableParallelism());
				pool.update({ memoryMib: 6144, cpus: 8 });
				let large = await size();
				expect(large.mib).toBeGreaterThan(4600);
				expect(large.mib).toBeLessThanOrEqual(5120);
				expect(large.processors).toBe(String(most));
			} finally {
				pool.update({});
			}
		},
		120_000,
	);

	test(
		"a Planner and a build boot with the vCPUs of the sizes saved for them, held to the CPU limit",
		async () => {
			let tokens = join(base, "runs", "vm-sized.tokens");
			mkdirSync(tokens, { recursive: true });
			let processors = async (kind: "planner" | "build") => {
				let { code, out } = await run({
					kind,
					command: ["bash", "-c", "nproc"],
					cwd: tokens,
					env: {},
					stdin: "ignore",
					own: [tokens],
				});
				expect(code).toBe(0);
				return out.trim();
			};
			// Medium for each Planner and Large for each build.
			let sizes = {
				planner: { processors: 2, memoryMib: 4096 },
				build: { processors: 4, memoryMib: 8192 },
			};
			try {
				pool.update({ cpus: 4, memoryMib: 10_240, ...sizes });
				expect(await processors("planner")).toBe("2");
				expect(await processors("build")).toBe("4");
				// A CPU limit of 2 holds the build's Large to 2, and leaves the Planner's Medium as it is.
				pool.update({ cpus: 2, memoryMib: 10_240, ...sizes });
				expect(await processors("build")).toBe("2");
				expect(await processors("planner")).toBe("2");
			} finally {
				pool.update({});
			}
		},
		120_000,
	);

	test(
		"reads its image's own files but can't replace them, writes where a guest writes, and finds the image's dpkg database whole",
		async () => {
			let tokens = join(base, "runs", "vm-modes.tokens");
			mkdirSync(tokens, { recursive: true });
			let r = await run({
				kind: "build",
				command: [
					"bash",
					"-c",
					[
						"stat -c '%a %n' /opt/chopin /opt/chopin/agent /opt/chopin/agent/bin /opt/chopin/agent/node /opt/chopin/agent/sys /opt/chopin/agent/ca-certificates.crt /home/agent /work",
						// Open to all only where sticky: a folder its image's install opens for its guests.
						"find /opt/chopin -perm -0002 ! -perm -1000 ! -type l",
						"touch /opt/chopin/agent/bin/x 2>/dev/null && echo bin: written || echo bin: read-only",
						"cp /dev/null /opt/chopin/agent/ca-certificates.crt 2>/dev/null && echo bundle: written || echo bundle: read-only",
						"touch /home/agent/x /work/x && echo home and work: written",
						// The guest's user can't take dpkg's lock: it audits a copy of the database.
						"mkdir /tmp/dpkg && (cp -r /var/lib/dpkg/. /tmp/dpkg/ 2>/dev/null; true)",
						"dpkg --admindir=/tmp/dpkg --audit && echo audit: clean",
					].join("; "),
				],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code: r.code, err: r.err.replace(/^>>.*\n/gm, "") }).toEqual({ code: 0, err: "" });
			expect(r.out.trim().split("\n")).toEqual([
				"755 /opt/chopin",
				"755 /opt/chopin/agent",
				"755 /opt/chopin/agent/bin",
				"755 /opt/chopin/agent/node",
				"755 /opt/chopin/agent/sys",
				"644 /opt/chopin/agent/ca-certificates.crt",
				"1777 /home/agent",
				"1777 /work",
				"bin: read-only",
				"bundle: read-only",
				"home and work: written",
				"audit: clean",
			]);
		},
		120_000,
	);

	test(
		"compiles and links C, C++ and Rust with the image's toolchain, which dpkg knows, on the layer's own glibc",
		async () => {
			let tokens = join(base, "runs", "vm-toolchain.tokens");
			mkdirSync(tokens, { recursive: true });
			let c = await run({
				kind: "build",
				command: [
					"bash",
					"-c",
					[
						'cd "$(mktemp -d)"',
						`printf '%s\\n' '#include <stdio.h>' 'int main(void) { puts("hello from c"); return 0; }' > hello.c`,
						"cc -o hello hello.c",
						"./hello",
						`printf '%s\\n' '#include <iostream>' 'int main() { std::cout << "hello from c++" << std::endl; }' > hello.cpp`,
						"c++ -o hello-cpp hello.cpp",
						"./hello-cpp",
						"make --version | head -1",
						"pkg-config --version",
						"dpkg-query -W -f '${Package} ${Version}\\n' gcc g++ libc6 libc6-dev",
					].join(" && "),
				],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code: c.code, err: c.err.replace(/^>>.*\n/gm, "") }).toEqual({ code: 0, err: "" });
			let [hello, cpp, make, pkgConfig, ...packages] = c.out.trim().split("\n");
			expect([hello, cpp, make?.split(" ").slice(0, 2).join(" ")]).toEqual([
				"hello from c",
				"hello from c++",
				"GNU Make",
			]);
			expect(pkgConfig).toMatch(/^\d+\.\d+/);
			// What it adds is in the image's dpkg status, and its libc6-dev is the layer's libc6's.
			let glibc = TOOLCHAIN_PACKAGES.find(item => item.name === "libc6-dev")!.version;
			expect(packages.toSorted()).toEqual([
				`g++ ${TOOLCHAIN_PACKAGES.find(item => item.name === "g++")!.version}`,
				`gcc ${TOOLCHAIN_PACKAGES.find(item => item.name === "gcc")!.version}`,
				`libc6 ${glibc}`,
				`libc6-dev ${glibc}`,
			]);
			// rustc links with cc, which the image's toolchain is.
			let rust = await run({
				kind: "build",
				command: ["hello-rust"],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code: rust.code, out: rust.out }).toEqual({ code: 0, out: "hello from rust\n" });
		},
		120_000,
	);

	test.skipIf("reason" in cap)(
		"runs in the pool's one cgroup, OpenVMM and all, held to the machine's memory limit",
		async () => {
			let procs = !("reason" in cap) && cap.join ? cap.join.procs : "";
			let agents = procs.replace(/\/cgroup\.procs$/, "");
			let tokens = join(base, "runs", "vm-pool.tokens");
			mkdirSync(tokens, { recursive: true });
			try {
				pool.update({ memoryMib: 4096, cpus: 1 });
				expect(readFileSync(join(agents, "memory.max"), "utf8").trim()).toBe(String(4 * 1024 ** 3));
				expect(readFileSync(join(agents, "cpu.max"), "utf8").trim()).toBe("100000 100000");
				let child = sandbox.spawn({
					kind: "build",
					command: ["bash", "-c", "echo up; read line"],
					cwd: tokens,
					env: {},
					stdin: "pipe",
					own: [tokens],
				});
				let up = new Promise(resolve => child.stdout.once("data", resolve));
				let closed = new Promise(resolve => child.once("close", resolve));
				await up;
				// nvx, and the OpenVMM it started, and nothing else of chopin's.
				let members = readFileSync(procs, "utf8").trim().split("\n").filter(Boolean);
				expect(members).toContain(String(child.pid));
				expect(members.length).toBeGreaterThanOrEqual(2);
				expect(Number(readFileSync(join(agents, "memory.current"), "utf8"))).toBeGreaterThan(
					50 * 1024 ** 2,
				);
				expect(readFileSync("/proc/self/cgroup", "utf8")).toContain("/connector");
				child.stdin!.end("done\n");
				await closed;
				expect(readFileSync(procs, "utf8").trim()).toBe("");
			} finally {
				pool.update({});
			}
		},
		120_000,
	);

	test.skipIf("reason" in cap)(
		"an agent that fills its memory under the least memory limit isn't stopped by the limit",
		async () => {
			if ("reason" in cap || !cap.join) return;
			let agents = cap.join.procs.replace(/\/cgroup\.procs$/, "");
			let tokens = join(base, "runs", "vm-fill.tokens");
			mkdirSync(tokens, { recursive: true });
			let kills = () =>
				Number(
					/^oom_kill (\d+)$/m.exec(readFileSync(join(agents, "memory.events"), "utf8"))?.[1] ?? 0,
				);
			// Every page the guest can allocate, beside its kernel's, touched and held until told.
			let fill = [
				"const fs = require('node:fs');",
				"const kib = Number(/MemAvailable:\\s+(\\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]);",
				"const held = [];",
				"for (let left = kib * 1024 - (48 << 20); left > 0; left -= 16 << 20) {",
				"held.push(Buffer.alloc(16 << 20, 1)); }",
				"console.log('filled', held.length * 16);",
				"process.stdin.once('data', () => process.exit(0));",
			].join(" ");
			try {
				pool.update({ memoryMib: 2048 });
				expect(readFileSync(join(agents, "memory.max"), "utf8").trim()).toBe(String(2 * 1024 ** 3));
				let before = kills();
				let child = sandbox.spawn({
					kind: "build",
					command: ["bash", "-c", 'exec node -e "$1"', "fill", fill],
					cwd: tokens,
					env: {},
					stdin: "pipe",
					own: [tokens],
				});
				let out = "";
				let err = "";
				child.stderr.on("data", chunk => err += chunk);
				let filled = new Promise<void>(resolve =>
					child.stdout.on("data", chunk => {
						out += chunk;
						if (out.includes("\n")) resolve();
					})
				);
				let closed = new Promise<number | null>(resolve => child.once("close", resolve));
				await Promise.race([filled, closed]);
				expect(out).toMatch(/^filled \d+/);
				// The host holds every page its 1 GiB guest touched, in the pool, beside OpenVMM's own.
				expect(cap.used()).toBeGreaterThan(0.9 * 1024 ** 3);
				expect(cap.used()).toBeLessThan(2 * 1024 ** 3);
				child.stdin!.end("done\n");
				expect([await closed, err]).toEqual([0, ""]);
				expect(kills()).toBe(before);
			} finally {
				pool.update({});
			}
		},
		180_000,
	);

	test(
		"a command named by a host path that is gone runs its image's program by its name",
		async () => {
			// As the agent `chopin connect` found installed on the host, and saved by its path, once it
			// was removed from the host.
			let gone = join(scratch, "uninstalled", "bin", "bash");
			mkdirSync(join(scratch, "uninstalled", "bin"), { recursive: true });
			writeFileSync(gone, "#!/bin/sh\necho the host's\n", { mode: 0o755 });
			rmSync(join(scratch, "uninstalled"), { recursive: true, force: true });
			let tokens = join(base, "runs", "vm-gone.tokens");
			mkdirSync(tokens, { recursive: true });
			let { code, out } = await run({
				kind: "build",
				command: [gone, "-c", "echo ran in the image"],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code, out }).toEqual({ code: 0, out: "ran in the image\n" });
		},
		120_000,
	);

	test(
		"an image's install reads its folder from the host, which no agent's guest has",
		async () => {
			let cwd = mkdtempSync(join(scratch, "cwd-"));
			let installed = await run({
				kind: "build",
				command: ["from-tool"],
				cwd,
				env: {},
				stdin: "ignore",
			});
			expect(installed).toMatchObject({ code: 0, out: "installed from the host folder\n" });
			let agent = await run({
				kind: "build",
				command: ["bash", "-c", `test -e ${INSTALL_FROM} && echo there || echo absent`],
				cwd,
				env: {},
				stdin: "ignore",
			});
			expect(agent.out).toBe("absent\n");
		},
		60_000,
	);

	test("reaches Chopin through the proxy and nothing else", async () => {
		let tokens = join(base, "runs", "vm-net.tokens");
		mkdirSync(tokens, { recursive: true });
		let get = (host: string, port: number | undefined, fd: number) =>
			`exec ${fd}<>/dev/tcp/10.0.0.1/$P; printf 'GET http://${host}:${port}/ HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n' >&${fd}; timeout 5 tail -1 <&${fd}`;
		let { code, out } = await run({
			kind: "build",
			command: [
				"bash",
				"-c",
				[
					'P="${HTTP_PROXY##*:}"',
					`timeout 3 bash -c 'exec 3<>/dev/tcp/10.0.0.1/${chopin.port}' 2>/dev/null && echo direct || echo no-direct`,
					get("host.chopin.internal", chopin.port, 4),
					get("host.chopin.internal", other.port, 5),
					// The guest's loopback is its own: the proxy never takes it to the host's.
					"echo",
					get("127.0.0.1", chopin.port, 6),
					"echo; getent hosts github.com >/dev/null && echo dns || echo no-dns",
				].join("; "),
			],
			cwd: tokens,
			env: {},
			stdin: "ignore",
			own: [tokens],
		});
		expect(code).toBe(0);
		expect(out).toContain("no-direct");
		expect(out.match(/^chopin$/gm)).toEqual(["chopin"]);
		expect(out).not.toContain("other\n");
		expect(out).toContain(`127.0.0.1:${chopin.port} is the microVM's own loopback`);
		expect(out).toContain("no-dns");
	}, 120_000);

	test(
		"a server on the guest's own loopback answers it there, while the host's is reached by its name in the guest, the AI relay's among them",
		async () => {
			let tokens = join(base, "runs", "vm-loopback.tokens");
			mkdirSync(tokens, { recursive: true });
			let relayed = sandbox.aiRelay!.open("chopin_launch_vm", [{
				provider: "openai",
				baseUrl: `http://127.0.0.1:${chopin.port}/api/v1/ai/openai/v1`,
				placeholder: "chopin_ai_openai",
				keyVariable: "OPENAI_API_KEY",
			}]);
			// A service on this machine's loopback that isn't HTTP, as the machine's database is: allowed
			// as main.ts allows the database, and reached as its adapter does, by a CONNECT tunnel.
			let database = createServer(socket =>
				socket.once("data", data => socket.end(`database:${data}`))
			)
				.listen(0, "127.0.0.1");
			await once(database, "listening");
			let databasePort = (database.address() as AddressInfo).port;
			sandbox.allow!(`127.0.0.1:${databasePort}`);
			try {
				let script = [
					'const server = require("node:http").createServer((_, answer) => answer.end("guest\\n"));',
					'server.listen(0, "::", async () => {',
					"  const port = server.address().port;",
					'  const run = require("node:util").promisify(require("node:child_process").execFile);',
					"  const read = async url => { try { const answer = await fetch(url, { signal: AbortSignal.timeout(20000) }); return `${answer.status} ${(await answer.text()).trim()}`; } catch (error) { return `failed ${error.cause?.code ?? error}`; } };",
					"  console.log(`own ${await read(`http://127.0.0.1:${port}/`)}`);",
					"  console.log(`own-name ${await read(`http://localhost:${port}/`)}`);",
					"  console.log(`own-six ${await read(`http://[::1]:${port}/`)}`);",
					'  console.log(`own-curl ${(await run("curl", ["-s", "-m", "20", `http://127.0.0.1:${port}/`])).stdout.trim()}`);',
					'  console.log(`own-curl-six ${(await run("curl", ["-s", "-m", "20", `http://[::1]:${port}/`])).stdout.trim()}`);',
					"  console.log(`chopin ${await read(process.env.CHOPIN_URL)}`);",
					"  console.log(`relay ${await read(`${process.env.OPENAI_BASE_URL}/models`)}`);",
					"  const proxy = new URL(process.env.HTTP_PROXY);",
					'  const tunnel = require("node:net").connect(Number(proxy.port), proxy.hostname);',
					'  let said = "", sent = false;',
					'  tunnel.on("data", chunk => { said += chunk; if (!sent && said.includes("\\r\\n\\r\\n")) { sent = true; tunnel.write("ping"); } });',
					"  tunnel.write(`CONNECT host.chopin.internal:${process.env.DATABASE_PORT} HTTP/1.1\\r\\n\\r\\n`);",
					'  await new Promise(done => tunnel.on("close", done));',
					'  console.log(`database ${said.split("\\r\\n\\r\\n").pop()}`);',
					"  process.exit(0);",
					"});",
				].join("\n");
				let { code, out, err } = await run({
					kind: "build",
					command: ["bash", "-c", `exec node -e '${script.replaceAll("'", "'\\''")}'`],
					cwd: tokens,
					env: {
						CHOPIN_URL: `http://127.0.0.1:${chopin.port}`,
						OPENAI_BASE_URL: relayed.baseUrls.openai!,
						DATABASE_PORT: String(databasePort),
					},
					stdin: "ignore",
					own: [tokens],
				});
				expect(code, err).toBe(0);
				expect(out).toContain("own 200 guest\n");
				expect(out).toContain("own-name 200 guest\n");
				expect(out).toContain("own-six 200 guest\n");
				expect(out).toContain("own-curl guest\n");
				expect(out).toContain("own-curl-six guest\n");
				expect(out).toContain("chopin 200 chopin\n");
				expect(out).toContain("relay 200 chopin\n");
				expect(out).toContain("database database:ping\n");
				expect(relayed.baseUrls.openai).toStartWith("http://host.chopin.internal:");
			} finally {
				relayed.close();
				database.close();
			}
		},
		120_000,
	);

	test(
		"a run's MCP bridge runs on its image's Node and reaches Chopin's tools for the run through the proxy",
		async () => {
			let tokens = join(base, "runs", "vm-bridge.tokens");
			mkdirSync(tokens, { recursive: true });
			let lines = [
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "t", version: "1" },
					},
				},
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			].map(line => JSON.stringify(line)).join("\n");
			let bridge = sandbox.bridge;
			let { code, out } = await run({
				kind: "build",
				command: [
					"bash",
					"-c",
					`(printf '%s\\n' '${lines}'; sleep 8) | timeout 20 ${bridge.command} ${
						bridge.args.join(" ")
					}`,
				],
				cwd: tokens,
				env: {
					CHOPIN_BRIDGE_ORIGIN: `http://127.0.0.1:${chopin.port}`,
					CHOPIN_BRIDGE_TOKEN: "chopin_r_run",
				},
				stdin: "ignore",
				own: [tokens],
			});
			let listed = out.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(answer =>
				answer.id === 2
			);
			expect(listed?.result?.tools?.map((tool: { name: string }) => tool.name), out).toEqual([
				"read_investigation",
				"upload_investigation_image",
			]);
			expect(code === 0 || code === 124).toBe(true);
		},
		120_000,
	);

	test("a server the agent left running ends with its microVM", async () => {
		let tokens = join(base, "runs", "vm-orphan.tokens");
		// A duration no other process on the host sleeps for.
		let marker = `${600 + Math.floor(Math.random() * 1000)}.${process.pid}`;
		mkdirSync(tokens, { recursive: true });
		let { code } = await run({
			kind: "build",
			command: ["bash", "-c", `setsid sleep ${marker} >/dev/null 2>&1 < /dev/null & echo started`],
			cwd: tokens,
			env: {},
			stdin: "ignore",
			own: [tokens],
		});
		expect(code).toBe(0);
		// Nothing of the guest is left on the host: no sleep, no OpenVMM, no record.
		let left = spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).stdout.trim();
		expect(left).toBe("");
		expect(readdirSync(join(base, "nvx", "launches"))).toEqual([]);
	}, 120_000);

	test(
		"ending a launch ends its microVM, OpenVMM included, and leaves nothing of nvx's",
		async () => {
			let tokens = join(base, "runs", "vm-end.tokens");
			mkdirSync(tokens, { recursive: true });
			let child = sandbox.spawn({
				kind: "build",
				command: ["bash", "-c", "echo up; sleep 600"],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			let closed = new Promise(resolve => child.once("close", resolve));
			let up = await new Promise<string>(resolve =>
				child.stdout.once("data", chunk => resolve(String(chunk)))
			);
			// The guest's first words are the workload's own: nothing of nvx's or of the launcher's.
			expect(up).toBe("up\n");
			let launches = join(base, "nvx", "launches");
			let [name] = readdirSync(launches);
			let { run } = JSON.parse(readFileSync(join(launches, name!, "launch.json"), "utf8"));
			// nvx keeps a folder in the temporary directory, which it leaves when ended by force.
			expect(readdirSync(run)).toContain("openvmm.log");
			let group = child.pid!;
			let members = () =>
				spawnSync("ps", ["-o", "pid=", "-g", String(group)], { encoding: "utf8" }).stdout.trim();
			expect(members()).not.toBe("");
			let ended = Date.now();
			process.kill(-group, "SIGKILL");
			while (members() && Date.now() - ended < 5_000) await Bun.sleep(100);
			expect(members()).toBe("");
			await closed;
			expect(existsSync(run)).toBe(false);
			expect(readdirSync(launches)).toEqual([]);
		},
		120_000,
	);

	test.skipIf(!strace)(
		"a microVM OpenVMM couldn't start for io_uring starts again, and its workload runs once",
		async () => {
			let tokens = join(base, "runs", "vm-again.tokens");
			mkdirSync(tokens, { recursive: true });
			let runs = join(base, "runs", "vm-again.agent");
			retried = [];
			failing = 1;
			let child = sandbox.spawn({
				kind: "build",
				command: ["bash", "-c", `echo ran >> ${runs}/runs; read line; echo "read $line"`],
				cwd: runs,
				env: {},
				stdin: "pipe",
				own: [tokens, runs],
				agentHome: runs,
			});
			// Written before the microVM started: the workload that starts reads it, once.
			child.stdin!.end("hello\n");
			let out = "";
			let err = "";
			child.stdout.on("data", chunk => out += chunk);
			child.stderr.on("data", chunk => err += chunk);
			let code = await new Promise(resolve => child.once("close", resolve));
			expect({ code, out, err }).toEqual({ code: 0, out: "read hello\n", err: "" });
			expect(readFileSync(join(runs, "runs"), "utf8")).toBe("ran\n");
			expect(retried).toEqual([
				"A microVM didn't start (OpenVMM: failed to set up io-uring), so chopin starts it again (2 of 3).",
			]);
			expect(readdirSync(join(base, "nvx", "launches"))).toEqual([]);
		},
		120_000,
	);

	test.skipIf(!strace)(
		"a microVM that never starts says why with the end of OpenVMM's log",
		async () => {
			let tokens = join(base, "runs", "vm-never.tokens");
			mkdirSync(tokens, { recursive: true });
			failing = 3;
			let { code, out, err } = await run({
				kind: "build",
				command: ["bash", "-c", "echo ran"],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code, out }).toEqual({ code: 1, out: "" });
			expect(err).toStartWith(
				"The microVM didn't start after 3 tries: fatal error: failed to launch vm worker / ",
			);
			expect(err).toContain(
				"4: failed to set up io-uring / 5: Cannot allocate memory (os error 12) (nvx: error[exited]: OpenVMM exited during startup: vmm-failure status 1)",
			);
			expect(failing).toBe(0);
		},
		120_000,
	);

	test.skipIf(!strace)(
		"a microVM whose user may not open /dev/kvm says this machine can't run microVMs, and tells the connector",
		async () => {
			let tokens = join(base, "runs", "vm-denied.tokens");
			mkdirSync(tokens, { recursive: true });
			unsupported = [];
			retried = [];
			denying = true;
			let { code, out, err } = await run({
				kind: "build",
				command: ["bash", "-c", "echo ran"],
				cwd: tokens,
				env: {},
				stdin: "ignore",
				own: [tokens],
			});
			expect({ code, out }).toEqual({ code: 1, out: "" });
			// The words depend on whether this user joined the kvm group since this login began.
			expect(err).toStartWith(UNSUPPORTED_LEAD);
			expect(err).toContain("/dev/kvm");
			expect(err).toContain("Fix: ");
			expect(err).toEndWith(
				"(OpenVMM: failed to open file `/dev/kvm`: Permission denied (os error 13))\n",
			);
			expect(unsupported).toHaveLength(1);
			expect(unsupported[0]!.reason).toContain("/dev/kvm");
			// Never started again: it isn't the load's failure.
			expect(retried).toEqual([]);
		},
		120_000,
	);

	test("the guest's environment comes from its file and never a command line", async () => {
		let tokens = join(base, "runs", "vm-env.tokens");
		mkdirSync(tokens, { recursive: true });
		let secret = `canary-${Math.random().toString(36).slice(2)}`;
		let child = sandbox.spawn({
			kind: "build",
			command: ["bash", "-c", "echo $CHOPIN_TEST_SECRET; sleep 2"],
			cwd: tokens,
			env: { CHOPIN_TEST_SECRET: secret },
			stdin: "ignore",
			own: [tokens],
		});
		let out = "";
		child.stdout.on("data", chunk => out += chunk);
		await Bun.sleep(1_000);
		let lines = spawnSync("ps", ["-eo", "args"], { encoding: "utf8" }).stdout;
		expect(lines).not.toContain(secret);
		await new Promise(resolve => child.once("close", resolve));
		expect(out.trim()).toBe(secret);
		expect(readFileSync("/proc/self/status", "utf8")).toBeTruthy();
	}, 120_000);
});

describe.skipIf(!usable)("chopin connect with a Planner command", () => {
	test(
		"builds the one image its agent and Planner share before it says Connected, and the Planner then starts with no build",
		async () => {
			let state = join(scratch, "connect-state");
			mkdirSync(state, { mode: 0o700 });
			// The packages every image is made from, which the images above were built from, kept as a
			// machine that built one before keeps them: this build fetches nothing from the archive again.
			mkdirSync(join(state, "images"), { mode: 0o700 });
			cpSync(join(base, "images", "cache"), join(state, "images", "cache"), { recursive: true });
			/** What `images/` held when Chopin first heard of the machine. */
			let atConnection: string[] | undefined;
			let interrupted = false;
			let fake = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					let path = new URL(request.url).pathname;
					if (path === "/api/connector/connections") {
						atConnection ??= readdirSync(join(state, "images")).filter(name =>
							name !== "cache" && name !== "leases"
						);
						return Response.json({ token: "connection" });
					}
					if (path !== "/connector/mcp") return new Response(null, { status: 404 });
					let server = new Server({ name: "fake-chopin", version: "1" }, {
						capabilities: { tools: {} },
					});
					server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
					server.setRequestHandler(CallToolRequestSchema, async call => {
						if (call.params.name === "wait_for_work") {
							if (!interrupted) {
								interrupted = true;
								connector.kill("SIGINT");
							}
							await Bun.sleep(500);
						}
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
			let url = `http://127.0.0.1:${fake.port}`;
			writeFileSync(
				join(state, "machine.json"),
				JSON.stringify({
					servers: { [url]: { token: `chopin_m_${"M".repeat(43)}`, label: "vm" } },
				}),
			);
			let started = Date.now();
			let connector = Bun.spawn([
				process.execPath,
				"--no-env-file",
				join(import.meta.dir, "main.ts"),
				"connect",
				"--install",
				"true",
				"--planner-command",
				"git --version",
				"--planner-install",
				"true",
				"--no-planner-spare",
				"--",
				"node",
				"--version",
			], {
				cwd: scratch,
				env: { ...process.env, CHOPIN_HOME: state, CHOPIN_URL: url },
				stdout: "pipe",
				stderr: "pipe",
			});
			let [stdout, stderr] = await Promise.all([
				new Response(connector.stdout).text(),
				new Response(connector.stderr).text(),
				connector.exited,
			]);
			fake.stop(true);
			let connected = Date.now() - started;
			let lines = stdout.split("\n");
			let building = lines.filter(line => line.startsWith("… Building"));
			expect(building, `${stdout}${stderr}`).toEqual([
				"… Building one image for node and the Planner (git), whose installs are the same, for "
				+ "their microVMs (a minute or two, once, so the first document's Planner starts at once).",
			]);
			// A connect that stopped before it connected fails here with what it said, a build's failure
			// included.
			expect(lines, `${stdout}${stderr}`).toContain("✓ Connected.");
			expect(lines.indexOf(building[0]!)).toBeLessThan(lines.indexOf("✓ Connected."));
			// Chopin heard of the machine once its one image was there, checked for both programs.
			let layer = atConnection!.find(name => name.endsWith(".erofs"))!;
			let key = layer.split(".")[0]!;
			expect(atConnection!.sort()).toEqual([layer, `${key}.json`]);
			let record = JSON.parse(readFileSync(join(state, "images", `${key}.json`), "utf8"));
			expect({ layer: record.layer, programs: record.programs }).toEqual({
				layer,
				programs: ["node", "git"],
			});

			// The service starts on what connect saved, finds the image, and the Planner starts in it.
			let settings = (await readConfig(state)).connect!;
			let said = "";
			let opening = Date.now();
			let machine = await openMachineSandbox({
				directory: state,
				server: url,
				recipes: machineRecipes({
					command: settings.command,
					plannerCommand: settings.plannerCommand,
					install: settings.install!,
					plannerInstall: settings.plannerInstall!,
				}),
				output: createOutput({ write: text => said += text }, { write: text => said += text }),
			});
			let opened = Date.now() - opening;
			try {
				// A folder of the launch's own, as a Planner's are: never one that holds the state directory.
				let folder = join(state, "planner-check");
				mkdirSync(folder);
				let launching = Date.now();
				let child = machine.spawn({
					kind: "build",
					command: settings.plannerCommand,
					cwd: folder,
					env: {},
					stdin: "ignore",
				});
				let out = "";
				child.stdout.on("data", chunk => out += chunk);
				let code = await new Promise(resolve => child.once("close", resolve));
				let launched = Date.now() - launching;
				expect({ code, out: out.trim().split(" ").slice(0, 2).join(" ") }).toEqual({
					code: 0,
					out: "git version",
				});
				expect(said).not.toContain("Building");
				console.log(
					`connect to Connected (one build): ${connected} ms; the service's start with the image `
						+ `built: ${opened} ms; the Planner's microVM to its exit: ${launched} ms`,
				);
			} finally {
				await machine.close();
			}
		},
		600_000,
	);
});

/**
 * A Planner backend in its microVM that takes spare mode, written for Node in the image: started as
 * a spare it notes what it was started with and a name of its own, prints the ready line and, when
 * its stdin hands it a document, reads its Planner credential from its file and tells the fake
 * Chopin, through the proxy, what it saw; started cold it tells it at once.
 */
const SPARE_BACKEND = `
const fs = require("node:fs");
const { dirname } = require("node:path");
const { execFileSync } = require("node:child_process");
const me = require("node:crypto").randomUUID();
const tell = body => fetch(process.env.CHOPIN_URL + "/attached", { method: "POST", body: JSON.stringify({ me, ...body }) });
const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.env.CHOPIN_WORKTREE }).toString().trim();
if (process.env.CHOPIN_PLANNER_SPARE === "1" && !process.env.CHOPIN_DOCUMENT) {
	const started = { document: process.env.CHOPIN_DOCUMENT ?? null, token: process.env.CHOPIN_PLANNER_TOKEN ?? null,
		tokens: fs.readdirSync(dirname(process.env.CHOPIN_PLANNER_TOKEN_FILE)) };
	process.stdout.write('chopin-planner-spare: ready {"protocol":1}\\n');
	require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
		const message = JSON.parse(line);
		if (message.type !== "assign") return;
		const token = fs.readFileSync(process.env.CHOPIN_PLANNER_TOKEN_FILE, "utf8").trim().split("\\n")[0];
		void tell({ how: "spare", document: message.document, token, started, head: head() });
	});
} else {
	void tell({ how: "cold", document: process.env.CHOPIN_DOCUMENT, token: process.env.CHOPIN_PLANNER_TOKEN, head: head() });
}
setInterval(() => {}, 1000);
`;

/**
 * A machine with a clone of a repository of its own and no checkout, and a fake Chopin that hands a
 * Planner credential for any document of it and hears each backend say it attached.
 */
async function spareMachine(gate?: LaunchGate) {
	let name = `octo-org/spare-${Math.random().toString(36).slice(2, 8)}`;
	// The machine's clone of a repository it has no checkout of, as `chopin connect` makes one.
	let clone = clonePath(base, name);
	mkdirSync(clone, { recursive: true });
	git(clone, "init", "-q", "-b", "main");
	git(clone, "remote", "add", "origin", `https://github.com/${name}.git`);
	writeFileSync(join(clone, "README.md"), "the clone\n");
	git(clone, "add", ".");
	git(clone, "commit", "-qm", "initial");
	let commit = git(clone, "rev-parse", "HEAD");
	let attached: Array<Record<string, any> & { at: number }> = [];
	let states: SpareState[] = [];
	let fake = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/attached") {
				attached.push({ ...await request.json() as Record<string, any>, at: Date.now() });
				return new Response("ok");
			}
			let answered = await answerTokens(request);
			if (answered) return answered;
			if (path === "/api/connector/planner") {
				let { document } = await request.json() as { document: string };
				return Response.json({
					token: `chopin_p_${document.padEnd(43, "P")}`,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: document, repository: name },
				});
			}
			return Response.json({});
		},
	});
	sandbox.allow?.(`127.0.0.1:${fake.port}`);
	let url = `http://127.0.0.1:${fake.port}`;
	let quiet = { write: () => true };
	let output = createOutput(quiet, quiet, {});
	let abort = new AbortController();
	let command = ["bash", "-c", `exec node -e '${SPARE_BACKEND.replaceAll("'", "'\\''")}'`];
	let spares = plannerSpares({
		url,
		command,
		registered: {},
		directory: base,
		output,
		signal: abort.signal,
		sandbox,
		replaceMs: 200,
		...(gate ? { gate } : {}),
		states: {
			record(next) {
				states = next;
				return Promise.resolve();
			},
		},
	});
	let resolved = { root: realpathSync(clone), env: {} };
	let serve = (documents: string[]) =>
		servePlanners({
			url,
			machine: `chopin_m_${"M".repeat(43)}`,
			documents,
			command,
			checkouts: {
				registered: {},
				resolve: async () => resolved,
				serially: (_repository, action) => action(),
				guest: () => Promise.reject(new Error("No guest launches here.")),
			},
			directory: base,
			output,
			signal: abort.signal,
			sandbox,
			spares,
			...(gate ? { gate } : {}),
		});
	let until = async (condition: () => boolean, ms: number) => {
		for (let deadline = Date.now() + ms; !condition(); await Bun.sleep(20)) {
			if (Date.now() > deadline) throw new Error("timed out");
		}
	};
	return {
		name,
		commit,
		attached,
		states: () => states,
		spares,
		serve,
		until,
		abort,
		async [Symbol.asyncDispose]() {
			abort.abort();
			await spares.stop();
			fake.stop(true);
			rmSync(join(base, "planners", ...name.split("/")), { recursive: true, force: true });
			rmSync(clone, { recursive: true, force: true });
		},
	};
}

describe.skipIf(!usable)("spare Planners in microVMs", () => {
	test(
		"a repository the machine cloned keeps a spare in a microVM of its own, which holds nothing of a document until one is handed to it and attaches it sooner than a cold start",
		async () => {
			await using it = await spareMachine();
			// The first document of the repository starts cold: no Planner ran in it here yet.
			let asked = Date.now();
			let first = it.serve(["D_cold"]);
			await it.until(() => it.attached.some(entry => entry.document === "D_cold"), 120_000);
			let cold = it.attached.find(entry => entry.document === "D_cold")!;
			expect(cold).toMatchObject({ how: "cold", head: it.commit });
			let coldMs = cold.at - asked;

			// Its repository keeps a spare from then on: a microVM booted on a disk of its own, its
			// backend waiting, with no document, no credential and an empty token folder.
			let ready = Date.now();
			await it.until(() => it.states().some(state => state.state === "ready"), 120_000);
			let second = Date.now();
			let next = it.serve(["D_new"]);
			await it.until(() => it.attached.some(entry => entry.document === "D_new"), 120_000);
			let warm = it.attached.find(entry => entry.document === "D_new")!;
			let spareMs = warm.at - second;
			expect(warm).toMatchObject({
				how: "spare",
				token: `chopin_p_${"D_new".padEnd(43, "P")}`,
				head: it.commit,
				started: { document: null, token: null, tokens: [] },
			});
			console.log(
				`A new document's Planner attached ${coldMs} ms after it was asked for, cold; `
					+ `${spareMs} ms on the repository's spare (ready ${
						second - ready
					} ms after the cold one attached)`,
			);
			expect(spareMs).toBeLessThan(coldMs);
			it.abort.abort();
			await Promise.all([first, next]);
		},
		300_000,
	);

	test(
		"five new documents of one repository at once all attach, the spare going to one of them and the rest booting cold through the gate, none handed a spare twice",
		async () => {
			let gate = launchGate(3);
			await using it = await spareMachine(gate);
			it.spares.served(it.name);
			await it.until(() => it.states().some(state => state.state === "ready"), 120_000);
			let documents = ["D_1", "D_2", "D_3", "D_4", "D_5"];
			let asked = Date.now();
			let serving = it.serve(documents);
			await it.until(() => it.attached.length >= documents.length, 180_000);
			let times = documents.map(document => {
				let entry = it.attached.find(each => each.document === document)!;
				return { document, how: entry.how, ms: entry.at - asked };
			});
			console.log(
				`Five new documents at once, each until its Planner attached: ${
					times.map(each => `${each.document} ${each.how} ${each.ms} ms`).join(", ")
				}`,
			);
			// Each document attached once, from a backend of its own.
			expect(it.attached.map(entry => entry.document).sort()).toEqual(documents);
			expect(new Set(it.attached.map(entry => entry.me)).size).toBe(documents.length);
			// The ready spare went to one; the rest started cold.
			expect(times.filter(each => each.how === "spare")).toHaveLength(1);
			expect(it.attached.every(entry => entry.head === it.commit)).toBe(true);
			expect(gate.counts().documents).toBe(0);
			it.abort.abort();
			await serving;
		},
		300_000,
	);
});
