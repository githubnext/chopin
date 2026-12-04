import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import type { RunInput } from "@chopin/experiment";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { userHome } from "./home";
import { gitAsync, gitSync, type Repository, repositoryAt } from "./git-host";
import { removePlantedRedirects } from "./git-directories";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import type { WaitingLaunch } from "./resources";
import { redacted } from "./terminal-text";

export function git(cwd: string, ...args: string[]): string {
	let result = gitSync(args, { cwd, timeout: 120_000 });
	if (result.status !== 0) {
		throw new Error(`Git ${args[0]} failed: ${result.stderr || result.error?.message}`);
	}
	return result.stdout.trim();
}

/**
 * The checkout at `path`: its root, GitHub repository, commit and branch. What stops it says what
 * to do, since `chopin connect` is often the first thing run in a new folder.
 */
export async function workspace(path: string) {
	let again = "then run this command again.";
	let top: string;
	try {
		top = git(path, "rev-parse", "--show-toplevel");
	} catch (error) {
		if (!Bun.which("git", { PATH: process.env.PATH ?? "" })) {
			throw new Error(
				`git isn't installed, so nothing was paired or connected. Install git, ${again}`,
				{ cause: error },
			);
		}
		throw new Error(
			`${path} isn't inside a git checkout, so nothing was paired or connected. Give --checkout `
				+ "the folder of a clone from GitHub, or leave it out to clone each repository as work "
				+ `needs it; ${again}`,
			{ cause: error },
		);
	}
	let root = await realpath(top);
	let origin = "";
	try {
		origin = git(root, "remote", "get-url", "origin");
	} catch { /* Said below, as for an origin elsewhere. */ }
	let match = origin.match(/(?:github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?$/i);
	if (!match) {
		throw new Error(
			`${root}'s origin ${origin ? `(${redacted(origin)}) ` : ""}isn't a github.com repository, `
				+ "so Chopin can't connect it. Check it with `git remote -v`; Chopin connects clones of "
				+ "GitHub repositories.",
		);
	}
	let commit: string;
	try {
		commit = git(root, "rev-parse", "HEAD");
	} catch {
		throw new Error(`${root} has no commits yet. Commit once with \`git commit\`, ${again}`);
	}
	return {
		root,
		repository: match[1]!,
		commit,
		branch: git(root, "branch", "--show-current") || undefined,
	};
}

/**
 * Where the machine token, locks and worktrees live: `--base-dir`, CHOPIN_HOME, or the default, where
 * it really is. A link in its path (a home folder whose `~/.local` is a link to another disk) is
 * followed, so every path under it, which its microVMs are given, is one they have. On Windows it is
 * taken as given, never followed: there a link in it is refused (`secureState`), as one another
 * account made could lead chopin's token into a folder of its choosing.
 */
export function stateDirectory() {
	let given = process.env.CHOPIN_HOME || process.env.CHOPIN_CONNECTOR_STATE_DIR
		|| join(
			process.env.XDG_STATE_HOME ?? join(userHome(), ".local", "state"),
			"chopin",
			"connector",
		);
	return process.platform === "win32" ? resolve(given) : realFolder(given);
}

/** `path` where it really is: the links among the folders of it that exist followed. */
function realFolder(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		let parent = dirname(path);
		return parent === path ? path : join(realFolder(parent), basename(path));
	}
}

/**
 * Where a run's or a Planner's tokens are kept: `<worktree>.tokens`, a folder of that launch alone.
 * A sandbox is given the folder, not the files in it, because a token is renewed by replacing its
 * file and only a folder shows the new one.
 */
export function tokenFolder(worktree: string) {
	return `${worktree}${TOKENS}`;
}

/** What `tokenFolder` adds to a worktree's path. */
const TOKENS = ".tokens";

/**
 * Where a run keeps, for its owner alone, the whole of each permission question of its agent's that
 * was too long to show in the terminal: `<worktree>.permissions`, which no launch is given.
 */
export function permissionFolder(worktree: string) {
	return `${worktree}.permissions`;
}

/**
 * Where a run's agent, or a Planner backend, keeps its state when it runs on people's AI accounts in
 * Chopin: `<worktree>.agent`, a folder of that launch alone, in place of the owner's agents' own. It
 * stays with the worktree for inspection, and goes with it.
 */
export function agentFolder(worktree: string) {
	return `${worktree}.agent`;
}

/**
 * Whether `name`, a folder beside worktrees, is the token folder `tokenFolder` makes for one, the
 * agent state folder `agentFolder` makes for one, or the folder `permissionFolder` makes for one,
 * rather than a worktree: a worktree's name is a segment of a document or attempt id, which never
 * ends so.
 */
function isTokenFolder(name: string) {
	return [TOKENS, ".agent", ".permissions"].some(ending =>
		name.length > ending.length && name.endsWith(ending)
	);
}

/**
 * The token files an earlier release kept beside a worktree, before tokens had a folder of their
 * own: `<worktree>.github-token` and, for a Planner, `<worktree>.planner-token`. A run's was named
 * for its attempt, which is its worktree's name. This release never writes them, and a machine
 * upgraded from that one has them until their run is removed.
 */
function legacyTokenFiles(worktree: string) {
	return [`${worktree}.github-token`, `${worktree}.planner-token`];
}

/** A path segment made only of characters safe in any file system, never `.` or `..`. */
export function segment(value: string) {
	let safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
	return /^\.*$/.test(safe) ? `_${safe}` : safe;
}

