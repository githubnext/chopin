import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { open, readdir, readFile, rm } from "node:fs/promises";
import { arch, userInfo } from "node:os";
import { basename, join, posix } from "node:path";
import { PassThrough, type Readable, Writable } from "node:stream";
import type { AgentKind, SandboxReport } from "@chopin/protocol/connector";
import { type AiRelay, startAiRelay } from "./ai-relay";
import { GUEST_BRIDGE_PATH, guestBridge, guestBridgeCommand } from "./bridge";
import {
	type Downloader,
	type GuestUser,
	type ImageBuilder,
	type ImageRecipe,
	type ImageStore,
	imageStore,
	pruneImages,
	vmBuilder,
} from "./images";
import {
	type AgentImage,
	artifactsAt,
	deviceDenied,
	environmentFile,
	GUEST_NO_PROXY,
	GUEST_WORK,
	guestProgram,
	type GuestRepository,
	hostLoopbackInGuest,
	type Hypervisor,
	type HypervisorDevice,
	IMAGE_GUEST_PATH,
	makeWritable,
	nvxArguments,
	type NvxArtifacts,
	nvxDirectory,
	type NvxSupport,
	nvxSupport,
	programAt,
	SandboxRefused,
	STARTED_LINE,
	type SupportHost,
	unsupportedWords,
	type VmSpec,
	vmSpec,
} from "./nvx";
import { allowedEntry, allowedHosts, HOST_NAME, type SandboxSettings } from "./sandbox-policy";
import type { Admission, PoolJoin, ResourcePool } from "./resources";
import { type Proxy, startProxy } from "./sandbox-proxy";
import { diskImage, processStart, type StartProbe } from "./workspace";
import { background, every, later, removeQuietlySync } from "./background";

export { SandboxRefused } from "./nvx";

/** What one agent or Planner process is started with, and what its microVM is given. */
export type Launch = {
	command: string[];
	cwd: string;
	/** The whole environment the process gets, before the guest's own (see `vmSpec`). */
	env: NodeJS.ProcessEnv;
	/** Whether it has a stdin to write to; its stdout and stderr are always pipes. */
	stdin: "pipe" | "ignore";
	/** Directories it writes beside its working directory, which are made where they aren't yet. */
	writable?: string[];
	/**
	 * Its own paths in the connector's state directory: its worktree, its token folder and its agent
	 * state. It reads them, and writes the ones that are also writable. A working directory among
	 * them is one the connector made for the launch, which it writes; any other is the person's
	 * checkout, which it only reads.
	 */
	own?: string[];
	/** The agent's state directory, made for this launch and among `own`, which it writes. */
	agentHome?: string;
	/** Host folders it only reads: a Planner's checkout, the person's, uncommitted files and all. */
	reads?: string[];
	/**
	 * The repository its guest clones and works in (see `GuestRepository`), from a git directory named
	 * by the connector's record of a checkout, never by a file in one.
	 */
	repository?: GuestRepository;
	/** The scratch disk its guest's writable root is on, which outlives it (a Planner's). */
	disk?: string;
	/**
	 * What it is, as `chopin status` names a launch waiting for room in the machine's pool, and the
	 * refusal of one that waited too long names the agents filling it: "the Planner of <document>".
	 */
	what?: string;
	/** Which size its microVM boots with: a Planner's, or a build's (see `ResourceLimits`). */
	kind: AgentKind;
	/**
	 * A guest launch, for someone other than the machine's owner (see `guests.ts`): it is given
	 * nothing the owner shares with their own launches, the folders of `--sandbox-write` among them,
	 * which every launch of the owner's may write.
	 */
	guest?: boolean;
};

/**
 * A started process: its stdout and stderr are always pipes. A microVM's is its launch, which may
 * start `nvx` more than once (see `startVm`): its `pid` is its current start's, and its process
 * group. It emits `workload` once its guest has booted and starts the agent (`STARTED_LINE`). A
 * launch in a Windows session carries `stopMicrovm`, which ends it with its session (see
 * `createWindowsSandbox`).
 */
export type Spawned = ChildProcess & {
	stdout: Readable;
	stderr: Readable;
	stopMicrovm?: (graceMs: number) => Promise<void>;
};

/** Where agents are started: each in a microVM of its own. */
export type Sandbox = {
	report: SandboxReport;
	/** Start `launch` in a microVM of its own. Throws a `SandboxRefused` for a launch it can't give one. */
	spawn(launch: Launch): Spawned;
	/** The loopback relay through which its launches reach Chopin's credential proxy. */
	aiRelay?: AiRelay;
	/** What a process its guest starts needs to reach out: the proxy's variables. */
	guestEnvironment?: Record<string, string>;
	/**
	 * `value` naming each host address in it as its guests reach that address: one on the host's
	 * loopback by the host's name in a guest (see `hostLoopbackInGuest`).
	 */
	reached?: (value: string) => string;
	/** How a run's agent starts the MCP bridge to Chopin's tools for its run, beside it. */
	bridge: { command: string; args: string[] };
	/** The folder its guests clone their repositories in (see `guestRepositoryPath`). */
	work: string;
	/**
	 * Makes the disk at `path` a launch's writable root lasts on (a Planner's, see `plannerDisk`):
	 * a sparse ext4 image of `DISK_GIB` GiB, made in a microVM; one already there is kept.
	 */
	makeDisk?(path: string): Promise<void>;
	/**
	 * Lets go of what the sandbox keeps for the Planner disk at `path` outside it, once the disk is
	 * removed and while it is held (see `holdDisk`): a guest Planner leaving the machine. A sandbox
	 * that keeps nothing beside a disk has none.
	 */
	forgetDisk?(path: string): Promise<void>;
	allow?(entry: string): void;
	/**
	 * What an MXC sandbox staged on this machine: the MXC release and the SHA-256 of its program, and
	 * the tools its launches run their programs from, by key (see `mxcTools`, and `windowsToolsStore`
	 * on Windows), for `--prepare` to record.
	 */
	staged?: { mxc: { version: string; sha256: string }; tools: string[] };
	close(): Promise<void>;
};

/** A machine that can't run NVX: nothing pairs, connects or starts, and `words` say why. */
export class MachineUnsupported extends Error {
	override name = "MachineUnsupported";
	constructor(readonly support: Extract<NvxSupport, { supported: false }>) {
		super(unsupportedWords(support).join("\n"));
	}
}

/** Start `launch` in `sandbox`. There is no other way to start an agent. */
export function spawnIn(sandbox: Sandbox, launch: Launch): Spawned {
	return sandbox.spawn(launch);
}

/** The machine as the support check reads it. */
export function systemSupportHost(): SupportHost {
	return {
		platform: process.platform,
		arch: arch(),
		...process.getuid ? { uid: process.getuid() } : {},
		exists: existsSync,
		readWrite(path) {
			try {
				accessSync(path, constants.R_OK | constants.W_OK);
				return true;
			} catch {
				return false;
			}
		},
		joinedLater(path) {
			try {
				let group = statSync(path).gid;
				if (group === 0 || process.getgid?.() === group) return false;
				if (process.getgroups?.().includes(group)) return false;
				// The group database as it is now, which `id` reads, where this process's groups are
				// those its login began with.
				let listed = spawnSync("id", ["-G", userInfo().username], {
					encoding: "utf8",
					timeout: 5_000,
				});
				return listed.status === 0
					&& listed.stdout.trim().split(/\s+/).map(Number).includes(group);
			} catch {
				return false;
			}
		},
	};
}

