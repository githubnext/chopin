import { createHash } from "node:crypto";
import type { LaunchLine } from "@chopin/protocol/launch-lines";
import { realpathSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import type { RunInput } from "@chopin/experiment";
import { execFile } from "node:child_process";
import { userHome } from "./home";
import { gitAsync, gitSync, repositoryAt } from "./git-host";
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
 * followed, so every path under it, which its sandboxes are given, is one they have. On Windows it is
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
 * Where a run's agent, or a Planner backend, keeps its state when it runs on people's AI accounts in
 * Chopin: `<worktree>.agent`, a folder of that launch alone, in place of the owner's agents' own. It
 * stays with the worktree for inspection, and goes with it.
 */
export function agentFolder(worktree: string) {
	return `${worktree}.agent`;
}

/** A path segment made only of characters safe in any file system, never `.` or `..`. */
export function segment(value: string) {
	let safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
	return /^\.*$/.test(safe) ? `_${safe}` : safe;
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
		plannerCommand = false,
		probe = processStart(),
	}: {
		service?: boolean;
		plannerCommand?: boolean;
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
		root,
		version: VERSION,
		protocol: CONNECTOR_PROTOCOL,
		started: Date.now(),
		...(service ? { service } : {}),
		...(plannerCommand ? { plannerCommand } : {}),
		pool: true,
	}));
	return async () => {
		await file.close();
		await rm(path, { force: true });
		await rm(path.replace(/\.lock$/, ".failures.json"), { force: true });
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
 * exited early: how it ended, the last lines its stderr carried, its launcher's own first (see
 * `launchLines`), when, and when the Planner backend is started again. A Planner that Chopin refused for good is `stopped`, with the refusal as `how`,
 * and is not started again. Times are in ms.
 */
export type StartFailure = {
	kind: "agent" | "planner";
	document?: string;
	run?: string;
	how: string;
	lines?: LaunchLine[];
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
				...(failure.lines
					? {
						lines: failure.lines.map(line => ({ ...line, text: redacted(line.text, secrets) })),
					}
					: {}),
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
	/**
	 * False when the lock is stale: its process is gone, or its pid now belongs to a process that
	 * started at another time. The next `connect` replaces it.
	 */
	running: boolean;
	/** Whether the installed service runs it. */
	service: boolean;
	/** It has a Planner command, so it can run the Planners Chopin asks for. */
	plannerCommand?: boolean;
	/** The chopin version and protocol it runs, absent from a lock written before they were. */
	version?: string;
	protocol?: number;
	started?: number;
	/** How its agent or Planner backends last failed to start, while it runs. */
	failures?: StartFailure[];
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
	// By name, so a status lists them in the same order wherever the folder lists them otherwise.
	for (let name of names.filter(name => /^[0-9a-f]{64}\.lock$/.test(name)).sort()) {
		let held: Record<string, unknown>;
		try {
			held = JSON.parse(await readFile(join(directory, name), "utf8"));
		} catch {
			continue;
		}
		// An earlier chopin's lock names its checkouts in place of its root.
		let { pid, root, version, protocol, started, checkouts } = held;
		if (
			!Number.isSafeInteger(pid) || (pid as number) <= 0
			|| typeof root !== "string" && !(checkouts && typeof checkouts === "object")
		) continue;
		let running = await holds(held, probe);
		let failures = running
			? await readFile(join(directory, name.replace(/\.lock$/, ".failures.json")), "utf8")
				.then(text => JSON.parse(text) as StartFailure[])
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
			running,
			service: held.service === true,
			...(held.plannerCommand === true ? { plannerCommand: true } : {}),
			...(typeof version === "string" ? { version } : {}),
			...(typeof protocol === "number" ? { protocol } : {}),
			...(typeof started === "number" ? { started } : {}),
			...(Array.isArray(failures) && failures.length ? { failures } : {}),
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
 * Accept a run: write its journal, and make sure its launch's clone has the run's commit, which the
 * run's sandbox clones its own repository from (see `GuestRepository`). No worktree is made on the
 * host: the agent works in its sandbox's clone and pushes what it keeps. The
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
 * its agent made is gone with its sandbox; what it kept, it pushed.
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