/**
 * The folder of a repository's Planner worktrees, `<base>/planners/<owner>/<repo>`, made private
 * (0700) as it is asked for.
 */
export async function plannerFolder(directory: string, repository: string) {
	let [owner = "", name = ""] = repository.toLowerCase().split("/");
	let parent = join(directory, "planners", segment(owner), segment(name));
	// Never fatal here: a Planner that can't make its worktree says why itself.
	await mkdir(parent, { recursive: true, mode: 0o700 }).catch(() => {});
	return parent;
}

/** The name of a spare Planner's slot beside the worktrees: `spare-` and 12 hex digits. */
export const SPARE_SLOT = /^spare-[0-9a-f]{12}$/;

/** The file that says which spare slot became a document's worktree: `<document id>.worktree`. */
function slotRecord(parent: string, document: string) {
	return join(parent, `${segment(document)}.worktree`);
}

/** The slot `<document id>.worktree` names, when its disk is there. */
async function assignedSlot(parent: string, document: string) {
	let slot = (await readFile(slotRecord(parent, document), "utf8").catch(() => "")).trim();
	return SPARE_SLOT.test(slot) && existsSync(plannerDisk(join(parent, slot))) ? slot : undefined;
}

/**
 * A document's Planner's slot: `<base>/planners/<owner>/<repo>/<document id>`, by the checkout's
 * GitHub repository, which its token folder, agents' state and disk are named from (see
 * `plannerGuest`), so a Planner started again finds its disk there; or, for a document whose Planner
 * started on a spare, the spare's slot, which stays its own for good (see `assignSlot`). The folders
 * above it are made private (0700).
 */
export async function plannerSlot(directory: string, repository: string, document: string) {
	let parent = await plannerFolder(directory, repository);
	let slot = await assignedSlot(parent, document);
	return join(parent, slot ?? segment(document));
}

/**
 * Record that a spare's `slot` is `document`'s worktree from now on, so every later launch of its
 * Planner, a cold one too, runs in it and finds its own state there. Written whole, through a
 * temporary file and a rename.
 */