/**
 * How `nvx` is started: with a stdin or not, for a guest that owns nothing shared, and how long it
 * waits first (a start tried again).
 */
export type StartOptions = {
	stdin: "pipe" | "ignore";
	open?: boolean;
	delayMs?: number;
	/** The pool it joins before it starts anything: an agent's (see `resourcePool`). */
	pool?: PoolJoin;
};

/** Why this machine can't run microVMs, with the fix where there is one. */
export type Unsupported = Extract<NvxSupport, { supported: false }>;

/** How `startVm` starts `nvx`, and who hears what happens to its microVM. */
export type VmOptions = {
	/** Stands in for `nvx` in tests: what starts the command line. */
	start?: (program: string, words: string[], launch: StartOptions) => Spawned;
	/** Hears of a microVM that didn't start and is started again. */
	retrying?: (detail: string) => void;
	/**
	 * Hears, before the launch ends, that this machine can't run microVMs any more: OpenVMM wasn't
	 * allowed to open the hypervisor's device, as when logind took back a login's access to
	 * /dev/kvm. Nothing more starts until it can (see `connect`).
	 */
	unsupported?: (problem: Unsupported) => void;
	/** What those words read of the machine (`joinedLater`); the machine itself unless said. */
	host?: Pick<SupportHost, "joinedLater">;
	/** The pool an agent's microVM joins, where the machine holds them to its limits together. */
	pool?: PoolJoin;
	/**
	 * What it was let in as, which its record keeps with what it boots with, so a later connector
	 * that can't end it holds that room (see `endOrphans`).
	 */
	kind?: AgentKind;
};

/** What a microVM is built from: NVX and the hypervisor. */
export type NvxSetup = {
	artifacts: NvxArtifacts;
	hypervisor: Hypervisor;
};

export type SandboxOptions = {
	/** The connector's state directory. */
	directory: string;
	/** Chopin's origin, which every guest may reach through the proxy. */
	server: string;
	settings?: SandboxSettings;
	setup: NvxSetup;
	/** The machine's resources, which size every agent's microVM and let it in (see `resourcePool`). */
	pool: ResourcePool;
	/** How to make the image of each program an agent's command may start, by its file name. */
	recipes: Map<string, ImageRecipe>;
	/** Fetches what images are made from; `fetch` by default. */
	download?: Downloader;
	/** Hears that an image is being built, which takes minutes the first time: whose it is. */
	building?: (recipes: ImageRecipe[]) => void;
	/** Hears that another chopin on the base dir is building an image this one needs, and waits. */
	waiting?: (recipes: ImageRecipe[]) => void;
	/** Hears each host the proxy refuses, once, with why (see `proxyRoute`). */
	refused?: (host: string, port: number, why: string) => void;
	/** Hears of a microVM that didn't start and is started again. */
	retrying?: (detail: string) => void;
	/**
	 * Hears that a Planner's disk is readied for the image it boots on now, or why it couldn't be
	 * (see `refreshDisk`).
	 */
	refreshing?: (disk: string, why?: string) => void;
	/** Hears that this machine can't run microVMs any more, and why (see `VmOptions`). */
	unsupported?: (problem: Unsupported) => void;
	/** The machine as the support check reads it; the machine itself unless said. */
	host?: SupportHost;
	/** Stands in for `nvx` in tests: what starts the command line. */
	start?: (program: string, words: string[], launch: StartOptions) => Spawned;
	/** Stands in for the microVMs that make images, in tests (`vmBuilder`). */
	builder?: ImageBuilder;
	/**
	 * Whether the images no recipe here names go, as a connector that holds the base dir removes
	 * them. False for a check beside a running connector, whose images they may be.
	 */
	prune?: boolean;
};

/** The connector's records of the microVMs it started, which a connector that died left behind. */
function launchesFolder(base: string) {
	return join(base, "nvx", "launches");
}

/**
 * A microVM a connector that died left, which `endOrphans` couldn't end: its record, its process
 * group, and what it was let in as, where its record says (an older one doesn't).
 */
export type Orphan = {
	record: string;
	pid: number;
	start?: string;
	kind?: AgentKind;
	memoryMib?: number;
	run?: string;
};

/** Whether any process is left in process group `pgid`. */
function groupLeft(pgid: number) {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Whether process `pid` is this state directory's `nvx`, as its command line says (its launcher
 * names the `nvx` in `<base>/nvx`): a record from before its start was kept is known by that.
 */
function runsNvxOf(pid: number, base: string) {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
			.some(word => word.startsWith(`${join(base, "nvx")}/`));
	} catch {
		return false;
	}
}

/**
 * Ends what a connector that died left running: each recorded `nvx` process group, OpenVMM in it,
 * whose connector is gone, and removes the records with the folder each `nvx` kept in the temporary
 * directory. A process is ended only while it is still the one recorded (`processStart`'s id,
 * recorded as it started), or, for a record from before its start was kept, while its command line
 * is this state directory's `nvx`: a number reused since, after a restart or days later, is never
 * signalled. A launch of a chopin still running beside this one on the state directory (the
 * service, while a terminal's `service install` checks the agent) is left alone. Resolves with the
 * microVMs it couldn't end, still running `endedWithinMs` after it ended them, whose records it
 * keeps: the room they take is held (see `ResourcePool.hold`) until they are gone.
 */
