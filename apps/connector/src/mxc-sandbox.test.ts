import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	chmodSync,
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
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { type ChildProcess, spawnSync } from "node:child_process";
import { signalProcessGroup } from "./processes";
import {
	createMxcSandbox,
	ensurePrivateScratch,
	inWork,
	linkHops,
	mxcApparmorFix,
	mxcLinuxSupport,
	type MxcRequest,
	mxcRequest,
	NESTED_USERNS_PROBE,
	type SnapshotShareFacts,
	snapshotShares,
	startLxcExec,
} from "./mxc-sandbox";
import { openMachineSandbox } from "./machine-sandbox";
import { GUEST_WORK, type VmSpec } from "./launch-spec";
import { createOutput } from "./output";
import { type PoolCap, resourcePool } from "./resources";
import { machineReport, MachineUnsupported, SandboxRefused } from "./sandbox";
import { systemLxcExec } from "./windows-mxc";

let scratch = mkdtempSync(join(tmpdir(), "chopin-mxc-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function spec(over: Partial<VmSpec> = {}): VmSpec {
	return {
		shares: [
			{ host: "/base/guests/l1/launch", guest: "/base/guests/l1/launch", mode: "rw" },
			{ host: "/base/guests/l1/launch.tokens", guest: "/base/guests/l1/launch.tokens", mode: "ro" },
			{ host: "/src/app", guest: "/src/app", mode: "ro", denied: ["/src/app/.env"] },
		],
		environment: {
			HOME: "/base/guests/l1/launch.agent",
			HTTPS_PROXY: "http://10.0.0.1:1234",
			no_proxy: "localhost",
			NODE_USE_ENV_PROXY: "1",
			GIT_CONFIG_COUNT: "1",
		},
		command: ["/bin/sh", "-c", "echo 'it''s'", "chopin-launch", "atomic-acp"],
		cwd: "/base/guests/l1/launch/app",
		...over,
	};
}

describe("what lxc-exec is asked to run", () => {
	test("each share where the host has it, read-only or writable, its hidden paths denied, and only the proxy out", () => {
		let request = mxcRequest(spec(), "http://127.0.0.1:4321", ["/base/mxc/tools/k1"]);
		expect(request.containment).toBe("bubblewrap");
		expect(request.filesystem).toEqual({
			readwritePaths: ["/base/guests/l1/launch"],
			readonlyPaths: ["/base/guests/l1/launch.tokens", "/src/app", "/base/mxc/tools/k1"],
			deniedPaths: ["/src/app/.env"],
		});
		expect(request.network).toEqual({
			egress: { default: "deny" },
			ingress: { default: "deny", hostLoopback: "deny" },
		});
		expect(request.runtimeConfig).toEqual({ networkProxy: "http://127.0.0.1:4321" });
	});

	test("lxc-exec names its own relay as the proxy, and the command is one shell line of the spec's words", () => {
		let request = mxcRequest(spec(), "http://127.0.0.1:4321");
		expect(request.process.env).toEqual([
			"HOME=/base/guests/l1/launch.agent",
			"GIT_CONFIG_COUNT=1",
			"NODE_USE_ENV_PROXY=1",
		]);
		// A shell reads the line back into the spec's words, a quote in one among them.
		let words = spawnSync("sh", [
			"-c",
			'eval "set -- $1"; printf "%s\\0" "$@"',
			"sh",
			request.process.commandLine,
		], {
			encoding: "utf8",
		}).stdout.split("\0").slice(0, -1);
		expect(words).toEqual(["/bin/sh", "-c", "echo 'it''s'", "chopin-launch", "atomic-acp"]);
		expect(request.process.cwd).toBe("/base/guests/l1/launch/app");
	});
});

test.skipIf(process.platform === "win32")(
	"a launch's repositories are where callers name them, through a link in its sandbox to a folder of its own",
	() => {
		let work = mkdtempSync(join(scratch, "work-"));
		let command = inWork(
			["sh", "-c", 'echo made > "$1/app"; readlink "$1"', "sh", GUEST_WORK],
			work,
		);
		// Run where the link can be made, in place of the sandbox's own root: the folder gets the file.
		let link = join(mkdtempSync(join(scratch, "root-")), "work");
		let here = command.map(word => word === GUEST_WORK ? link : word);
		let ran = spawnSync(here[0]!, here.slice(1), { encoding: "utf8" });
		expect({ status: ran.status, stdout: ran.stdout.trim() }).toEqual({ status: 0, stdout: work });
		expect(readFileSync(join(work, "app"), "utf8")).toBe("made\n");
	},
);

test("snapshotShares requires root-owned exports ancestors and private 0700 work and home mounts owned by the connector user", () => {
	type Entry = { uid: number; mode: number; dev: number; dir?: boolean };
	let base = (
		overrides: Record<string, Partial<Entry>> = {},
		real = "/srv/snapshots/exports",
	): SnapshotShareFacts => {
		let entries: Record<string, Entry> = {
			"/": { uid: 0, mode: 0o755, dev: 1 },
			"/srv": { uid: 0, mode: 0o755, dev: 1 },
			"/srv/snapshots": { uid: 0, mode: 0o755, dev: 1 },
			"/srv/snapshots/exports": { uid: 0, mode: 0o755, dev: 1 },
			"/srv/snapshots/exports/slot-1.work": { uid: 1000, mode: 0o700, dev: 2 },
			"/srv/snapshots/exports/slot-1.home": { uid: 1000, mode: 0o700, dev: 2 },
		};
		for (let [path, patch] of Object.entries(overrides)) {
			entries[path] = { ...entries[path]!, ...patch };
		}
		return {
			uid: 1000,
			realpath: () => real,
			lstat: path => {
				let found = entries[path];
				if (!found) throw new Error(`ENOENT: ${path}`);
				return {
					uid: found.uid,
					mode: found.mode,
					dev: found.dev,
					isDirectory: () => found.dir !== false,
				};
			},
		};
	};
	let share = { exportsDirectory: "/srv/snapshots/exports", slot: "slot-1" };
	expect(snapshotShares(share, base())).toEqual({
		work: "/srv/snapshots/exports/slot-1.work",
		home: "/srv/snapshots/exports/slot-1.home",
		dev: 2,
	});
	for (
		let [label, facts] of [
			["exports ancestor owned by non-root", base({ "/srv/snapshots": { uid: 1000 } })],
			["exports ancestor group-writable", base({ "/srv/snapshots": { mode: 0o775 } })],
			["exports directory world-writable", base({ "/srv/snapshots/exports": { mode: 0o757 } })],
			["exports directory reached via symlink", base({}, "/other/exports")],
			[
				"work mount owned by another user",
				base({ "/srv/snapshots/exports/slot-1.work": { uid: 1001 } }),
			],
			[
				"work mount group-writable (0775)",
				base({ "/srv/snapshots/exports/slot-1.work": { mode: 0o775 } }),
			],
			[
				"work mount group-readable (0750)",
				base({ "/srv/snapshots/exports/slot-1.work": { mode: 0o750 } }),
			],
			[
				"work mount with setgid bit (2700)",
				base({ "/srv/snapshots/exports/slot-1.work": { mode: 0o2700 } }),
			],
			[
				"home mount owned by another user",
				base({ "/srv/snapshots/exports/slot-1.home": { uid: 0 } }),
			],
			[
				"home mount group-writable (0775)",
				base({ "/srv/snapshots/exports/slot-1.home": { mode: 0o775 } }),
			],
			["work mount on exports device", base({ "/srv/snapshots/exports/slot-1.work": { dev: 1 } })],
			[
				"home mount on different device",
				base({ "/srv/snapshots/exports/slot-1.home": { dev: 3 } }),
			],
		] as const
	) {
		expect(() => snapshotShares(share, facts), label).toThrow(SandboxRefused);
	}
});

test.skipIf(process.platform === "win32")(
	"ensurePrivateScratch creates 0700 .tmp under umask 0002, tightens existing 0775 via fd, and refuses links, files, and non-private work roots",
	() => {
		let previousUmask = process.umask(0o002);
		try {
			// Fresh .tmp under umask 0002 comes out 0700, never group-writable 0775.
			let fresh = mkdtempSync(join(scratch, "work-fresh-"));
			ensurePrivateScratch(fresh, statSync(fresh).dev);
			expect(statSync(join(fresh, ".tmp")).mode & 0o7777).toBe(0o700);
			// Existing 0775 .tmp left by an earlier run is tightened to 0700 via its open descriptor.
			let existing = mkdtempSync(join(scratch, "work-existing-"));
			mkdirSync(join(existing, ".tmp"), { mode: 0o775 });
			chmodSync(join(existing, ".tmp"), 0o775);
			expect(statSync(join(existing, ".tmp")).mode & 0o7777).toBe(0o775);
			ensurePrivateScratch(existing, statSync(existing).dev);
			expect(statSync(join(existing, ".tmp")).mode & 0o7777).toBe(0o700);
			// A symlink planted at .tmp is refused without modifying its target's mode.
			let linked = mkdtempSync(join(scratch, "work-link-"));
			let target = mkdtempSync(join(scratch, "target-"));
			chmodSync(target, 0o755);
			symlinkSync(target, join(linked, ".tmp"));
			expect(() => ensurePrivateScratch(linked, statSync(linked).dev)).toThrow(SandboxRefused);
			expect(statSync(target).mode & 0o7777).toBe(0o755);
			// A regular file planted at .tmp is refused.
			let filed = mkdtempSync(join(scratch, "work-file-"));
			writeFileSync(join(filed, ".tmp"), "not a directory");
			expect(() => ensurePrivateScratch(filed, statSync(filed).dev)).toThrow(SandboxRefused);
			// A non-private work root (0775) is refused before creating or touching .tmp.
			let openWork = mkdtempSync(join(scratch, "work-open-"));
			chmodSync(openWork, 0o775);
			expect(() => ensurePrivateScratch(openWork, statSync(openWork).dev)).toThrow(SandboxRefused);
			expect(existsSync(join(openWork, ".tmp"))).toBe(false);
			// A symlinked work root or wrong device / uid is refused.
			let workLink = join(scratch, "work-root-link");
			symlinkSync(fresh, workLink);
			expect(() => ensurePrivateScratch(workLink)).toThrow(SandboxRefused);
			expect(() => ensurePrivateScratch(fresh, statSync(fresh).dev + 1)).toThrow(SandboxRefused);
			expect(() => ensurePrivateScratch(fresh, statSync(fresh).dev, process.getuid!() + 1)).toThrow(
				SandboxRefused,
			);
		} finally {
			process.umask(previousUmask);
		}
	},
);

/** What lxc-exec answers: its backends, and how the nested user namespace probe went. */
let answers =
	(backends: unknown, probe: { code: number | null; stdout: string }) => async (args: string[]) =>
		args[0] === "--available-backends" ? { code: 0, stdout: JSON.stringify(backends) } : probe;

/** A Linux machine of `arch`. */
function linux(arch: string) {
	return { platform: "linux" as const, arch };
}

test("a Linux machine runs its launches in MXC on x86_64, and another is refused saying why", async () => {
	expect(machineReport(linux("x64"))).toEqual({ engine: "mxc" });
	let why = "This machine is arm64; a Linux pool machine runs on x86_64.";
	expect(machineReport(linux("arm64"))).toEqual({ engine: "none", reason: why });
	// Opening its sandboxes refuses before anything is installed.
	let base = mkdtempSync(join(scratch, "arm-"));
	let output = createOutput(new PassThrough(), new PassThrough(), {});
	let refused = await openMachineSandbox({
		directory: base,
		server: "https://chopin.example",
		recipes: new Map(),
		output,
		host: linux("arm64"),
	}).then(() => undefined, (error: unknown) => error);
	expect(refused).toBeInstanceOf(MachineUnsupported);
	expect((refused as MachineUnsupported).support).toMatchObject({
		supported: false,
		reason: why,
	});
	expect(existsSync(join(base, "mxc"))).toBe(false);
});

describe("whether this machine's MXC runs launches apart", () => {
	let refused = { code: 0, stdout: "nested-userns-refused\n" };

	test("bubblewrap holding launches to the proxy, and a nested user namespace refused: it does", async () => {
		expect(
			await mxcLinuxSupport(
				"lxc-exec",
				answers([{ backend: "bubblewrap", capabilities: ["proxyEnforcement"] }], refused),
			),
		).toEqual({ supported: true });
	});

	test("no bubblewrap that can hold a launch to the proxy: it doesn't, saying what MXC said", async () => {
		let support = await mxcLinuxSupport(
			"lxc-exec",
			answers(
				[{ backend: "bubblewrap", warnings: ["unshare --user --net exited with exit status: 1"] }],
				refused,
			),
		);
		expect(support).toEqual({
			supported: false,
			reason:
				"MXC can't hold a launch to the proxy here: unshare --user --net exited with exit status: 1",
			fix: mxcApparmorFix("lxc-exec"),
		});
		expect(await mxcLinuxSupport("lxc-exec", answers([], refused))).toMatchObject({
			supported: false,
			reason: "MXC finds no bubblewrap here that can hold a launch to the proxy.",
		});
	});

	test("a launch that could make a user namespace of its own, with capabilities: it doesn't, failing closed", async () => {
		let proxied = [{ backend: "bubblewrap", capabilities: ["proxyEnforcement"] }];
		for (let probe of [{ code: 0, stdout: "" }, { code: 1, stdout: "nested-userns-refused" }]) {
			expect(await mxcLinuxSupport("lxc-exec", answers(proxied, probe))).toEqual({
				supported: false,
				reason:
					"A launch in an MXC sandbox here could make a user namespace with capabilities of its own.",
				fix: mxcApparmorFix("lxc-exec"),
			});
		}
	});

	test("a probe whose unshare is missing or couldn't run: it doesn't, for nothing is known", async () => {
		let proxied = [{ backend: "bubblewrap", capabilities: ["proxyEnforcement"] }];
		for (let probe of [{ code: 2, stdout: "" }, { code: 3, stdout: "" }]) {
			expect(await mxcLinuxSupport("lxc-exec", answers(proxied, probe))).toEqual({
				supported: false,
				reason:
					"MXC can't tell here whether a launch could make a user namespace of its own: unshare is missing in its sandbox, or couldn't run.",
				fix: "Install util-linux, whose unshare this check runs, then try again.",
			});
		}
	});
});

test.skipIf(process.platform === "win32")(
	"the nested user namespace probe says refused only when unshare ran and was refused, never when it is missing or can't run",
	() => {
		let bin = mkdtempSync(join(scratch, "bin-"));
		let probe = (unshare?: number) => {
			rmSync(join(bin, "unshare"), { force: true });
			if (unshare !== undefined) {
				writeFileSync(join(bin, "unshare"), `#!/bin/sh\nexit ${unshare}\n`, { mode: 0o755 });
			}
			let ran = spawnSync("/bin/sh", ["-c", NESTED_USERNS_PROBE.process.commandLine], {
				encoding: "utf8",
				env: { PATH: `${bin}:/nonexistent` },
			});
			return { status: ran.status, stdout: ran.stdout.trim() };
		};
		expect(probe(1)).toEqual({ status: 0, stdout: "nested-userns-refused" });
		expect(probe(0)).toEqual({ status: 0, stdout: "" });
		expect(probe()).toEqual({ status: 2, stdout: "" });
		expect(probe(126)).toEqual({ status: 3, stdout: "" });
		expect(probe(127)).toEqual({ status: 3, stdout: "" });
	},
);

test.skipIf(process.platform === "win32" || !existsSync("/usr/bin/setpriv"))(
	"a launch's shell joins its share of the pool and raises its oom_score_adj before it starts its program, which inherits it",
	async () => {
		let procs = join(mkdtempSync(join(scratch, "procs-")), "cgroup.procs");
		writeFileSync(procs, "");
		let child = startLxcExec(
			"/bin/sh",
			["-c", "cat /proc/self/oom_score_adj"],
			"ignore",
			procs,
			1000,
		);
		let out = "";
		child.stdout!.on("data", chunk => out += String(chunk));
		let code = await new Promise(resolve => child.once("close", resolve));
		expect({ code, adj: out.trim() }).toEqual({ code: 0, adj: "1000" });
		expect(readFileSync(procs, "utf8").trim()).toBe(String(child.pid));
	},
);

test.skipIf(process.platform === "win32" || !existsSync("/usr/bin/setpriv"))(
	"a build's shell the pool image's helper pins joins its share, waits for the pin, then starts its program under no_new_privs; one whose pin is refused starts nothing",
	async () => {
		let run = async (
			pin: (pid: number, startTime: number) => Promise<void>,
			/** Stops the launch once its pin has been asked for, before the helper answers. */
			stopped?: () => void,
		) => {
			let procs = join(mkdtempSync(join(scratch, "procs-")), "cgroup.procs");
			writeFileSync(procs, "");
			let asked: Array<{ pid: number; startTime: number; joined: string }> = [];
			let child = startLxcExec(
				"/bin/sh",
				["-c", "grep NoNewPrivs /proc/self/status"],
				"ignore",
				procs,
				1000,
				async (pid, startTime) => {
					asked.push({ pid, startTime, joined: readFileSync(procs, "utf8").trim() });
					await pin(pid, startTime);
				},
			);
			let out = "";
			child.stdout!.on("data", chunk => out += String(chunk));
			child.on("error", () => {});
			let gateOpened = false;
			child.once("pinned", () => gateOpened = true);
			let closed = new Promise(resolve => child.once("close", resolve));
			if (stopped) {
				for (let deadline = Date.now() + 5_000; !asked.length; await Bun.sleep(5)) {
					if (Date.now() > deadline) throw new Error("the helper was never asked to pin it");
				}
				// Stopped as a run's agent is, by signalling its process group, and the helper's answer
				// comes before its exit is heard.
				expect(signalProcessGroup(child.pid, "SIGTERM")).toBe(true);
				stopped();
				await closed;
				await Bun.sleep(20);
			}
			let code = await closed;
			return { code, out: out.trim(), asked, pid: child.pid, gateOpened };
		};
		let pinned = await run(async () => {});
		expect(pinned.code).toBe(0);
		// It says so once the helper pinned it, and its workload starts then.
		expect(pinned.gateOpened).toBe(true);
		expect(pinned.out).toMatch(/^NoNewPrivs:\s+1$/);
		// Asked once, for the shell as it waited in its share, with its start time from /proc as a
		// whole number, as the helper reads it.
		expect(pinned.asked).toEqual([{
			pid: pinned.pid!,
			startTime: expect.any(Number),
			joined: String(pinned.pid),
		}]);
		expect(Number.isSafeInteger(pinned.asked[0]!.startTime)).toBe(true);
		let refused = await run(async () => {
			throw new Error("The pool image helper refused pin-oom (not-allowed).");
		});
		expect({ code: refused.code, out: refused.out, gateOpened: refused.gateOpened }).toEqual({
			code: 125,
			out: "",
			gateOpened: false,
		});
		// One stopped while the helper answers starts nothing, even when the helper then pinned it.
		let answer!: () => void;
		let late = await run(
			() => new Promise<void>(resolve => answer = resolve),
			() => answer(),
		);
		expect({ out: late.out, gateOpened: late.gateOpened }).toEqual({ out: "", gateOpened: false });
	},
);

describe.skipIf(process.platform === "win32")("an MXC sandbox", () => {
	test("each launch joins its own share of the pool, a build first for the kernel to end, and one the machine ended for memory says so before its exit is heard", async () => {
		let base = mkdtempSync(join(scratch, "share-"));
		let started: Array<
			{
				procs?: string;
				oomScoreAdj?: number;
				pinned?: string;
				child: ChildProcess & EventEmitter;
			}
		> = [];
		let outOfMemory = new Map<string, boolean>();
		let ended: string[] = [];
		/** Whose shells the pool image's helper was asked to pin. */
		let pinnedBy: string[] = [];
		let cap: PoolCap = {
			cpu: true,
			set() {},
			used: () => undefined,
			join: { procs: "/cg/agents/launches/cgroup.procs" },
			share: kind => ({
				procs: `/cg/agents/${kind}/cgroup.procs`,
				...kind === "build"
					? { oomScoreAdj: 1000, pin: async (pid: number) => void pinnedBy.push(`${kind}:${pid}`) }
					: {},
				ended() {
					ended.push(kind);
					return { outOfMemory: outOfMemory.get(kind) ?? false };
				},
			}),
			shared: () => true,
		};
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 32 * 1024 ** 3,
				cap,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: (_program, _args, _stdin, procs, oomScoreAdj, pin) => {
				let child = Object.assign(new EventEmitter(), {
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					stdin: null,
					pid: 4242,
				}) as unknown as ChildProcess & EventEmitter;
				setImmediate(() => child.emit("spawn"));
				if (pin) void pin(4242, 1).then(() => child.emit("pinned"));
				started.push({ ...procs ? { procs } : {}, ...oomScoreAdj ? { oomScoreAdj } : {}, child });
				return child;
			},
		});
		try {
			let spawnOf = (kind: "planner" | "build") =>
				made.spawn({
					command: ["sh", "-c", "true"],
					cwd: `${GUEST_WORK}/app`,
					env: {},
					stdin: "ignore",
					kind,
					repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
				});
			let planner = spawnOf("planner");
			let build = spawnOf("build");
			expect(started.map(({ procs, oomScoreAdj }) => ({ procs, oomScoreAdj }))).toEqual([
				{ procs: "/cg/agents/planner/cgroup.procs", oomScoreAdj: undefined },
				{ procs: "/cg/agents/build/cgroup.procs", oomScoreAdj: 1000 },
			]);
			// Only the build's shell is pinned, where its share asks the pool image's helper to.
			expect(pinnedBy).toEqual(["build:4242"]);
			// The kernel ends the build's share whole; whoever hears its exit already knows why.
			outOfMemory.set("build", true);
			let heard: string[] = [];
			build.once("out-of-memory", () => heard.push("out-of-memory"));
			build.once("exit", () => heard.push("exit"));
			started[1]!.child.emit("exit", null, "SIGKILL");
			expect(heard).toEqual(["out-of-memory", "exit"]);
			// The Planner's ends as it does, saying nothing.
			planner.once("out-of-memory", () => heard.push("planner out-of-memory"));
			started[0]!.child.emit("exit", 0, null);
			expect(heard).toEqual(["out-of-memory", "exit"]);
			expect(ended).toEqual(["build", "planner"]);
			for (let { child } of started) child.emit("close", 0, null);
		} finally {
			await made.close();
		}
	});
	test("where the pool image's helper pins each build, a build with no share of its own starts nothing and says why, and a Planner without one still starts", async () => {
		let base = mkdtempSync(join(scratch, "unpinned-"));
		let started: string[] = [];
		let ended: string[] = [];
		let cap: PoolCap = {
			cpu: true,
			set() {},
			used: () => undefined,
			join: { procs: "/cg/agents/launches/cgroup.procs" },
			// Neither one's own share could be set up, so neither can be pinned.
			share: kind => ({
				procs: "/cg/agents/launches/cgroup.procs",
				ended() {
					ended.push(kind);
					return { outOfMemory: false };
				},
			}),
			shared: () => false,
			unshared: () => "a launch's own share couldn't be set up (EACCES: memory.oom.group)",
			pins: true,
		};
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 32 * 1024 ** 3,
				cap,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: (_program, _args, _stdin, procs) => {
				started.push(procs ?? "");
				let child = Object.assign(new EventEmitter(), {
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					stdin: null,
					pid: 4242,
				}) as unknown as ChildProcess & EventEmitter;
				setImmediate(() => child.emit("spawn"));
				return child;
			},
		});
		try {
			let spawnOf = (kind: "planner" | "build") =>
				made.spawn({
					command: ["sh", "-c", "true"],
					cwd: `${GUEST_WORK}/app`,
					env: {},
					stdin: "ignore",
					kind,
					repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
				});
			expect(() => spawnOf("build")).toThrow(
				"Not run: a launch's own share couldn't be set up (EACCES: memory.oom.group), so its out-of-memory score can't be pinned.",
			);
			expect(started).toEqual([]);
			// What it was given goes.
			expect(ended).toEqual(["build"]);
			spawnOf("planner");
			expect(started).toEqual(["/cg/agents/launches/cgroup.procs"]);
		} finally {
			await made.close();
		}
	});

	test("a pinned build's workload starts only once the helper pinned it, and never when it refused", async () => {
		let base = mkdtempSync(join(scratch, "gate-"));
		let answers: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
		let cap: PoolCap = {
			cpu: true,
			set() {},
			used: () => undefined,
			join: { procs: "/cg/agents/launches/cgroup.procs" },
			share: kind => ({
				procs: `/cg/agents/${kind}/cgroup.procs`,
				oomScoreAdj: 1000,
				pin: () => new Promise<void>((resolve, reject) => answers.push({ resolve, reject })),
				ended: () => ({ outOfMemory: false }),
			}),
			shared: () => true,
			unshared: () => undefined,
			pins: true,
		};
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
			available: () => 32 * 1024 ** 3,
			cap,
		});
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool,
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			// As startLxcExec does: its shell starts at once, and waits for the pin.
			start: (_program, _args, _stdin, _procs, _oomScoreAdj, pin) => {
				let child = Object.assign(new EventEmitter(), {
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					stdin: null,
					pid: 4242,
				}) as unknown as ChildProcess & EventEmitter;
				setImmediate(() => child.emit("spawn"));
				void pin!(4242, 1).then(() => child.emit("pinned"), error => child.emit("error", error));
				return child;
			},
		});
		try {
			let spawnBuild = () => {
				let build = made.spawn({
					command: ["sh", "-c", "true"],
					cwd: `${GUEST_WORK}/app`,
					env: {},
					stdin: "ignore",
					kind: "build",
					repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
				});
				let heard: string[] = [];
				build.once("workload", () => heard.push("workload"));
				build.on("error", () => heard.push("error"));
				return heard;
			};
			let pinned = spawnBuild();
			await new Promise(resolve => setImmediate(resolve));
			// Its shell started and waits for the helper: its workload hasn't.
			expect(pinned).toEqual([]);
			answers[0]!.resolve();
			await new Promise(resolve => setImmediate(resolve));
			expect(pinned).toEqual(["workload"]);
			let refused = spawnBuild();
			await new Promise(resolve => setImmediate(resolve));
			answers[1]!.reject(new Error("The pool image helper refused pin-oom (not-allowed)."));
			await new Promise(resolve => setImmediate(resolve));
			expect(refused).toEqual(["error"]);
		} finally {
			await made.close();
		}
	});

	/** A started lxc-exec as the sandbox sees one: it reads its request, then ends when told. */
	function fakeStart(seen: Array<{ request: MxcRequest; procs?: string }>) {
		let children: Array<ChildProcess & EventEmitter> = [];
		let start = (_program: string, args: string[], _stdin: "pipe" | "ignore", procs?: string) => {
			seen.push({
				request: JSON.parse(readFileSync(args[0]!, "utf8")) as MxcRequest,
				...procs ? { procs } : {},
			});
			let child = Object.assign(new EventEmitter(), {
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				stdin: null,
				pid: 4242,
			}) as unknown as ChildProcess & EventEmitter;
			setImmediate(() => child.emit("spawn"));
			children.push(child);
			return child;
		};
		return { start, end: () => children.forEach(child => child.emit("close", 0, null)) };
	}

	async function sandbox(base: string, seen: Array<{ request: MxcRequest }>) {
		let started = fakeStart(seen);
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 32 * 1024 ** 3,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: started.start,
		});
		return { made, end: started.end, tools };
	}

	test("a run gets a folder of its own for its repositories and scratch, which goes at its end, and the machine's tools read-only", async () => {
		let base = mkdtempSync(join(scratch, "run-"));
		let launch = join(base, "guests", "l1", "launch");
		mkdirSync(`${launch}.tokens`, { recursive: true });
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end, tools } = await sandbox(base, seen);
		try {
			expect(made.report).toEqual({ engine: "mxc" });
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: { CHOPIN_WORKTREE: `${GUEST_WORK}/app` },
				stdin: "ignore",
				kind: "build",
				own: [`${launch}.tokens`],
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			let { request } = seen[0]!;
			let work = request.filesystem.readwritePaths[0]!;
			expect(work.startsWith(join(base, "mxc", "launches"))).toBe(true);
			expect(existsSync(work)).toBe(true);
			expect(request.filesystem.readonlyPaths).toEqual(
				expect.arrayContaining([`${launch}.tokens`, "/usr/share", tools]),
			);
			expect(request.process.env).toEqual(
				expect.arrayContaining([`CHOPIN_WORKTREE=${GUEST_WORK}/app`, `TMPDIR=${GUEST_WORK}/.tmp`]),
			);
			// A socket's path, which can't be 108 bytes long, fits in it with room to spare, as Chrome's
			// singleton socket, in a folder of its own, is made there.
			expect(`${GUEST_WORK}/.tmp/org.chromium.Chromium.XXXXXX/SingletonSocket`.length).toBeLessThan(
				80,
			);
			expect(request.process.commandLine).toContain(`mxc-work ${work} ${GUEST_WORK} /bin/sh -c`);
			expect(request.process.env.some(entry => /^https?_proxy=/i.test(entry))).toBe(false);
			end();
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(existsSync(work)).toBe(false);
		} finally {
			await made.close();
		}
	});

	test("a launch's own loopback port is reachable from guests only while that launch holds it", async () => {
		let base = mkdtempSync(join(scratch, "port-"));
		let { made } = await sandbox(base, []);
		try {
			let reached = (port: number) => made.reached!(`http://127.0.0.1:${port}/key/`);
			expect(reached(41_234)).toBe("http://127.0.0.1:41234/key/");
			let close = made.allowLaunchPort!(41_234);
			expect(reached(41_234)).toBe("http://host.chopin.internal:41234/key/");
			close();
			expect(reached(41_234)).toBe("http://127.0.0.1:41234/key/");
			// A port allowed before the launch stays allowed after it.
			made.allow!("127.0.0.1:41235");
			made.allowLaunchPort!(41_235)();
			expect(reached(41_235)).toBe("http://host.chopin.internal:41235/key/");
		} finally {
			await made.close();
		}
	});

	test("a Planner's folder lasts between its launches, as its disk", async () => {
		let base = mkdtempSync(join(scratch, "planner-"));
		let slot = join(base, "guests", "planners", "doc");
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end } = await sandbox(base, seen);
		try {
			await made.makeDisk!(`${slot}.disk`);
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "planner",
				disk: `${slot}.disk`,
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			expect(seen[0]!.request.filesystem.readwritePaths).toEqual([`${slot}.disk`]);
			end();
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(existsSync(`${slot}.disk`)).toBe(true);
		} finally {
			await made.close();
		}
	});

	test("a Planner disk with a symlinked .tmp is refused without touching the target and releases its pool room", async () => {
		let base = mkdtempSync(join(scratch, "planner-link-"));
		let slot = join(base, "guests", "planners", "doc");
		let target = mkdtempSync(join(scratch, "planner-target-"));
		chmodSync(target, 0o755);
		let seen: Array<{ request: MxcRequest }> = [];
		let started = fakeStart(seen);
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
			available: () => 32 * 1024 ** 3,
		});
		let free = pool.memory().available;
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool,
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: started.start,
		});
		try {
			await made.makeDisk!(`${slot}.disk`);
			symlinkSync(target, join(`${slot}.disk`, ".tmp"));
			expect(() =>
				made.spawn({
					command: ["sh", "-c", "true"],
					cwd: `${GUEST_WORK}/app`,
					env: {},
					stdin: "ignore",
					kind: "planner",
					disk: `${slot}.disk`,
					repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
				})
			).toThrow(SandboxRefused);
			expect(seen).toHaveLength(0);
			expect(pool.memory().available).toBe(free);
			expect(statSync(target).mode & 0o7777).toBe(0o755);
			// Replacing the planted link with a real 0775 directory succeeds immediately on the freed slot and tightens it to 0700.
			rmSync(join(`${slot}.disk`, ".tmp"));
			mkdirSync(join(`${slot}.disk`, ".tmp"), { mode: 0o775 });
			chmodSync(join(`${slot}.disk`, ".tmp"), 0o775);
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "planner",
				disk: `${slot}.disk`,
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			expect(seen).toHaveLength(1);
			expect(statSync(join(`${slot}.disk`, ".tmp")).mode & 0o7777).toBe(0o700);
			started.end();
		} finally {
			await made.close();
		}
	});

	test("a state directory reached through a link is named as it really is, so its sandbox's /work, scratch and tools are there", async () => {
		let real = mkdtempSync(join(scratch, "real-"));
		let linked = join(scratch, `link-${Date.now()}`);
		symlinkSync(real, linked);
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end } = await sandbox(linked, seen);
		try {
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			let { request } = seen[0]!;
			let work = request.filesystem.readwritePaths[0]!;
			expect(work.startsWith(join(real, "mxc", "launches"))).toBe(true);
			expect(existsSync(work)).toBe(true);
			expect(request.process.env).toContain(`TMPDIR=${GUEST_WORK}/.tmp`);
			expect(request.process.commandLine).toContain(`mxc-work ${work} ${GUEST_WORK}`);
			expect(request.filesystem.readonlyPaths).toContain(join(real, "mxc", "tools", "k1"));
			expect(request.filesystem.readonlyPaths.some(path => path.startsWith(linked))).toBe(false);
			end();
		} finally {
			await made.close();
		}
	});

	test("a launch waiting for room has no folder until it is let in, and one stopped while it waits leaves none", async () => {
		let base = mkdtempSync(join(scratch, "wait-"));
		let seen: Array<{ request: MxcRequest }> = [];
		let started = fakeStart(seen);
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			// No memory free: every launch waits.
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 0,
				pollMs: 5,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [], reads: [], keys: [] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: started.start,
		});
		let launches = join(base, "mxc", "launches");
		try {
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await Bun.sleep(50);
			expect(readdirSync(launches)).toEqual([]);
			let closed = new Promise(resolve => child.once("close", resolve));
			child.kill("SIGTERM");
			await closed;
			expect(readdirSync(launches)).toEqual([]);
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	test("a launch whose lxc-exec fails to start lets go of its room, its request and its folder", async () => {
		let base = mkdtempSync(join(scratch, "error-"));
		let children: Array<ChildProcess & EventEmitter> = [];
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
			available: () => 32 * 1024 ** 3,
		});
		let free = pool.memory().available;
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool,
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [], reads: [], keys: [] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: () => {
				let child = Object.assign(new EventEmitter(), {
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					stdin: null,
				}) as unknown as ChildProcess & EventEmitter;
				children.push(child);
				return child;
			},
		});
		let launches = join(base, "mxc", "launches");
		try {
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			child.on("error", () => {});
			expect(readdirSync(launches)).toHaveLength(2);
			expect(pool.memory().available).toBeLessThan(free);
			// Spawning failed, as when lxc-exec can't be run: no close follows.
			children[0]!.emit("error", new Error("spawn /opt/mxc/lxc-exec EACCES"));
			await Bun.sleep(50);
			expect(readdirSync(launches)).toEqual([]);
			expect(pool.memory().available).toBe(free);
		} finally {
			await made.close();
		}
	});

	test("a check beside the running connector leaves its launches' folders as they are", async () => {
		let base = mkdtempSync(join(scratch, "beside-"));
		let running = join(base, "mxc", "launches", "a-run");
		mkdirSync(running, { recursive: true });
		let checking = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({ host: { processors: 2, memoryMib: 4096, multiVcpu: true } }),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [], reads: [], keys: [] },
			mxc: { version: "1.1.0", sha256: "" },
			prune: false,
		});
		expect(existsSync(running)).toBe(true);
		await checking.close();
		expect(existsSync(running)).toBe(true);
	});

	test("a program this machine has no tools for is refused before anything starts", async () => {
		let base = mkdtempSync(join(scratch, "none-"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandbox(base, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["no-such-agent-anywhere"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow("Not run: no-such-agent-anywhere isn't installed on this machine.");
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	/** A sandbox with `tools`, its lxc-exec a fake one that records each request in `seen`. */
	async function sandboxWith(
		base: string,
		tools: { path: string[]; reads: string[]; keys: string[] },
		seen: Array<{ request: MxcRequest }>,
	) {
		let started = fakeStart(seen);
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 32 * 1024 ** 3,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools,
			mxc: { version: "1.1.0", sha256: "abc" },
			start: started.start,
		});
		return { made, end: started.end };
	}

	test("a program whose link leads out of every folder its sandbox reads is refused before anything starts, as it would dangle inside", async () => {
		let base = mkdtempSync(join(scratch, "dangling-"));
		let node = mkdtempSync(join(scratch, "node-"));
		mkdirSync(join(node, "bin"));
		mkdirSync(join(node, "lib"));
		writeFileSync(join(node, "lib", "x"), "#!/bin/sh\n", { mode: 0o755 });
		// As Node.js links bin/npm into its lib: only bin is read here, so the link's target isn't.
		symlinkSync("../lib/x", join(node, "bin", "npm"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandboxWith(base, {
			path: [join(node, "bin")],
			reads: [join(node, "bin")],
			keys: [],
		}, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["npm", "--version"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow(
				`Not run: npm leads to ${
					realpathSync(join(node, "lib", "x"))
				}, which isn't in a folder its sandbox reads.`,
			);
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	test("a program whose link passes through a folder its sandbox doesn't read is refused, though it ends in one it reads", async () => {
		let base = mkdtempSync(join(scratch, "hop-"));
		let node = mkdtempSync(join(scratch, "node-"));
		let elsewhere = mkdtempSync(join(scratch, "elsewhere-"));
		mkdirSync(join(node, "bin"));
		writeFileSync(join(node, "bin", "x"), "#!/bin/sh\n", { mode: 0o755 });
		// bin/npm leads to a link outside every folder the sandbox reads, which leads back into bin.
		symlinkSync(join(node, "bin", "x"), join(elsewhere, "npm"));
		symlinkSync(join(elsewhere, "npm"), join(node, "bin", "npm"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandboxWith(base, {
			path: [join(node, "bin")],
			reads: [join(node, "bin")],
			keys: [],
		}, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["npm", "--version"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow(
				`Not run: npm leads through ${
					join(realpathSync(elsewhere), "npm")
				}, which isn't in a folder its sandbox reads.`,
			);
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	test("the places a program's path leads through are each link, file or folder, each folder a .. leaves, and its real end, with .. taken after the links before it", () => {
		let root = realpathSync(mkdtempSync(join(scratch, "hops-")));
		mkdirSync(join(root, "a", "deep"), { recursive: true });
		mkdirSync(join(root, "b"));
		writeFileSync(join(root, "b", "x"), "");
		symlinkSync("../b/x", join(root, "a", "y"));
		symlinkSync(join(root, "a"), join(root, "c"));
		expect(linkHops(join(root, "c", "y"))).toEqual([
			join(root, "c"),
			join(root, "a", "y"),
			join(root, "a"),
			join(root, "b", "x"),
		]);
		// `d` leads into a/deep, so d/.. is a, not root, as Linux looks it up.
		symlinkSync(join(root, "a", "deep"), join(root, "d"));
		expect(linkHops(`${root}/d/../y`)).toEqual([
			join(root, "d"),
			join(root, "a", "deep"),
			join(root, "a", "y"),
			join(root, "a"),
			join(root, "b", "x"),
		]);
		symlinkSync("loop", join(root, "loop"));
		expect(() => linkHops(join(root, "loop"))).toThrow("more than 40 links");
	});

	test("a program whose folder is a link that passes through a folder its sandbox doesn't read is refused, though the program is in one it reads", async () => {
		let base = mkdtempSync(join(scratch, "folder-hop-"));
		let tools = realpathSync(mkdtempSync(join(scratch, "tools-")));
		let elsewhere = realpathSync(mkdtempSync(join(scratch, "elsewhere-")));
		mkdirSync(join(tools, "bin"));
		mkdirSync(join(tools, "real-share"));
		writeFileSync(join(tools, "real-share", "x"), "#!/bin/sh\n", { mode: 0o755 });
		// tools/share leads out to elsewhere/share, which leads back to tools/real-share.
		symlinkSync(join(tools, "real-share"), join(elsewhere, "share"));
		symlinkSync(join(elsewhere, "share"), join(tools, "share"));
		symlinkSync("../share/x", join(tools, "bin", "npm"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandboxWith(base, {
			path: [join(tools, "bin")],
			reads: [tools],
			keys: [],
		}, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["npm", "--version"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow(
				`Not run: npm leads through ${
					join(elsewhere, "share")
				}, which isn't in a folder its sandbox reads.`,
			);
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	test("a program in the tools' folder, linked within it as npm links an install, runs", async () => {
		let base = mkdtempSync(join(scratch, "tools-layout-"));
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		mkdirSync(join(tools, "lib", "node_modules", "agent"), { recursive: true });
		writeFileSync(join(tools, "lib", "node_modules", "agent", "cli.js"), "#!/bin/sh\n", {
			mode: 0o755,
		});
		symlinkSync("../lib/node_modules/agent/cli.js", join(tools, "bin", "agent"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end } = await sandboxWith(base, {
			path: [join(tools, "bin")],
			reads: [tools],
			keys: ["k1"],
		}, seen);
		try {
			let child = made.spawn({
				command: ["agent"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			expect(seen).toHaveLength(1);
			end();
		} finally {
			await made.close();
		}
	});

	test("a program whose link passes through a plain folder its sandbox doesn't have, and leaves it by .., is refused", async () => {
		let base = mkdtempSync(join(scratch, "dotdot-"));
		let tools = realpathSync(mkdtempSync(join(scratch, "tools-")));
		let elsewhere = realpathSync(mkdtempSync(join(scratch, "elsewhere-")));
		mkdirSync(join(tools, "bin"));
		mkdirSync(join(tools, "lib"));
		mkdirSync(join(elsewhere, "sub"));
		writeFileSync(join(tools, "lib", "x"), "#!/bin/sh\n", { mode: 0o755 });
		// The link goes into elsewhere/sub, then back out with .. into the tools: Linux needs
		// elsewhere/sub to exist, and the sandbox doesn't have it.
		symlinkSync(`${elsewhere}/sub/../../${basename(tools)}/lib/x`, join(tools, "bin", "npm"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandboxWith(base, {
			path: [join(tools, "bin")],
			reads: [tools],
			keys: [],
		}, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["npm", "--version"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow(
				`Not run: npm leads through ${
					join(elsewhere, "sub")
				}, which isn't in a folder its sandbox reads.`,
			);
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});

	test("a program reached through a linked folder and .. within the tools' folder runs, found as Linux finds it", async () => {
		let base = mkdtempSync(join(scratch, "tools-parent-"));
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		mkdirSync(join(tools, "lib", "inner", "deeper"), { recursive: true });
		writeFileSync(join(tools, "lib", "inner", "agent"), "#!/bin/sh\n", { mode: 0o755 });
		// lib/link is lib/inner/deeper, so lib/link/.. is lib/inner, which holds the program; read
		// lexically, the path would be lib/agent, which doesn't exist.
		symlinkSync("inner/deeper", join(tools, "lib", "link"));
		symlinkSync("../lib/link/../agent", join(tools, "bin", "agent"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end } = await sandboxWith(base, {
			path: [join(tools, "bin")],
			reads: [tools],
			keys: ["k1"],
		}, seen);
		try {
			let child = made.spawn({
				command: ["agent"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			expect(seen).toHaveLength(1);
			end();
		} finally {
			await made.close();
		}
	});

	test("tools whose PATH has a folder their reads don't hold are refused, as chopin was set up wrong", async () => {
		let base = mkdtempSync(join(scratch, "disagree-"));
		let node = mkdtempSync(join(scratch, "node-"));
		mkdirSync(join(node, "bin"));
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		await expect(
			sandboxWith(base, {
				path: [join(tools, "bin"), join(node, "bin")],
				reads: [tools],
				keys: ["k1"],
			}, []),
		).rejects.toThrow(`tools.path and tools.reads disagree: ${realpathSync(join(node, "bin"))}`);
	});

	test("a program only the connector's own PATH finds is refused, for the sandbox has none of it", async () => {
		let base = mkdtempSync(join(scratch, "host-path-"));
		let own = mkdtempSync(join(scratch, "own-bin-"));
		writeFileSync(join(own, "only-on-this-path"), "#!/bin/sh\n", { mode: 0o755 });
		let before = process.env.PATH;
		process.env.PATH = `${own}:${before ?? ""}`;
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandbox(base, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["only-on-this-path"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow("Not run: only-on-this-path isn't installed on this machine.");
			expect(seen).toEqual([]);
		} finally {
			process.env.PATH = before;
			await made.close();
		}
	});

	test("exposes relayProxy matching the slirp4netns 10.0.2.2 endpoint for its networkProxy port", async () => {
		let base = mkdtempSync(join(scratch, "relay-proxy-"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandbox(base, seen);
		try {
			expect(made.relayProxy).toMatch(/^http:\/\/10\.0\.2\.2:\d+$/);
			made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "planner",
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			expect(seen).toHaveLength(1);
			let hostProxy = new URL(seen[0]!.request.runtimeConfig.networkProxy);
			expect(made.relayProxy).toBe(`http://10.0.2.2:${hostProxy.port}`);
		} finally {
			await made.close();
		}
	});
});

test("an image's own lxc-exec is used only where it is the pinned one", () => {
	let root = mkdtempSync(join(scratch, "opt-"));
	expect(systemLxcExec("x64", root)).toBeUndefined();
	mkdirSync(join(root, "1.1.0", "x64"), { recursive: true });
	writeFileSync(join(root, "1.1.0", "x64", "lxc-exec"), "not MXC's");
	expect(systemLxcExec("x64", root)).toBeUndefined();
});