export async function assignSlot(
	directory: string,
	repository: string,
	document: string,
	slot: string,
) {
	let parent = await plannerFolder(directory, repository);
	let path = slotRecord(parent, document);
	let temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${basename(slot)}\n`, { mode: 0o600 });
	await rename(temporary, path);
}

/** The spare slots in a repository's Planner folder that became a document's worktree, by slot. */
export async function assignedSlots(parent: string) {
	let names = await readdir(parent).catch(() => [] as string[]);
	let found = new Map<string, string>();
	for (let name of names.filter(name => name.endsWith(".worktree"))) {
		let slot = (await readFile(join(parent, name), "utf8").catch(() => "")).trim();
		if (SPARE_SLOT.test(slot)) found.set(slot, name.slice(0, -".worktree".length));
	}
	return found;
}

/**
 * The disk a document's Planner keeps its repository and anything else its guest writes on:
 * `<folder>.disk`, a sparse ext4 image beside the folder's token and agent folders (see
 * `plannerGuest`). It outlives the backend, and is removed with the Planner's folder.
 */
export function plannerDisk(folder: string) {
	return `${folder}.disk`;
}

/**
 * Which agent image a disk was last booted on, `<disk>.image`: the uuid of the image's layer, or
 * `fresh` for a disk no microVM has used (see `refreshDisk`). A disk without one is from before it
 * was kept.
 */
export function diskImage(disk: string) {
	return `${disk}.image`;
}

/**
 * The Chopin server a Planner's disk is for, `<folder>.server`: one state directory may be paired
 * with several, and only the one a disk's document is on may say it is gone.
 */
export function plannerServer(folder: string) {
	return `${folder}.server`;
}

/**
 * When a writer last reset the document's Planner in Chopin before its disk was made,
 * `<folder>.reset`, in ms as Chopin said; none where it never was. A disk from before a later reset
 * goes (see `sweepPlannerDisks` and `forgetResetDisk`).
 */
export function plannerReset(folder: string) {
	return `${folder}.reset`;
}

/** The reset a Planner's disk in `folder` was made after, if any. */
export async function readPlannerReset(folder: string): Promise<number | undefined> {
	let text = (await readFile(plannerReset(folder), "utf8").catch(() => "")).trim();
	return /^\d{1,16}$/.test(text) ? Number(text) : undefined;
}

/** When a process started: `id` differs for each process that held a pid, `at` is in ms. */
export type ProcessStart = { id: string; at: number };

/** Reads when process `pid` started; undefined when it can't be read, as when it is gone. */
export type StartProbe = (pid: number) => Promise<ProcessStart | undefined>;

type Run = (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;

const runFile: Run = (command, args) =>
	new Promise(resolve => {
		execFile(command, args, { timeout: 30_000, windowsHide: true }, (error, stdout) => {
			resolve({ code: error ? 1 : 0, stdout: String(stdout) });
		});
	});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Windows FILETIME counts 100 ns from 1601; this many ms lie between 1601 and 1970. */
const FILETIME_EPOCH_MS = 11644473600000n;

/**
 * Reads a Windows process's creation FILETIME UTC ticks: fast `Get-Process` first, falling back to
 * `NtQuerySystemInformation(SystemProcessInformation)` when a standard user cannot open an
 * elevated or SYSTEM process that reused a dead lock's PID. Holds no double quote so `-Command`
 * passes through `powershell.exe`'s command line unchanged.
 */
const WINDOWS_PROCESS_START_CS = Buffer.from(
	`using System;
using System.Runtime.InteropServices;
public static class ChopinProcStart {
	[DllImport("ntdll.dll")]
	static extern int NtQuerySystemInformation(int infoClass, IntPtr buf, int len, out int retLen);
	public static string CreateTime(int targetPid) {
		if (IntPtr.Size != 8) return "";
		int size = 256 * 1024;
		for (int attempt = 0; attempt < 8; attempt++) {
			IntPtr buf = Marshal.AllocHGlobal(size);
			try {
				int retLen;
				int status = NtQuerySystemInformation(5, buf, size, out retLen);
				if (status == unchecked((int)0xC0000004)) {
					size = Math.Max(retLen + 65536, size * 2);
					continue;
				}
				if (status != 0) return "";
				long offset = 0;
				while (true) {
					IntPtr cur = new IntPtr(buf.ToInt64() + offset);
					int next = Marshal.ReadInt32(cur, 0);
					long pid = Marshal.ReadIntPtr(cur, 80).ToInt64();
					if (pid == targetPid) {
						long createTime = Marshal.ReadInt64(cur, 32);
						return createTime > 0 ? createTime.ToString() : "";
					}
					if (next == 0) break;
					offset += next;
				}
				return "";
			} finally { Marshal.FreeHGlobal(buf); }
		}
		return "";
	}
}`,
	"utf8",
).toString("base64");

function windowsProcessStartScript(pid: number) {
	return `try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc() } catch { try { Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${WINDOWS_PROCESS_START_CS}'))) -ErrorAction Stop; $t = [ChopinProcStart]::CreateTime(${pid}); if ($t) { $t } elseif ([IntPtr]::Size -ne 8) { $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + ${pid}) -ErrorAction Stop; if ($c.CreationDate) { $c.CreationDate.ToFileTimeUtc() } } } catch {} }`;
}

/**
 * How this machine reads a process's start: on Linux field 22 of /proc/<pid>/stat, in clock
 * ticks since boot; on macOS `ps -o lstart=` in the C locale and UTC, so the service and a
 * terminal read it the same; on Windows the process's creation time. Commands go through `run`.
 */
export function processStart(
	platform: NodeJS.Platform = process.platform,
	run: Run = runFile,
): StartProbe {
	if (platform === "linux") {
		return async pid => {
			let stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
			// The command name, in parentheses, may hold spaces; field 3 follows its last `)`.
			let ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			let boot = (await readFile("/proc/stat", "utf8").catch(() => "")).match(/^btime (\d+)$/m);
			if (!ticks || !/^\d+$/.test(ticks)) return undefined;
			// USER_HZ, the tick /proc reports in, is 100 on every Linux architecture.
			let at = boot ? Number(boot[1]) * 1000 + Number(ticks) * 10 : Number.NaN;
			return { id: ticks, at };
		};
	}
	if (platform === "darwin") {
		return async pid => {
			let shown = await run("/usr/bin/env", [
				"-i",
				"LC_ALL=C",
				"TZ=UTC",
				"/bin/ps",
				"-o",
				"lstart=",
				"-p",
				String(pid),
			]);
			let id = shown.code === 0 ? shown.stdout.trim().replaceAll(/\s+/g, " ") : "";
			let part = id.match(/^\w{3} (\w{3}) (\d+) (\d+):(\d+):(\d+) (\d{4})$/);
			if (!part) return undefined;
			let [, month, day, hour, minute, second, year] = part;
			let at = Date.UTC(
				Number(year),
				MONTHS.indexOf(month!),
				Number(day),
				Number(hour),
				Number(minute),
				Number(second),
			);
			return { id, at };
		};
	}
	if (platform === "win32") {
		return async pid => {
			if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
			let root = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
			let shown = await run(
				win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					windowsProcessStartScript(pid),
				],
			);
			let id = shown.code === 0 ? shown.stdout.trim() : "";
			if (!/^\d+$/.test(id)) return undefined;
			return { id, at: Number(BigInt(id) / 10000n - FILETIME_EPOCH_MS) };
		};
	}
	return async () => undefined;
}

/**
 * Hold `root` for this process: the base dir itself for a connector, which connects the machine,
 * so one connector at a time runs for a base dir. The lock names the process, when it started,
 * the checkouts it registered (or an older connector's one checkout) and the chopin that holds
 * it, so `chopin status` can list the connectors running for a state directory; `service` marks
 * the one the installed service runs, `planners` names the documents whose Planner backends it
 * runs, and `plannerCommand` says it has a Planner command, so it can run the Planner of a
 * document that chooses this machine. The lock holds no credential.
 */