export async function endOrphans(
	base: string,
	probe: StartProbe = processStart(),
	endedWithinMs = 5_000,
): Promise<Orphan[]> {
	let folder = launchesFolder(base);
	let names: string[];
	try {
		names = readdirSync(folder);
	} catch {
		return [];
	}
	let same = async (pid: unknown, start: unknown) =>
		typeof pid === "number" && pid > 1 && typeof start === "string"
		&& (await probe(pid).catch(() => undefined))?.id === start;
	let left: Orphan[] = [];
	for (let name of names) {
		let record = join(folder, name, "launch.json");
		let launch: {
			pid?: unknown;
			start?: unknown;
			owner?: unknown;
			ownerStart?: unknown;
			run?: unknown;
			kind?: unknown;
			memoryMib?: unknown;
		};
		try {
			launch = JSON.parse(readFileSync(record, "utf8"));
		} catch {
			// No record: an interrupted start, or one of another chopin's still being made.
			let made = statSync(join(folder, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;
			if (Date.now() - made < 60_000) continue;
			rmSync(join(folder, name), { recursive: true, force: true });
			continue;
		}
		let { owner } = launch;
		if (typeof owner === "number" && owner !== process.pid) {
			// Its chopin still runs: by its recorded start where there is one, else by its number.
			if (launch.ownerStart === undefined ? alive(owner) : await same(owner, launch.ownerStart)) {
				continue;
			}
		}
		let pid = launch.pid;
		let ours = typeof pid === "number" && pid > 1
			&& (launch.start === undefined
				? groupLeft(pid) && runsNvxOf(pid, base)
				: await same(pid, launch.start));
		if (ours) {
			try {
				process.kill(-(pid as number), "SIGKILL");
			} catch { /* Gone already. */ }
			for (let until = Date.now() + endedWithinMs; groupLeft(pid as number);) {
				if (Date.now() >= until) break;
				await Bun.sleep(50);
			}
			if (groupLeft(pid as number)) {
				left.push({
					record: join(folder, name),
					pid: pid as number,
					...typeof launch.start === "string" ? { start: launch.start } : {},
					...launch.kind === "build" || launch.kind === "planner" ? { kind: launch.kind } : {},
					...typeof launch.memoryMib === "number" && launch.memoryMib > 0
						? { memoryMib: launch.memoryMib }
						: {},
					...typeof launch.run === "string" ? { run: launch.run } : {},
				});
				continue;
			}
		}
		if (typeof launch.run === "string" && RUN_FOLDER.test(basename(launch.run))) {
			removeRunFolder(launch.run);
		}
		rmSync(join(folder, name), { recursive: true, force: true });
	}
	return left;
}

/** How often a microVM `endOrphans` couldn't end is looked at again, to give its room back. */
const ORPHAN_CHECK_MS = 10_000;

/**
 * Holds the room of each microVM `endOrphans` couldn't end in `pool`, by what it was let in as (else
 * a build of the size one boots with now), until a look every `everyMs` finds it gone, when its
 * record and run folder go too. Returns a function that stops looking.
 */
export function holdOrphans(
	orphans: Orphan[],
	pool: Pick<ResourcePool, "hold" | "applied">,
	/** The state directory whose `nvx` they ran. */
	base: string,
	probe: StartProbe = processStart(),
	everyMs = ORPHAN_CHECK_MS,
) {
	if (!orphans.length) return () => {};
	let held = orphans.map(orphan => {
		let kind = orphan.kind ?? "build";
		let memoryMib = orphan.memoryMib ?? pool.applied().sizes?.[kind].memoryMib ?? 0;
		return { orphan, release: pool.hold(kind, memoryMib) };
	});
	let looking = false;
	let timer = every("check on microVMs a connector left", everyMs, async () => {
		if (looking) return;
		looking = true;
		try {
			await settleOrphans();
		} finally {
			looking = false;
		}
		if (!held.length) clearInterval(timer);
	});
	let settleOrphans = async () => {
		let still: typeof held = [];
		for (let entry of held) {
			let { orphan } = entry;
			// Its leader may be gone while OpenVMM, in its group, still runs: that group is still the
			// orphan's until no process is left in it, unless its number now names another process:
			// one that started at another time, or, recorded before its start was kept, one that isn't
			// this state directory's nvx.
			let probed = await probe(orphan.pid).catch(() => undefined);
			let reused = probed !== undefined
				&& (orphan.start === undefined
					? !runsNvxOf(orphan.pid, base)
					: probed.id !== orphan.start);
			let there = groupLeft(orphan.pid) && !reused;
			if (there) {
				still.push(entry);
				continue;
			}
			entry.release();
			if (orphan.run && RUN_FOLDER.test(basename(orphan.run))) removeRunFolder(orphan.run);
			removeQuietlySync(orphan.record, true);
		}
		held = still;
	};
	timer.unref?.();
	return () => clearInterval(timer);
}

/** What `nvx sandbox run` calls the folder it keeps in the temporary directory for one run. */
const RUN_FOLDER = /^nvx-sandbox-run-[0-9a-f]+$/;

/**
 * The folder `nvx` keeps for a run, from the OpenVMM command line it prints as it starts one, where
 * OpenVMM's report and log are: `--microvm-report <folder>/outcome.json`. Undefined for a line that
 * names none.
 */
export function runFolderOf(line: string) {
	let match = /--microvm-report[ =](?:"([^"]+)"|'([^']+)'|(\S+))/.exec(line);
	let report = match?.[1] ?? match?.[2] ?? match?.[3];
	if (!report) return undefined;
	let folder = posix.dirname(report);
	return RUN_FOLDER.test(posix.basename(folder)) ? folder : undefined;
}

/**
 * Removes a run's folder of `nvx`'s. One that can't go at once is tried again for a few seconds;
 * one that still can't is left to the next sweep.
 */
function removeRunFolder(path: string) {
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		background(
			"remove a run's folder",
			rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}),
		);
	}
}

/**
 * Where `nvx` keeps its runs' folders: the temporary directory as Rust finds it (`std::env::temp_dir`),
 * which is `TMPDIR` alone, where Node's would read `TMP` and `TEMP` too. Every launch's is there, a
 * guest launch's too (see `guests.ts`): `nvx` makes the VM's control socket in the run's folder, and
 * a unix socket's path must be shorter than 108 bytes, which a folder deep in the state directory
 * would pass, so that no microVM could start.
 */
export function nvxTemporary(env: Record<string, string | undefined> = process.env) {
	return env.TMPDIR || "/tmp";
}

/** The command lines of the processes running on this machine; undefined where they can't be read. */
async function commandLines(): Promise<string[] | undefined> {
	if (process.platform === "linux") {
		let entries = await readdir("/proc").catch(() => undefined);
		if (!entries) return undefined;
		let lines = await Promise.all(
			entries.filter(entry => /^\d+$/.test(entry)).map(entry =>
				readFile(`/proc/${entry}/cmdline`, "latin1").catch(() => "")
			),
		);
		return lines.filter(Boolean);
	}
	return undefined;
}

/**
 * Removes the folders `nvx sandbox run` kept in the temporary directory that no microVM uses any
 * more. `nvx` removes its own as a run ends by itself, but not one ended by force, as the
 * connector ends a launch it stops: that keeps OpenVMM's log and little else, and one is left for
 * each. A launch removes its own as it ends (see `startVm`); this finds those of a connector that
 * died first, or of an earlier `chopin`. Only the connector's user's folders are looked at, and a
 * folder is kept while a launch's record names it, while it is younger than a minute (an `nvx`
 * starting), or while a running process names it, as OpenVMM's command line does for its whole run:
 * a microVM of another chopin, on another base dir, or of anything else of the person's that runs
 * NVX. Where the processes can't be read, every folder is kept.
 */
export async function sweepRunFolders(
	base: string,
	temporary = nvxTemporary(),
	running: () => Promise<string[] | undefined> = commandLines,
) {
	let names: string[];
	try {
		names = readdirSync(temporary).filter(name => RUN_FOLDER.test(name));
	} catch {
		return;
	}
	if (!names.length) return;
	let recorded = new Set<string>();
	let launches = launchesFolder(base);
	let records: string[];
	try {
		records = readdirSync(launches);
	} catch {
		records = [];
	}
	for (let name of records) {
		try {
			let { run } = JSON.parse(readFileSync(join(launches, name, "launch.json"), "utf8")) as {
				run?: unknown;
			};
			if (typeof run === "string") recorded.add(basename(run));
		} catch { /* A launch still starting, which has no folder yet. */ }
	}
	let uid = process.getuid?.();
	let left = names.filter(name => {
		if (recorded.has(name)) return false;
		let stat = lstatSync(join(temporary, name), { throwIfNoEntry: false });
		return !!stat && stat.isDirectory() && (uid === undefined || stat.uid === uid)
			&& Date.now() - stat.mtimeMs > 60_000;
	});
	if (!left.length) return;
	let lines = await running();
	if (!lines) return;
	for (let name of left) {
		if (lines.some(line => line.includes(name))) continue;
		removeRunFolder(join(temporary, name));
	}
}

/** This process's start, as `processStart` reads it, asked once. */
let ownStart: Promise<string | undefined> | undefined;

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** How `nvx` starts on Linux: as it is. */
export const NVX_LAUNCHER = 'exec "$0" "$@"';

/**
 * How `nvx` starts for a guest of the layer's `nobody` (an image's build), which owns nothing
 * shared: OpenVMM makes what it asks for in its shares with the guest's modes narrowed by its own
 * umask, which is cleared, so it can write what it made. Only an image's build folder, in the
 * `0700` state directory, is shared with one.
 */
export const OPEN_NVX_LAUNCHER = `umask 000; ${NVX_LAUNCHER}`;