export async function lockWorkspace(
	root: string,
	directory: string,
	{
		service = false,
		planners = [],
		plannerCommand = false,
		checkouts,
		pool = false,
		probe = processStart(),
	}: {
		service?: boolean;
		planners?: string[];
		plannerCommand?: boolean;
		/** It is a pool machine's connector (`--pool`). */
		pool?: boolean;
		/** The checkouts a machine's connector registered, by repository. */
		checkouts?: Record<string, string>;
		probe?: StartProbe;
	} = {},
) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	let path = join(directory, `${lockId(root)}.lock`);
	let file;
	try {
		file = await open(path, "wx", 0o600);
	} catch {
		// A connector that crashed leaves its lock behind; replace it once its process is gone.
		if (!await staleLock(path, probe)) {
			throw new Error(
				`${directory} is already locked by a running connector, which serves every `
					+ `repository. Stop it first, or after confirming none is running, remove ${path}`,
			);
		}
		await rm(path, { force: true });
		try {
			file = await open(path, "wx", 0o600);
		} catch {
			throw new Error(`Workspace already locked by a connector that just started. ${path}`);
		}
	}
	let started = await probe(process.pid);
	await file.writeFile(JSON.stringify({
		pid: process.pid,
		...(started ? { processStart: started.id } : {}),
		...(checkouts ? { checkouts } : { root }),
		version: VERSION,
		protocol: CONNECTOR_PROTOCOL,
		started: Date.now(),
		...(service ? { service } : {}),
		...(planners.length ? { planners } : {}),
		...(plannerCommand ? { plannerCommand } : {}),
		...(pool ? { pool } : {}),
	}));
	return async () => {
		await file.close();
		await rm(path, { force: true });
		await rm(path.replace(/\.lock$/, ".failures.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".chosen.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".github.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".spares.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".waiting.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".builds.json"), { force: true });
		await rm(path.replace(/\.lock$/, ".draining.json"), { force: true });
	};
}

function lockId(root: string) {
	return createHash("sha256").update(root).digest("hex");
}

/**
 * How the agent of a run (`run`, its id) or a document's Planner backend last failed to start or
 * exited early: how it ended, the first line of its stderr, when, and when the Planner backend is
 * started again. A Planner that Chopin refused for good is `stopped`, with the refusal as `how`,
 * and is not started again. Times are in ms.
 */
export type StartFailure = {
	kind: "agent" | "planner";
	document?: string;
	run?: string;
	how: string;
	stderr?: string;
	stopped?: true;
	at: number;
	retryAt?: number;
};

/**
 * The latest start failure of each of a connector's runs' agents and of each of its Planner
 * backends, kept for `chopin status` in a file beside the checkout's lock, without credentials:
 * token-shaped strings and the `secrets` each failure names, such as --env values, are masked. A
 * Planner backend's successful start clears its own; a run's agent that starts clears every
 * agent's failure from before that run began, never one of a run that went beside it.
 */
export function startFailures(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.failures.json`);
	let current = new Map<string, StartFailure>();
	// A connector that crashed may have left its failures behind.
	let writing = rm(path, { force: true }).catch(() => {});
	let save = () =>
		writing = writing.then(() =>
			current.size
				? writeFile(path, JSON.stringify([...current.values()]), { mode: 0o600 })
				: rm(path, { force: true })
		).catch(() => {});
	return {
		failed(failure: StartFailure, secrets: string[] = []) {
			current.set(failure.run === undefined ? failure.document ?? "" : `run ${failure.run}`, {
				...failure,
				how: redacted(failure.how, secrets).slice(0, 200),
				...(failure.stderr ? { stderr: redacted(failure.stderr, secrets).slice(0, 200) } : {}),
			});
			return save();
		},
		/** A document's Planner backend started. */
		started(document?: string) {
			return current.delete(document ?? "") ? save() : writing;
		},
		/** A run's agent started, which the run began to start at `since`. */
		ran(since: number) {
			let before = current.size;
			for (let [key, failure] of current) {
				if (failure.kind === "agent" && failure.at < since) current.delete(key);
			}
			return current.size === before ? writing : save();
		},
	};
}

export type StartFailures = ReturnType<typeof startFailures>;

/**
 * The documents whose Planners a connector runs because they chose this machine in Chopin, by URL,
 * kept for `chopin status` in a file beside the checkout's lock. `record` replaces the list.
 */
export function chosenPlanners(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.chosen.json`);
	// A connector that crashed may have left its list behind.
	let writing = rm(path, { force: true }).catch(() => {});
	return {
		record(documents: string[]) {
			writing = writing.then(() =>
				documents.length
					? writeFile(path, JSON.stringify(documents), { mode: 0o600 })
					: rm(path, { force: true })
			).catch(() => {});
			return writing;
		},
	};
}

export type ChosenPlanners = ReturnType<typeof chosenPlanners>;

/**
 * A repository's spare Planner, as `chopin status` shows it: `starting`, `ready` (`since` it
 * printed ready), `memory` while the machine's memory limit has too little free to start one (`since` it
 * first tried), `unsupported` when the Planner command never took spare mode (`since` it was
 * found so), or `off` (`--no-planner-spare`). `command` names the Planner command's program.
 */
export type SpareState = {
	repository: string;
	state: "starting" | "ready" | "memory" | "unsupported" | "off";
	since: number;
	command?: string;
	/** How many are ready, where more than one is: a repository whose documents came in a burst. */
	count?: number;
};

/**
 * A connector's spare Planners, kept for `chopin status` in a file beside its lock. `record`
 * replaces the list.
 */
export function spareStates(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.spares.json`);
	let writing = rm(path, { force: true }).catch(() => {});
	return {
		record(states: SpareState[]) {
			writing = writing.then(() =>
				states.length
					? writeFile(path, JSON.stringify(states), { mode: 0o600 })
					: rm(path, { force: true })
			).catch(() => {});
			return writing;
		},
	};
}

export type SpareStates = ReturnType<typeof spareStates>;

/**
 * The launches a connector's pool keeps waiting for room (see `resourcePool`), kept for `chopin
 * status` in a file beside its lock. `record` replaces the list.
 */
export function waitingLaunches(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.waiting.json`);
	let writing = rm(path, { force: true }).catch(() => {});
	return {
		record(launches: WaitingLaunch[]) {
			writing = writing.then(() =>
				launches.length
					? writeFile(path, JSON.stringify(launches), { mode: 0o600 })
					: rm(path, { force: true })
			).catch(() => {});
			return writing;
		},
	};
}

/** How many builds a connector runs at once, and whether its owner saved that count. */
export type BuildsAtOnce = { count: number; saved: boolean };

/**
 * How many builds a connector runs at once (see `resourcePool`), kept for `chopin status` in a file
 * beside its lock. `record` replaces it.
 */
export function buildsAtOnceRecord(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.builds.json`);
	let writing: Promise<unknown> = Promise.resolve();
	return {
		record(builds: BuildsAtOnce) {
			writing = writing.then(() => writeFile(path, JSON.stringify(builds), { mode: 0o600 }))
				.catch(() => {});
			return writing;
		},
	};
}

/**
 * A connector that drains (`chopin service drain`): since when, and how many runs and Planner
 * backends it still runs; it takes no new ones.
 */
export type Draining = { since: number; runs: number; planners: number };

/**
 * Whether a connector drains, and what it still runs, kept for `chopin status` and `chopin service
 * drain --wait` in a file beside its lock. `record` replaces it.
 */
export function drainingRecord(directory: string, root: string) {
	let path = join(directory, `${lockId(root)}.draining.json`);
	let writing: Promise<unknown> = rm(path, { force: true }).catch(() => {});
	return {
		record(draining: Draining) {
			writing = writing.then(() => writeFile(path, JSON.stringify(draining), { mode: 0o600 }))
				.catch(() => {});
			return writing;
		},
	};
}

/** Whether no process `pid` exists; EPERM means it exists but belongs to someone else. */
function gone(pid: number) {
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** How far a start time read back may sit after the moment it was read, from rounding. */
const START_SLACK_MS = 2000;

/**
 * Whether the process that wrote a lock still runs: a process has its pid and started when the
 * lock says. A lock without a start time that can be compared is held while its pid exists,
 * unless it was written before the process now holding that pid started.
 */
export async function holds(held: Record<string, unknown>, probe: StartProbe) {
	let pid = held.pid as number;
	if (gone(pid)) return false;
	let now = await probe(pid);
	if (!now) return true;
	if (typeof held.processStart === "string") return held.processStart === now.id;
	return !(typeof held.started === "number" && held.started + START_SLACK_MS < now.at);
}

/** Only a lock naming a process that no longer runs is stale; unreadable locks are kept. */
export async function staleLock(path: string, probe: StartProbe): Promise<boolean> {
	let held: Record<string, unknown>;
	try {
		held = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return false;
	}
	return Number.isSafeInteger(held?.pid) && (held.pid as number) > 0 && !await holds(held, probe);
}

/** A connector that holds, or held until it crashed, a checkout's lock in a state directory. */
export type RunningConnector = {
	pid: number;
	/** An older connector's one checkout. */
	root?: string;
	/** The checkouts a machine's connector registered, by repository. */
	checkouts?: Record<string, string>;
	/**
	 * False when the lock is stale: its process is gone, or its pid now belongs to a process that
	 * started at another time. The next `connect` replaces it.
	 */
	running: boolean;
	/** Whether the installed service runs it. */
	service: boolean;
	/** The documents whose Planner backends it runs, when it runs any. */
	planners?: string[];
	/** It has a Planner command, so it can run the Planner of a document that chooses this machine. */
	plannerCommand?: boolean;
	/** The documents whose Planners it runs because they chose this machine in Chopin, by URL. */
	chosen?: string[];
	/** The chopin version and protocol it runs, absent from a lock written before they were. */
	version?: string;
	protocol?: number;
	started?: number;
	/** How its agent or Planner backends last failed to start, while it runs. */
	failures?: StartFailure[];
	/** Its spare Planners, by repository, while it runs. */
	spares?: SpareState[];
	/** The launches waiting for room in its agents' pool, while it runs. */
	waiting?: WaitingLaunch[];
	/** How many builds it runs at once, and whether its owner saved that count, while it runs. */
	builds?: BuildsAtOnce;
	/** It drains, and what it still runs, while it runs. */
	draining?: Draining;
	/** It is a pool machine's connector, which the server owns. */
	pool?: boolean;
};

/**
 * Every checkout lock in `directory`, skipping any that is unreadable or still being written.
 * `probe` reads when each lock's process started.
 */
export async function connectors(
	directory: string,
	probe: StartProbe = processStart(),
): Promise<RunningConnector[]> {
	let names = await readdir(directory).catch(() => [] as string[]);
	let found: RunningConnector[] = [];
	for (let name of names.filter(name => /^[0-9a-f]{64}\.lock$/.test(name))) {
		let held: Record<string, unknown>;
		try {
			held = JSON.parse(await readFile(join(directory, name), "utf8"));
		} catch {
			continue;
		}
		let { pid, root, version, protocol, started, planners, checkouts } = held;
		let registered = checkouts && typeof checkouts === "object" && !Array.isArray(checkouts)
				&& Object.values(checkouts).every(path => typeof path === "string")
			? checkouts as Record<string, string>
			: undefined;
		if (
			!Number.isSafeInteger(pid) || (pid as number) <= 0
			|| typeof root !== "string" && !registered
		) continue;
		let running = await holds(held, probe);
		let failures = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".failures.json")), "utf8")
				.then(text => JSON.parse(text) as StartFailure[])
				.catch(() => undefined)
			: undefined;
		let chosen: unknown = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".chosen.json")), "utf8")
				.then(text => JSON.parse(text))
				.catch(() => undefined)
			: undefined;
		let spares: unknown = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".spares.json")), "utf8")
				.then(text => JSON.parse(text))
				.catch(() => undefined)
			: undefined;
		let waiting: unknown = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".waiting.json")), "utf8")
				.then(text => JSON.parse(text))
				.catch(() => undefined)
			: undefined;
		let builds = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".builds.json")), "utf8")
				.then(text => JSON.parse(text) as Partial<BuildsAtOnce>)
				.catch(() => undefined)
			: undefined;
		let draining = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".draining.json")), "utf8")
				.then(text => JSON.parse(text) as Partial<Draining>)
				.catch(() => undefined)
			: undefined;
		found.push({
			pid: pid as number,
			...(typeof root === "string" ? { root } : {}),
			...(registered ? { checkouts: registered } : {}),
			running,
			service: held.service === true,
			...(Array.isArray(planners) && planners.length
					&& planners.every(document => typeof document === "string")
				? { planners: planners as string[] }
				: {}),
			...(held.plannerCommand === true ? { plannerCommand: true } : {}),
			...(Array.isArray(chosen) && chosen.length
					&& chosen.every(document => typeof document === "string")
				? { chosen: chosen as string[] }
				: {}),
			...(typeof version === "string" ? { version } : {}),
			...(typeof protocol === "number" ? { protocol } : {}),
			...(typeof started === "number" ? { started } : {}),
			...(Array.isArray(failures) && failures.length ? { failures } : {}),
			...(Array.isArray(spares) && spares.length ? { spares: spares as SpareState[] } : {}),
			...(Array.isArray(waiting) && waiting.length ? { waiting: waiting as WaitingLaunch[] } : {}),
			...(Number.isSafeInteger(builds?.count) && typeof builds?.saved === "boolean"
				? { builds: { count: builds.count!, saved: builds.saved } }
				: {}),
			...([draining?.since, draining?.runs, draining?.planners].every(Number.isSafeInteger)
				? {
					draining: {
						since: draining!.since!,
						runs: draining!.runs!,
						planners: draining!.planners!,
					},
				}
				: {}),
			...(held.pool === true ? { pool: true } : {}),
		});
	}
	return found;
}

/**
 * Git configuration, through the environment, under which every push from the agent's process
 * tree fails: each remote URL is rewritten to a scheme Git cannot push to. A spike runs under it,
 * so its throwaway branch never leaves the laptop even if the agent tries.
 */
export function noPushEnvironment(more: Array<[string, string]> = []): Record<string, string> {
	let prefixes = ["https://", "http://", "ssh://", "git@", "git://", "file://", "/", "."];
	let entries: Array<[string, string]> = [
		...prefixes.map(prefix =>
			["url.chopin-spike-never-pushes://.pushInsteadOf", prefix] as [string, string]
		),
		...more,
	];
	let env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
	entries.forEach(([key, value], index) => {
		env[`GIT_CONFIG_KEY_${index}`] = key;
		env[`GIT_CONFIG_VALUE_${index}`] = value;
	});
	return env;
}

/**
 * Accept a run: write its journal in `<base>/runs`, and make sure the checkout's repository has the
 * run's commit, which the run's microVM clones its own repository from (see `GuestRepository`). No
 * worktree is made on the host: the agent works in its guest's clone and pushes what it keeps. The
 * journal names this process, so retention never removes a run still going. `path` names the run's
 * own folders beside it (its tokens, its agent's state); `source` is the git directory its guest
 * reads, by the connector's record of the checkout, never a file in it. A guest launch's journal is
 * in its own folder (`journal`, see `guests.ts`), which goes with it, rather than among the runs kept.
 */
export async function prepareWorkspace(
	root: string,
	directory: string,
	input: Pick<RunInput, "id" | "source">,
	generation = 1,
	probe: StartProbe = processStart(),
	/** Credential configuration for git, through the environment, to fetch the run's commit. */
	env: Record<string, string> = {},
	/** A guest launch's: its journal's place, and git with none of the person's configuration. */
	guest?: { journal: string },
) {
	// A `commondir` made in the checkout's git directory by an agent of an earlier release would
	// send git to configuration it wrote. The connector's git doesn't look at it, but nothing else
	// that runs there is spared, so it is removed and this run is refused, so its owner hears of it;
	// sent again, the run goes ahead.
	let planted = removePlantedRedirects(root);
	if (planted.length) {
		throw new Error(
			`Not run: an agent had made ${planted.join(", ")} in ${root}'s git directory, where `
				+ "only a linked worktree has one, and it sends git there to configuration the agent wrote. "
				+ "It has been removed; run this again.",
		);
	}
	let current = await workspace(root);
	if (current.repository.toLowerCase() !== input.source.repository.toLowerCase()) {
		throw new Error("Repository differs from the authorized run.");
	}
	let attempt = runAttempt(input.id, generation);
	let journalPath = guest?.journal ?? join(directory, "runs", `${attempt}.json`);
	await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 });
	let file;
	try {
		file = await open(journalPath, "wx", 0o600);
	} catch {
		throw new Error(
			"This run was already accepted locally. Reconcile it instead of executing it again.",
		);
	}
	let started = await probe(process.pid);
	await file.writeFile(
		JSON.stringify({
			id: input.id,
			generation,
			source: input.source,
			root,
			state: "accepted",
			pid: process.pid,
			...(started ? { processStart: started.id } : {}),
			accepted: Date.now(),
		}),
	);
	await file.sync();
	await file.close();
	try {
		git(root, "cat-file", "-e", `${input.source.commit}^{commit}`);
	} catch {
		await gitAsync(["fetch", "origin", input.source.commit], {
			cwd: root,
			timeout: 120_000,
			env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
			...guest ? { alone: true } : {},
		}).catch(error => {
			let lines = String((error as { stderr?: unknown }).stderr ?? "").trim().split("\n");
			let detail = redacted(
				lines.find(line => line.startsWith("fatal:")) ?? (lines.at(-1) || (error as Error).message),
			);
			throw new Error(
				`Couldn't fetch commit ${input.source.commit}${
					input.source.branch ? ` (${input.source.branch})` : ""
				} of ${input.source.repository} to start from (${detail}).`,
				{ cause: error },
			);
		});
	}
	let path = join(directory, "runs", attempt);
	let repository = repositoryAt(root);
	if (!repository) throw new Error(`${root} is not a git checkout.`);
	return { path, journalPath, source: repository.commonDir, commit: input.source.commit };
}