/**
 * How an agent's `nvx` joins the pool's cgroup (see `cgroupCap`) before it starts anything: its
 * shell writes itself into the `cgroup.procs` its first argument names, then becomes `nvx`, so
 * OpenVMM starts in the pool. One that can't join starts nothing.
 */
export const JOIN_POOL = 'echo $$ > "$1" || exit 125; shift; ';

/** What OpenVMM's log says when it couldn't set up a microVM's disk, as under heavy load it can't. */
export const IO_URING_FAILURE = "failed to set up io-uring";

/** What OpenVMM's log says when this machine's user may not open the hypervisor's device. */
export const DEVICE_DENIED =
	/failed to open file `(\/dev\/(?:kvm|mshv))`: Permission denied(?: \(os error \d+\))?/;

/** How many times one launch's microVM is started at most: once, and twice more after that. */
export const VM_STARTS = 3;

/** How long each start after the first waits before it starts, in milliseconds. */
export const START_AGAIN_MS = [500, 1_500];

/** The most of OpenVMM's log a start's failure says, in characters. */
const LOG_TAIL_CHARS = 1_000;

/** One start of a launch's microVM: one `nvx` process. */
type Attempt = {
	child: Spawned;
	/** Whether `nvx` printed the OpenVMM command line it starts (see `runFolderOf`). */
	launched: boolean;
	/** The folder `nvx` keeps for the run, which its launch line names. */
	run?: string;
	/** OpenVMM's log in it, open from the launch line on: `nvx` removes it as a failed start ends. */
	log?: number;
	/** Whether the guest said its workload starts (see `STARTED_LINE`). */
	started: boolean;
	/** What `nvx` said on stderr before then: its own words, as why a start failed. */
	said: Buffer[];
	/** The end of OpenVMM's log, read as a start that never started its workload exits. */
	tail: string;
	/** Why it didn't start, where that is that this machine can't run microVMs any more. */
	unsupported?: Unsupported;
	/** How it exited. */
	code: number | null;
	signal: NodeJS.Signals | null;
	/** Resolves once it has exited and its stdout and stderr have ended. */
	closed: Promise<void>;
};

/** The end of OpenVMM's log: its last fatal error with its causes, else its last lines. */
function logTail(fd: number | undefined): string {
	if (fd === undefined) return "";
	let text: string;
	try {
		let size = fstatSync(fd).size;
		let length = Math.min(size, 16_384);
		let buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		text = buffer.toString("utf8");
	} catch {
		return "";
	}
	let lines = text.split("\n").map(line => line.trim()).filter(Boolean);
	let fatal = lines.findLastIndex(line => line.startsWith("fatal error"));
	let tail = (fatal >= 0 ? lines.slice(fatal) : lines.slice(-5)).join(" / ");
	return tail.length > LOG_TAIL_CHARS ? `…${tail.slice(-LOG_TAIL_CHARS)}` : tail;
}

/**
 * Starts the microVM `spec` describes: its writable folders made and opened to the guest, its
 * environment in a private file `nvx` reads, and a record of its process group, which a connector
 * that died leaves for the next to end (see `endOrphans`). The record names the folder `nvx` keeps
 * in the temporary directory too. All of them go when the launch ends, however it ends.
 *
 * What it returns is the launch, not one `nvx`: OpenVMM sometimes fails to start a microVM under
 * heavy load, saying `IO_URING_FAILURE` in its log, and such a start is tried again, up to
 * `VM_STARTS` times in all, after a short wait. Only a start whose workload never started is: the
 * guest says the workload starts on its stdout before it runs it (`STARTED_LINE`), and until then
 * nothing of the launch's stdin reaches the guest and nothing of `nvx`'s stderr reaches the
 * caller, so an agent never sees two starts. A start that fails for good says why on stderr, with
 * the end of OpenVMM's log, which `nvx` ends its own error with too.
 *
 * The wait before a new start is in that start's own process group (`delayMs`), so a caller that
 * ends the launch's process group meanwhile ends it.
 */