/**
 * A run's name in `<base>/runs`: a retry keeps the investigation ID but claims a new generation,
 * so earlier work stays intact.
 */
export function runAttempt(id: string, generation = 1) {
	return generation === 1 ? id : `${id}-${generation}`;
}

/** How a run ended, as its journal records it: its agent finished, failed and why, or was stopped. */
export type RunOutcome =
	| { state: "finished" }
	/** `reason` names who stopped it in Chopin; Ctrl-C here has none. */
	| { state: "stopped"; reason?: string }
	/** Its agent blocked a task: which one and why. */
	| { state: "blocked"; reason: string }
	| { state: "failed"; error: string };

/**
 * End a run: mark its journal ended, which retention orders kept runs by, with `outcome` when known.
 * Its `state` stays "finished" for every end, as retention reads it; `outcome` says which end. What
 * its agent made is gone with its microVM; what it kept, it pushed.
 */
export async function endWorkspace(prepared: { journalPath: string }, outcome?: RunOutcome) {
	try {
		let journal = JSON.parse(await readFile(prepared.journalPath, "utf8"));
		await writeFile(
			prepared.journalPath,
			JSON.stringify({
				...journal,
				state: "finished",
				finished: Date.now(),
				...(outcome ? { outcome } : {}),
			}),
			{ mode: 0o600 },
		);
	} catch { /* A journal retention already removed has nothing left to mark. */ }
}

const exec = promisify(execFile);

/** Where git runs for a repository: in its checkout, or on a record of its git directories. */
type Where = { cwd: string; repository?: undefined } | { repository: Repository; cwd?: undefined };

/**
 * Remove every worktree inside `folder` of the repository `where` names, uncommitted changes
 * included, as their pull requests were pushed; then the folder, and prune what Git still lists.
 * Their branches stay.
 */
async function removeWorktreesIn(where: Where, folder: string) {
	let inside = await realpath(folder).catch(() => undefined);
	if (inside) {
		let listed = await gitAsync(["worktree", "list", "--porcelain"], where)
			.then(({ stdout }) => String(stdout))
			.catch(() => "");
		for (let line of listed.split("\n")) {
			if (!line.startsWith("worktree ")) continue;
			let path = line.slice("worktree ".length);
			let real = await realpath(path).catch(() => path);
			if (!real.startsWith(inside + sep)) continue;
			// Twice --force removes a locked worktree too.
			await gitAsync(["worktree", "remove", "--force", "--force", path], {
				...where,
				timeout: 60_000,
			}).catch(() => {});
		}
	}
	await rm(folder, { recursive: true, force: true });
	await gitAsync(["worktree", "prune"], where).catch(() => {});
}

/**
 * The repository of a run whose journal doesn't name its checkout, as one written before the
 * connector recorded it doesn't: what the worktree's `.git` file leads to, which a run of that
 * release, with no sandbox, could have written as well as git did.
 */
function legacyRepository(path: string): Where | undefined {
	let record = repositoryAt(path);
	return record
		? { repository: { gitDir: record.commonDir, commonDir: record.commonDir } }
		: undefined;
}

/**
 * The runs in `<base>/runs`, by their journals: whether each is `active`, still going or queued
 * because the process its journal names still runs, when it ended (or, for one whose process is
 * gone, was accepted), and `stored`, what of it is still on disk: its agent's state, or the
 * worktree an earlier release made for it. A journal still being written is left out.
 */
export async function runs(directory: string, probe: StartProbe = processStart()) {
	let folder = join(directory, "runs");
	let found: Array<{ attempt: string; active: boolean; at: number; stored: string[] }> = [];
	for (let name of await readdir(folder).catch(() => [] as string[])) {
		if (!name.endsWith(".json")) continue;
		let file = join(folder, name);
		let journal: Record<string, unknown>;
		try {
			journal = JSON.parse(await readFile(file, "utf8"));
		} catch {
			continue;
		}
		let active = journal.state !== "finished" && Number.isSafeInteger(journal.pid)
			&& (journal.pid as number) > 0 && await holds(journal, probe);
		let at = [journal.finished, journal.accepted].find(value => typeof value === "number")
			?? (await stat(file).catch(() => undefined))?.mtimeMs ?? 0;
		let attempt = name.slice(0, -".json".length);
		let path = join(folder, attempt);
		let stored = [path, agentFolder(path), permissionFolder(path)].filter(item => existsSync(item));
		found.push({ attempt, active, at: at as number, stored });
	}
	return found;
}