export function startVm(
	spec: VmSpec,
	setup: NvxSetup,
	base: string,
	stdin: "pipe" | "ignore",
	options: VmOptions = {},
): Spawned {
	let start = options.start ?? startNvx;
	makeWritable(spec);
	let folder = join(launchesFolder(base), randomBytes(8).toString("hex"));
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	let file = join(folder, "environment.json");
	writeFileSync(file, environmentFile(spec.environment), { mode: 0o600 });
	let words = nvxArguments(spec, setup.artifacts, setup.hypervisor, file);
	let current: Attempt | undefined;
	let starts = 0;
	let stopped = false;
	let settled = false;
	/** What the launch's stdin was given before its workload started, and whether it was ended. */
	let queue: Buffer[] = [];
	let ending = false;
	let record: Record<string, unknown> = {};
	let save = (attempt: Attempt, fields: Record<string, unknown>) => {
		if (attempt !== current || !existsSync(folder)) return;
		Object.assign(record, fields);
		writeFileSync(join(folder, "launch.json"), JSON.stringify(record), { mode: 0o600 });
	};
	let input = stdin === "pipe"
		? new Writable({
			write(chunk: Buffer, _encoding, done) {
				if (current?.started) current.child.stdin?.write(chunk);
				else queue.push(chunk);
				done();
			},
			final(done) {
				if (current?.started) current.child.stdin?.end();
				else ending = true;
				done();
			},
		})
		: null;
	let launch = Object.assign(new EventEmitter(), {
		stdin: input,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(signal?: NodeJS.Signals | number) {
			stopped = true;
			return current?.child.kill(signal) ?? false;
		},
	});
	Object.defineProperty(launch, "pid", { enumerable: true, get: () => current?.child.pid });
	let release = (attempt: Attempt) => {
		if (attempt.log !== undefined) {
			try {
				closeSync(attempt.log);
			} catch { /* Closed already. */ }
			attempt.log = undefined;
		}
		if (attempt.run) removeRunFolder(attempt.run);
	};
	let started = (attempt: Attempt) => {
		attempt.started = true;
		launch.emit("workload");
		for (let chunk of attempt.said) launch.stderr.write(chunk);
		attempt.said = [];
		for (let chunk of queue) attempt.child.stdin?.write(chunk);
		queue = [];
		if (ending) attempt.child.stdin?.end();
	};
	/** The launch ends with `attempt`, the last start of its microVM. */
	let settle = async (attempt: Attempt, errored = false) => {
		if (settled) return;
		settled = true;
		launch.exitCode = attempt.code;
		launch.signalCode = attempt.signal;
		if (!errored) launch.emit("exit", attempt.code, attempt.signal);
		await attempt.closed;
		if (!attempt.started) {
			let said = Buffer.concat(attempt.said).toString("utf8").trim();
			let log = attempt.tail || logTail(attempt.log);
			if (attempt.unsupported) {
				launch.stderr.write(
					`${unsupportedWords(attempt.unsupported).join(" ")} (OpenVMM: ${
						DEVICE_DENIED.exec(log)?.[0]
					})\n`,
				);
			} else if (attempt.code !== null && attempt.code !== 0 && log) {
				// `nvx` ends its error with the end of OpenVMM's log, said already.
				let own = said.replace(/; OpenVMM's log ends with: [^\n]*/, "");
				launch.stderr.write(
					`The microVM didn't start${starts > 1 ? ` after ${starts} tries` : ""}: ${log}${
						own ? ` (nvx: ${own.split(/\s*\n\s*/).join(" ")})` : ""
					}\n`,
				);
			} else if (said) launch.stderr.write(`${said}\n`);
			input?.destroy();
		}
		release(attempt);
		removeQuietlySync(folder, true);
		launch.stdout.end();
		launch.stderr.end();
		launch.emit("close", attempt.code, attempt.signal);
	};
	let begin = (delayMs: number) => {
		let child = start(setup.artifacts.nvx, words, {
			stdin,
			open: !spec.image,
			...delayMs ? { delayMs } : {},
			...options.pool ? { pool: options.pool } : {},
		});
		starts++;
		let attempt: Attempt = {
			child,
			launched: false,
			started: false,
			said: [],
			tail: "",
			code: null,
			signal: null,
			closed: new Promise(resolve => {
				child.once("close", () => resolve());
				child.once("error", () => resolve());
			}),
		};
		current = attempt;
		if (child.pid) {
			let pid = child.pid;
			record = {
				pid,
				owner: process.pid,
				memoryMib: spec.memoryMib,
				...options.kind ? { kind: options.kind } : {},
				...spec.disk ? { disk: spec.disk } : {},
			};
			save(attempt, {});
			// What identifies it and this process, so a later connector ends only this process.
			let probe = processStart();
			ownStart ??= probe(process.pid).then(found => found?.id, () => undefined);
			background(
				"record a microVM's start",
				Promise.all([probe(pid).catch(() => undefined), ownStart]).then(([found, owner]) => {
					if (found) save(attempt, { start: found.id, ...owner ? { ownerStart: owner } : {} });
				}).catch(() => {}),
			);
		}
		child.stdin?.on("error", error => {
			if (attempt === current && attempt.started) input?.destroy(error);
		});
		let pending = "";
		child.stdout.on("data", (chunk: Buffer) => {
			if (attempt !== current) return;
			if (attempt.started) {
				launch.stdout.write(chunk);
				return;
			}
			// `nvx`'s launch line, then the guest's started line; anything else is the workload's own.
			pending += chunk.toString("latin1");
			for (;;) {
				let end = pending.indexOf("\n");
				let line = (end < 0 ? pending : pending.slice(0, end)).replace(/\r$/, "");
				if (end < 0 && (line.startsWith(">> ") || ">> ".startsWith(line))) return;
				if (end >= 0 && line === STARTED_LINE) {
					pending = pending.slice(end + 1);
				} else if (end >= 0 && line.startsWith(">> ") && !attempt.launched) {
					pending = pending.slice(end + 1);
					attempt.launched = true;
					attempt.run = runFolderOf(line);
					if (!attempt.run) continue;
					save(attempt, { run: attempt.run });
					try {
						attempt.log = openSync(join(attempt.run, "openvmm.log"), "r");
					} catch { /* Gone already: a start that failed at once. */ }
					continue;
				}
				break;
			}
			started(attempt);
			if (pending) launch.stdout.write(Buffer.from(pending, "latin1"));
			pending = "";
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (attempt !== current) return;
			if (attempt.started) launch.stderr.write(chunk);
			else attempt.said.push(chunk);
		});
		child.once("exit", (code, signal) => {
			attempt.code = code;
			attempt.signal = signal;
			if (attempt !== current) return;
			if (!attempt.started) attempt.tail = logTail(attempt.log);
			let denied = !attempt.started && code !== 0 && DEVICE_DENIED.exec(attempt.tail)?.[1];
			if (denied) {
				let device = denied as HypervisorDevice;
				attempt.unsupported = deviceDenied(device, options.host ?? systemSupportHost());
				options.unsupported?.(attempt.unsupported);
			}
			let again = !attempt.started && !stopped && code !== null && code !== 0
				&& starts < VM_STARTS && attempt.tail.includes(IO_URING_FAILURE);
			if (!again) {
				background("end a microVM's launch", settle(attempt));
				return;
			}
			release(attempt);
			options.retrying?.(
				`A microVM didn't start (OpenVMM: ${IO_URING_FAILURE}), so chopin starts it again (${
					starts + 1
				} of ${VM_STARTS}).`,
			);
			try {
				begin(START_AGAIN_MS[starts - 1] ?? 0);
			} catch (error) {
				launch.emit("error", error);
				background("end a microVM's launch", settle(attempt, true));
			}
		});
		child.once("error", error => {
			if (attempt !== current || settled) return;
			launch.emit("error", error);
			background("end a microVM's launch", settle(attempt, true));
		});
	};
	try {
		begin(0);
	} catch (error) {
		// A launch that never started leaves no tokens.
		rmSync(folder, { recursive: true, force: true });
		throw error;
	}
	return launch as unknown as Spawned;
}

/** A launch's start, once it may start, and what lets go of what it holds if it never does. */
export type Starter = { start(): Spawned; cancel(): void };

/**
 * A launch whose microVM starts once `starting` gives it its start: one that arrived while its image
 * was being made waits for that build, and one the machine's pool has no room for yet waits for
 * room. Until then its stdin is kept for the workload, a stop starts nothing and ends it at once
 * (`starting`'s signal ends its waits), and a start that can't be made (the build failed) ends it
 * with exit 1 and why on its stderr. Once started it is the microVM's launch.
 */
export function awaitingStart(
	stdin: "pipe" | "ignore",
	starting: (signal: AbortSignal) => Promise<Starter>,
): Spawned {
	let child: Spawned | undefined;
	let stopped: NodeJS.Signals | undefined;
	let waits = new AbortController();
	let queue: Buffer[] = [];
	let ending = false;
	let input = stdin === "pipe"
		? new Writable({
			write(chunk: Buffer, _encoding, done) {
				if (child) child.stdin?.write(chunk);
				else queue.push(chunk);
				done();
			},
			final(done) {
				if (child) child.stdin?.end();
				else ending = true;
				done();
			},
		})
		: null;
	let stop = (signal: NodeJS.Signals) => {
		if (stopped) return;
		stopped = signal;
		waits.abort(new Error("stopped"));
	};
	let launch = Object.assign(new EventEmitter(), {
		stdin: input,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(signal?: NodeJS.Signals | number) {
			if (child) return child.kill(signal);
			stop(typeof signal === "string" ? signal : "SIGTERM");
			return true;
		},
	});
	Object.defineProperty(launch, "pid", { enumerable: true, get: () => child?.pid });
	if (process.platform === "win32") {
		Object.assign(launch, {
			stopMicrovm(graceMs: number) {
				if (child) return child.stopMicrovm?.(graceMs) ?? Promise.resolve();
				stop("SIGTERM");
				return Promise.resolve();
			},
		});
	}
	let ended = false;
	let end = (code: number | null, signal: NodeJS.Signals | null, said?: string) => {
		if (ended) return;
		ended = true;
		if (said) launch.stderr.write(said);
		launch.exitCode = code;
		launch.signalCode = signal;
		launch.emit("exit", code, signal);
		launch.stdout.end();
		launch.stderr.end();
		input?.destroy();
		launch.emit("close", code, signal);
	};
	let failed = (error: unknown) => {
		if (stopped) return end(null, stopped);
		end(1, null, `${error instanceof Error ? error.message : String(error)}\n`);
	};
	background(
		"start a launch that waited for room",
		starting(waits.signal).then(starter => {
			if (stopped) {
				starter.cancel();
				return end(null, stopped);
			}
			let started: Spawned;
			try {
				started = starter.start();
			} catch (error) {
				return failed(error);
			}
			child = started;
			// Its close comes once what it printed has passed through.
			let flushed = Promise.all(
				[launch.stdout, launch.stderr].map(stream =>
					new Promise(resolve => stream.once("finish", resolve))
				),
			);
			started.stdout.pipe(launch.stdout);
			started.stderr.pipe(launch.stderr);
			for (let chunk of queue) started.stdin?.write(chunk);
			queue = [];
			if (ending) started.stdin?.end();
			started.once("exit", (code, signal) => {
				launch.exitCode = code;
				launch.signalCode = signal;
				launch.emit("exit", code, signal);
			});
			started.once("close", (code, signal) => {
				background("close a launch", flushed.then(() => launch.emit("close", code, signal)));
			});
			started.once("error", error => launch.emit("error", error));
			started.once("workload", () => launch.emit("workload"));
		}, failed),
	);
	return launch as unknown as Spawned;
}

/** `promise`, or a rejection as soon as `signal` ends, whichever comes first. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		let abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		let done = () => signal.removeEventListener("abort", abort);
		background(
			"hand on an answer",
			promise.then(value => {
				done();
				resolve(value);
			}, error => {
				done();
				reject(error);
			}),
		);
	});
}

/** Runs `spec`'s microVM to its end, as an image build or the start check does. */
export function runVm(
	spec: VmSpec,
	setup: NvxSetup,
	base: string,
	options: VmOptions = {},
): Promise<{ code: number | null; output: string }> {
	let child = startVm(spec, setup, base, "ignore", options);
	let output = "";
	child.stdout.on("data", chunk => output = (output + chunk).slice(-65_536));
	child.stderr.on("data", chunk => output = (output + chunk).slice(-65_536));
	return new Promise(resolve => {
		child.once("error", error => resolve({ code: null, output: output + error.message }));
		child.once("close", code => resolve({ code, output }));
	});
}

/** The guest's user: the connector's own, so it owns what is shared with it. */
export function guestUser(): GuestUser {
	return { uid: process.getuid!(), gid: process.getgid!() };
}

/**
 * How large a Planner's disk, or an image build's, may grow, in GiB: its file is sparse, so it
 * takes what it holds.
 */
export const DISK_GIB = 32;

/**
 * Makes a sparse ext4 image at `path`: the file made sparse on the host, which takes on disk only
 * what is written to it, then formatted in a microVM of the release's own layer, whose `mkfs.ext4`
 * needs nothing of the host's, without discards (a new sparse file has nothing to discard). A new
 * sparse file reads as zeros, which `mkfs.ext4` is told, so the guest's kernel never writes zeros
 * over its inode tables (half a GiB at 32 GiB). One that is there already is kept.
 */
export async function makeDisk(
	path: string,
	setup: NvxSetup,
	base: string,
	proxyPort: number,
	options: VmOptions = {},
) {
	if (existsSync(path)) return;
	let work = join(base, "nvx", "disks", randomBytes(6).toString("hex"));
	mkdirSync(work, { recursive: true });
	let made = join(work, "disk.ext4");
	try {
		writeFileSync(made, "");
		truncateSync(made, DISK_GIB * 1024 ** 3);
		// The guest that formats it is the layer's own `nobody`.
		chmodSync(work, 0o777);
		chmodSync(made, 0o666);
		let result = await runVm(
			{
				shares: [{ host: work, guest: "/out", mode: "rw" }],
				proxyPort,
				environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
				command: [
					"mkfs.ext4",
					"-q",
					"-F",
					"-m",
					"0",
					"-E",
					"lazy_itable_init=1,lazy_journal_init=1,assume_storage_prezeroed=1,nodiscard",
					"/out/disk.ext4",
				],
				cwd: "/tmp",
				memoryMib: 512,
				processors: 1,
				hostname: "chopin-disk",
			},
			setup,
			base,
			options,
		);
		if (result.code !== 0) {
			throw new Error(
				`Couldn't make a disk for a microVM (exit ${result.code}): ${
					result.output.trim().split("\n").at(-1) ?? ""
				}`,
			);
		}
		chmodSync(made, 0o600);
		renameSync(made, path);
		// No microVM has used it yet: any image may be the first it boots (see `refreshDisk`).
		writeFileSync(diskImage(path), `${FRESH_DISK}\n`, { mode: 0o600 });
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/**
 * The guest paths an agent image installs to (see `buildScript`). A guest that writes under them
 * (a tool it installs, an empty folder a failed install leaves) writes to the disk's upper layer,
 * whose copies hide what a later image puts at the same paths: a folder made there is opaque.
 */
export const IMAGE_OWNED_PATHS = [IMAGE_GUEST_PATH];

/** What `<disk>.image` says of a disk no microVM has booted on yet. */
const FRESH_DISK = "fresh";

/**
 * Whether `disk` may boot on `image` as it is: it was last booted on that image, or never. The
 * first boot of a fresh disk records the image now.
 */
export function diskCurrent(disk: string, image: AgentImage): boolean {
	let recorded: string;
	try {
		recorded = readFileSync(diskImage(disk), "utf8").trim();
	} catch {
		return false;
	}
	if (recorded === image.layer.uuid) return true;
	if (recorded !== FRESH_DISK) return false;
	writeDiskImage(disk, image);
	return true;
}

function writeDiskImage(disk: string, image: AgentImage) {
	let path = diskImage(disk);
	let temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${image.layer.uuid}\n`, { mode: 0o600 });
	renameSync(temporary, path);
}

/**
 * Whether a microVM another launch started may still have `disk`: a launch record naming it whose
 * `nvx` process is alive. A disk one is on is never changed.
 */
export function diskInUse(base: string, disk: string): boolean {
	let folder = launchesFolder(base);
	let names: string[];
	try {
		names = readdirSync(folder);
	} catch {
		return false;
	}
	return names.some(name => {
		try {
			let record = JSON.parse(readFileSync(join(folder, name, "launch.json"), "utf8")) as {
				pid?: unknown;
				disk?: unknown;
			};
			if (record.disk !== disk || typeof record.pid !== "number") return false;
			process.kill(record.pid, 0);
			return true;
		} catch {
			return false;
		}
	});
}

/**
 * The guest's script that removes from the ext4 disk at `disk` the upper layer's copies of `paths`,
 * whatever they hold, and keeps everything else on it. It replays the disk's journal first, takes
 * every inode under each path breadth first by number (so no name is parsed), frees them, unlinks
 * each path from its parent, and has `e2fsck` mend the counts that leaves.
 */
export function refreshScript(paths: readonly string[], disk: string): string {
	return [
		"set -eu",
		`D='${disk}'`,
		"F=/tmp/chopin-refresh",
		'mkdir -p "$F"',
		"check() {",
		"\tstatus=0",
		'\te2fsck -fy "$D" > "$F/fsck" 2>&1 || status=$?',
		'\t[ "$status" -le 2 ] || { tail -n 5 "$F/fsck" >&2; exit "$status"; }',
		"}",
		"check",
		'ino() { debugfs -R "stat $1" "$D" 2>/dev/null | sed -n "s/^Inode: \\([0-9]*\\).*/\\1/p" | head -n 1; }',
		': > "$F/kill"',
		': > "$F/unlink"',
		`for P in ${paths.map(path => `'/upper${path}'`).join(" ")}; do`,
		'\ttop=$(ino "$P")',
		'\t[ -n "$top" ] || continue',
		'\techo "$top" >> "$F/kill"',
		'\techo "unlink $P" >> "$F/unlink"',
		'\tlevel="$top"',
		'\twhile [ -n "$level" ]; do',
		'\t\t: > "$F/ls"',
		'\t\tfor i in $level; do echo "ls -p <$i>" >> "$F/ls"; done',
		'\t\tdebugfs -f "$F/ls" "$D" 2>/dev/null > "$F/listed"',
		`\t\tawk -F/ 'NF >= 7 && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-7]+$/ && $6 != "." && $6 != ".." { print $2, $3 }' "$F/listed" > "$F/children"`,
		`\t\tawk '{ print $1 }' "$F/children" >> "$F/kill"`,
		`\t\tlevel=$(awk 'substr($2, 1, 2) == "04" { print $1 }' "$F/children" | sort -un | tr '\\n' ' ')`,
		"\tdone",
		"done",
		'[ -s "$F/unlink" ] || exit 0',
		`sort -un "$F/kill" | awk '{ print "set_inode_field <" $1 "> links_count 0"; print "kill_file <" $1 ">" }' > "$F/commands"`,
		'cat "$F/unlink" >> "$F/commands"',
		'debugfs -w -f "$F/commands" "$D" > /dev/null 2>&1',
		"check",
	].join("\n");
}

/**
 * Readies a Planner's `disk` to boot on `image`. One last booted on another image, or from before
 * that was kept, loses its upper layer's copies of the image's paths (`IMAGE_OWNED_PATHS`), so the
 * new image's files show through, and keeps the rest: the Planner's clones, its home and what else
 * its guest wrote. A microVM of the release's own layer does it on a link to the disk, as `makeDisk`
 * formats one. The launch holds the disk (see `holdDisk`); one a microVM still has is left as it is.
 * True when it is ready; false when it couldn't be, which the next launch tries again.
 */
export async function refreshDisk(
	disk: string,
	image: AgentImage,
	base: string,
	run: (spec: VmSpec) => Promise<{ code: number | null; output: string }>,
	proxyPort: number,
): Promise<{ ready: true } | { ready: false; why: string }> {
	if (diskInUse(base, disk)) return { ready: false, why: "a microVM still has it" };
	let work = join(base, "nvx", "disks", randomBytes(6).toString("hex"));
	mkdirSync(work, { recursive: true });
	let linked = join(work, "disk.ext4");
	try {
		linkSync(disk, linked);
		// The guest that mends it is the layer's own `nobody`.
		chmodSync(work, 0o777);
		chmodSync(linked, 0o666);
		let result = await run({
			shares: [{ host: work, guest: "/out", mode: "rw" }],
			proxyPort,
			environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
			command: ["/bin/sh", "-c", refreshScript(IMAGE_OWNED_PATHS, "/out/disk.ext4")],
			cwd: "/tmp",
			memoryMib: 512,
			processors: 1,
			hostname: "chopin-disk",
		});
		if (result.code !== 0) {
			return {
				ready: false,
				why: `exit ${result.code}: ${result.output.trim().split("\n").at(-1) ?? ""}`,
			};
		}
		writeDiskImage(disk, image);
		return { ready: true };
	} catch (error) {
		return { ready: false, why: error instanceof Error ? error.message : String(error) };
	} finally {
		try {
			chmodSync(disk, 0o600);
		} catch { /* Gone, or never linked. */ }
		rmSync(work, { recursive: true, force: true });
	}
}

/**
 * Where an agent's start check runs in its microVM: an empty folder in the state directory, which a
 * guest only reads. It needs nothing of a checkout, and never the home folder, which holds the state
 * directory and everything a person keeps.
 */
export function checkFolder(base: string) {
	let folder = join(base, "nvx", "check");
	mkdirSync(folder, { recursive: true });
	return folder;
}

/**
 * How long a download waits for its server to answer (redirects included), and then for each next
 * part of its file: a mirror that takes the request and sends nothing, or stops partway, is given up
 * on, so the next source is tried rather than waited on for good.
 */
export const DOWNLOAD_LIMITS = { answerMs: 30_000, idleMs: 30_000 };

/**
 * Fetches `url` into `path`. A failure says the URL, and whether its server answered with an
 * error, couldn't be reached, didn't answer in time or stopped sending: an image's build says it
 * as it stops. Nothing of a download that failed is left at `path`.
 */
export async function fetchTo(url: string, path: string, limits = DOWNLOAD_LIMITS) {
	let abort = new AbortController();
	let late: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let deadline = (ms: number, why: string) => {
		clearTimeout(timer);
		timer = later("give up on a download", ms, () => {
			late = why;
			abort.abort();
		});
	};
	let failed = (error: unknown) =>
		new Error(
			`Couldn't download ${url} (${
				late ?? (error instanceof Error ? error.message : String(error))
			}).`,
		);
	deadline(limits.answerMs, `no answer within ${limits.answerMs / 1000} s`);
	try {
		let response: Response;
		try {
			response = await fetch(url, { redirect: "follow", signal: abort.signal });
		} catch (error) {
			throw failed(error);
		}
		if (!response.ok || !response.body) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`Couldn't download ${url} (${response.status}).`);
		}
		let file = await open(path, "w");
		let bytes = 0;
		let waiting = () =>
			deadline(
				limits.idleMs,
				`nothing came for ${limits.idleMs / 1000} s ${
					bytes ? `after its first ${bytes} bytes` : "after it answered"
				}`,
			);
		try {
			waiting();
			for await (let part of response.body) {
				await file.write(part);
				bytes += part.byteLength;
				waiting();
			}
		} catch (error) {
			throw failed(error);
		} finally {
			await file.close();
		}
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The guest starts nothing but `nvx`'s own command line, with the environment in a private file.
 * A start that waits first waits in its own process group (see `startVm`).
 */
export function startNvx(program: string, words: string[], launch: StartOptions): Spawned {
	let procs = launch.pool?.procs;
	let launcher = `${launch.delayMs ? `sleep ${launch.delayMs / 1000}; ` : ""}${
		procs ? JOIN_POOL : ""
	}${launch.open ? OPEN_NVX_LAUNCHER : NVX_LAUNCHER}`;
	return spawn("/bin/sh", ["-c", launcher, program, ...procs ? [procs] : [], ...words], {
		stdio: [launch.stdin, "pipe", "pipe"],
		// Its own process group, with OpenVMM in it, so ending the launch ends the microVM.
		detached: true,
	}) as Spawned;
}

/**
 * The machine's microVMs: every launch in an NVX guest of its own, its only way out the allow-list
 * proxy on loopback, through which it reaches Chopin, the hosts it may and the AI relay.
 */
export async function createSandbox(options: SandboxOptions): Promise<Sandbox> {
	let settings = options.settings ?? {};
	let { setup, directory } = options;
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	// The state directory keeps what guests may write from the host's other users.
	chmodSync(directory, statSync(directory).mode & 0o700);
	// What a connector that died left and couldn't be ended keeps its room until it is gone.
	let stopHolding = holdOrphans(await endOrphans(directory), options.pool, directory);
	await sweepRunFolders(directory);
	// Before anything is started that would have to be stopped again were it to fail.
	let bridge = await guestBridge(directory);
	let aiRelay = startAiRelay({ reachedAs: HOST_NAME });
	let hosts = [...allowedHosts(options.server, settings.hosts), aiRelay.host];
	let proxy: Proxy = await startProxy({
		hosts,
		refused: (name, port, why) => options.refused?.(name, port, why),
	});
	let vm: VmOptions = {
		...options.start ? { start: options.start } : {},
		...options.retrying ? { retrying: options.retrying } : {},
		...options.unsupported ? { unsupported: options.unsupported } : {},
		...options.host ? { host: options.host } : {},
	};
	let images: ImageStore;
	try {
		images = await imageStore(options.recipes, {
			base: directory,
			layer: setup.artifacts.layer.uuid,
			user: guestUser(),
			builder: options.builder ?? vmBuilder({
				base: directory,
				layer: setup.artifacts.layer,
				user: guestUser(),
				run: spec => runVm(spec, setup, directory, vm),
				makeDisk: path => makeDisk(path, setup, directory, proxy.port, vm),
				download: options.download ?? fetchTo,
				proxyPort: proxy.port,
			}),
			...options.building ? { building: options.building } : {},
			...options.waiting ? { waiting: options.waiting } : {},
		});
		// Every image a launch here may need, ready before anything starts.
		await images.ready();
		if (options.prune !== false) await pruneImages(directory, images.keys());
	} catch (error) {
		stopHolding();
		await proxy.close();
		await aiRelay.close();
		throw error;
	}
	return {
		report: { engine: "nvx", hypervisor: setup.hypervisor },
		spawn(launch) {
			let program = guestProgram(
				launch.command[programAt(launch.command)] ?? "",
				process.platform,
			);
			if (!images.has(program)) {
				throw new SandboxRefused(
					`Not run: chopin has no image with ${program || "this command"} for its microVM.`,
				);
			}
			let { pool } = options;
			/** Its microVM, sized as it was let into the pool, which it holds until it boots. */
			let start = (image: AgentImage, admission: Admission) => {
				let child: Spawned;
				try {
					child = startVm(
						vmSpec(launch, {
							base: directory,
							image,
							proxyPort: proxy.port,
							// A guest launch shares no folder with the owner's launches.
							...settings.writable && !launch.guest ? { writable: settings.writable } : {},
							...settings.hidden ? { hidden: settings.hidden } : {},
							files: [{ host: bridge, guest: GUEST_BRIDGE_PATH }],
							size: admission.size,
							hosts,
						}),
						setup,
						directory,
						launch.stdin,
						{ ...vm, ...pool.join ? { pool: pool.join } : {}, kind: launch.kind },
					);
				} catch (error) {
					admission.ended();
					throw error;
				}
				child.once("workload", admission.booted);
				child.once("close", admission.ended);
				return child;
			};
			let image = images.found(program);
			let { what, kind } = launch;
			let disk = launch.disk;
			let current = !disk || !!image && diskCurrent(disk, image);
			let admitted = image && current ? pool.admitNow(kind, what) : undefined;
			if (image && admitted) return start(image, admitted);
			// Its image gone since it was made, or being made again, it waits for that one build, with
			// every other launch that wants it meanwhile; a disk last booted on another image is readied
			// for this one; then, or at once, it waits for room in the pool, which ends it after
			// `ADMIT_WAIT_MS`.
			return awaitingStart(launch.stdin, async signal => {
				let made = image ?? await until(images.image(program), signal);
				if (disk && !diskCurrent(disk, made)) {
					options.refreshing?.(disk);
					let refreshed = await refreshDisk(
						disk,
						made,
						directory,
						spec => runVm(spec, setup, directory, vm),
						proxy.port,
					);
					if (!refreshed.ready) options.refreshing?.(disk, refreshed.why);
				}
				let admission = await pool.admit({ kind, ...what ? { what } : {}, signal });
				return { start: () => start(made, admission), cancel: admission.ended };
			});
		},
		aiRelay,
		bridge: guestBridgeCommand(),
		work: GUEST_WORK,
		makeDisk: path => makeDisk(path, setup, directory, proxy.port, vm),
		guestEnvironment: {
			HTTPS_PROXY: `http://10.0.0.1:${proxy.port}`,
			HTTP_PROXY: `http://10.0.0.1:${proxy.port}`,
			NO_PROXY: GUEST_NO_PROXY,
			no_proxy: GUEST_NO_PROXY,
			NODE_USE_ENV_PROXY: "1",
		},
		reached: value => hostLoopbackInGuest(value, hosts),
		allow(entry) {
			let allowed = allowedEntry(entry);
			if (allowed && !hosts.includes(allowed)) hosts.push(allowed);
		},
		close: async () => {
			stopHolding();
			await proxy.close();
			await aiRelay.close();
		},
	};
}

/**
 * NVX where the connector keeps it, or where `CHOPIN_NVX_ROOT` names an extracted package (a
 * machine without the network, or a build of one's own).
 */
export function installedArtifacts(
	directory: string,
	env: Record<string, string | undefined> = process.env,
): NvxArtifacts | undefined {
	let root = env.CHOPIN_NVX_ROOT;
	if (root) return artifactsAt(root);
	let at = nvxDirectory(directory);
	return existsSync(join(at, ".verified")) ? artifactsAt(at) : undefined;
}

/**
 * What `chopin status` and Chopin hear of where this machine's agents run: NVX on its hypervisor,
 * or why it can't, with the fix.
 */
export function machineReport(
	host: SupportHost = systemSupportHost(),
	options: { pool?: boolean } = {},
): SandboxReport {
	let support = machineSupport(host, options);
	return support.supported
		? support.report
		: { engine: "none", reason: support.reason, ...support.fix ? { fix: support.fix } : {} };
}

/** What a Linux pool machine that can't run Chopin's work says first. */
export const MXC_POOL_LEAD =
	"This pool machine can't run Chopin's work: Chopin runs each of its agents in an MXC sandbox of its own, which this machine can't make.";

/** What every refusal of a Windows machine that can't run Chopin's work starts with. */
export const WINDOWS_UNSUPPORTED_LEAD =
	"This machine can't run Chopin's work: Chopin runs each agent "
	+ "in a Windows session of its own, which needs Windows 11 26H2 or later.";

/**
 * Whether this machine can run Chopin's work, and how: on Linux in NVX microVMs, on Windows in a
 * Windows session of its own for each agent (whether this Windows can make them is asked of it
 * once its tools are installed, see `openMachineSandbox`).
 */
export function machineSupport(
	host: SupportHost,
	options: { pool?: boolean } = {},
):
	| { supported: true; report: Exclude<SandboxReport, { engine: "none" }> }
	| Extract<NvxSupport, { supported: false }>
{
	// A Linux pool machine runs each launch in an MXC sandbox, which needs no hypervisor; whether this
	// machine's MXC can hold launches apart is asked of it as its sandbox opens.
	if (options.pool && host.platform === "linux") {
		// Its agents' tools run on the pinned Node.js, which is x86_64's.
		return host.arch === "x64"
			? { supported: true, report: { engine: "mxc" } }
			: {
				supported: false,
				lead: MXC_POOL_LEAD,
				reason: `This machine is ${host.arch}; a Linux pool machine runs on x86_64.`,
			};
	}
	if (host.platform === "win32") {
		return host.arch === "x64" || host.arch === "arm64"
			? { supported: true, report: { engine: "windows" } }
			: {
				supported: false,
				lead: WINDOWS_UNSUPPORTED_LEAD,
				reason: `This machine is ${host.arch}.`,
			};
	}
	let support = nvxSupport(host);
	return support.supported
		? { supported: true, report: { engine: "nvx", hypervisor: support.hypervisor } }
		: support;
}

/** How this machine runs agents; throws `MachineUnsupported` when it can't. */
export function requireSupport(
	host: SupportHost = systemSupportHost(),
	options: { pool?: boolean } = {},
) {
	let support = machineSupport(host, options);
	if (!support.supported) throw new MachineUnsupported(support);
	return support.report;
}