/**
 * Keep the `keep` most recently finished runs in `<base>/runs` and remove every run that finished
 * before them: its token and agent folders and its journal, and, for a run of an earlier release
 * that worked in a worktree on the host, that worktree and its extra ones (uncommitted changes
 * included), pruning Git's list of worktrees. 0 keeps every run. A run still going or queued (see
 * `runs`) is never removed. Planners, in `<base>/planners`, are never touched. Resolves with the
 * runs it removed.
 */
export async function pruneRuns(
	directory: string,
	keep: number,
	probe: StartProbe = processStart(),
): Promise<string[]> {
	if (keep <= 0) return [];
	let folder = join(directory, "runs");
	let ended = (await runs(directory, probe)).filter(run => !run.active);
	ended.sort((a, b) => b.at - a.at);
	let kept = 0;
	let removed: string[] = [];
	for (let entry of ended) {
		if (kept < keep) {
			kept++;
			continue;
		}
		let path = join(folder, entry.attempt);
		// A run of an earlier release has a worktree there, and extra ones beside it.
		let extras = `${path}-worktrees`;
		// The checkout the run was made from, as its journal recorded it when it was accepted.
		let journal = await readFile(join(folder, `${entry.attempt}.json`), "utf8").then(
			text => JSON.parse(text) as { root?: unknown },
			() => ({} as { root?: unknown }),
		);
		let root = typeof journal.root === "string" ? journal.root : undefined;
		if (root) removePlantedRedirects(root);
		let where: Where | undefined = root ? { cwd: root } : legacyRepository(path);
		if (where) {
			await removeWorktreesIn(where, extras);
			await gitAsync(["worktree", "remove", "--force", "--force", path], {
				...where,
				timeout: 60_000,
			}).catch(() => {});
		}
		await rm(extras, { recursive: true, force: true });
		await rm(path, { recursive: true, force: true });
		if (where) await gitAsync(["worktree", "prune"], where).catch(() => {});
		await rm(tokenFolder(path), { recursive: true, force: true });
		await rm(agentFolder(path), { recursive: true, force: true });
		await rm(permissionFolder(path), { recursive: true, force: true });
		for (let file of legacyTokenFiles(path)) await rm(file, { force: true });
		await rm(join(folder, `${entry.attempt}.json`), { force: true });
		removed.push(entry.attempt);
	}
	return removed;
}

/**
 * The Planners' disks in `<base>/planners/<owner>/<repo>`, each `<slot>.disk` with the repository
 * and document it is for: a spare's slot that became a document's is listed under that document,
 * and one still waiting for a document is a spare's, not listed. Beside them, each worktree an
 * earlier release made there for a Planner, with `earlier`: nothing uses or removes it now, and its
 * commits are its owner's to keep or remove.
 */
export async function plannerDisks(directory: string, options: { spares?: boolean } = {}) {
	let found: Array<{
		path: string;
		repository: string;
		document: string;
		server?: string;
		reset?: number;
		earlier?: true;
	}> = [];
	let entries = async (path: string) =>
		(await readdir(path, { withFileTypes: true }).catch(() => []))
			.sort((a, b) => a.name.localeCompare(b.name));
	let folders = async (path: string) =>
		(await entries(path)).filter(entry => entry.isDirectory()).map(entry => entry.name);
	let base = join(directory, "planners");
	for (let owner of await folders(base)) {
		for (let name of await folders(join(base, owner))) {
			let parent = join(base, owner, name);
			let slots = await assignedSlots(parent);
			for (let entry of await entries(parent)) {
				// A microVM's disk is a file; an MXC sandbox's Planner folder, a folder of the same name.
				let disk = (entry.isFile() || entry.isDirectory()) && entry.name.endsWith(".disk");
				if (!disk && (!entry.isDirectory() || isTokenFolder(entry.name))) continue;
				let slot = disk ? entry.name.slice(0, -".disk".length) : entry.name;
				// A spare's slot that never got a document is listed only when asked, by its own name.
				let document = SPARE_SLOT.test(slot)
					? slots.get(slot) ?? (options.spares && disk ? slot : undefined)
					: slot;
				if (document === undefined) continue;
				let server = disk
					? (await readFile(plannerServer(join(parent, slot)), "utf8").catch(() => "")).trim()
					: "";
				let reset = disk ? await readPlannerReset(join(parent, slot)) : undefined;
				found.push({
					path: join(parent, entry.name),
					repository: `${owner}/${name}`,
					document,
					...server ? { server } : {},
					...reset === undefined ? {} : { reset },
					...disk ? {} : { earlier: true as const },
				});
			}
		}
	}
	return found;
}

/** The disk space `paths` take, in bytes, by `du`; undefined on Windows or when `du` fails. */
export async function diskUsage(paths: string[]): Promise<number | undefined> {
	if (!paths.length) return 0;
	if (process.platform === "win32") return undefined;
	try {
		let { stdout } = await exec("du", ["-sk", ...paths], { timeout: 5_000 });
		return String(stdout).split("\n").filter(Boolean)
			.reduce((total, line) => total + Number(line.split(/\s/)[0]) * 1024, 0);
	} catch {
		return undefined;
	}
}
