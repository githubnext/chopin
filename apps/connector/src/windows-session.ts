import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { holds, processStart, type StartProbe } from "./workspace";

/**
 * Windows runs each launch in an isolation session of its own: a fresh local agent account with its
 * own Windows session and desktop, which MXC's `wxc-exec.exe` provisions, starts, runs a program in,
 * stops and deprovisions. A session outlives the connector that made it, so each is recorded before
 * it is asked for, and the next connector to start ends what a dead one left (`sweepSessions`).
 */

/** How long Windows has to provision or start a session, or to stop or deprovision one. */
export const SESSION_STEP_MS = 60_000;

/** Two provisions at once fail in Windows with ERROR_NO_SYSTEM_RESOURCES; one is tried again so. */
export const BUSY = "0x800705aa";
export const PROVISION_TRIES = [0, 500, 1_500];

/** Where Windows records, under the caller's SID, the agent accounts it made and for which app. */
export const AGENT_USERS_KEY =
	"HKLM\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users";

/** A session this connector asked for. */
export type Session = {
	/** The launch's own name for it, which its record is filed under. */
	id: string;
	/** MXC's id for it: `iso:` and its agent account's name and app, which can be built again. */
	sandboxId: string;
	agentUserName: string;
	agentUserSid: string;
};

/** What a session's record holds: who asked for it, and, once Windows made it, what it is. */
export type SessionRecord = {
	id: string;
	owner: number;
	ownerStart?: string;
	appId: string;
	at: number;
	sandboxId?: string;
	agentUserName?: string;
	agentUserSid?: string;
};

/**
 * How one `wxc-exec.exe` call ended: its exit code and what it printed. Without a code it didn't
 * finish by its deadline, or, with `failed` saying why, it couldn't be run at all.
 */
export type WxcDone = { code: number | null; stdout: string; stderr: string; failed?: string };

/** One `wxc-exec.exe` call. */
export type WxcRun = (args: string[], timeoutMs: number) => Promise<WxcDone>;

/**
 * The app id a state directory's sessions are made with, which Windows records against each agent
 * account: a chopin sweeps only accounts made with its own, never another app's, nor another
 * chopin's on another state directory.
 */
export function appIdFor(state: string) {
	return `chopin-${createHash("sha256").update(state).digest("hex").slice(0, 8)}`;
}

/** MXC's id for the session of `agentUserName`, as provision returns it, rebuilt from its parts. */
export function sandboxIdOf(agentUserName: string, appId: string) {
	let json = JSON.stringify({ version: 1, agentUserName, appId });
	return `iso:${Buffer.from(json).toString("base64url")}`;
}

/** A failed session step, with what Windows or MXC said, in words a person can act on. */
export class SessionFailed extends Error {
	override name = "SessionFailed";
}

function sessionsFolder(state: string) {
	return join(state, "windows", "sessions");
}

function controlFolder(state: string, id: string) {
	return join(state, "windows", "control", id);
}

/** Writes `text` to `path` and onto the disk, so a machine stopped later still reads it whole. */
function writeWhole(path: string, text: string) {
	let handle = openSync(path, "w");
	try {
		writeSync(handle, text);
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}

function writeRecord(state: string, record: SessionRecord) {
	let folder = sessionsFolder(state);
	mkdirSync(folder, { recursive: true });
	let file = join(folder, `${record.id}.json`);
	writeWhole(`${file}.tmp`, JSON.stringify(record));
	renameSync(`${file}.tmp`, file);
}

/**
 * Every session record of `state`, and whether any couldn't be read: a record being replaced can't
 * be read for a moment on Windows, and one that can't be read may name a live session.
 */
function readRecords(state: string): { records: SessionRecord[]; unreadable: boolean } {
	let folder = sessionsFolder(state);
	let names: string[];
	try {
		names = readdirSync(folder).filter(name => name.endsWith(".json"));
	} catch (error) {
		return { records: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" };
	}
	let records: SessionRecord[] = [];
	let unreadable = false;
	for (let name of names) {
		try {
			let record = JSON.parse(readFileSync(join(folder, name), "utf8")) as SessionRecord;
			if (
				typeof record?.id === "string" && Number.isSafeInteger(record.owner) && record.owner > 0
			) {
				records.push(record);
				continue;
			}
		} catch (error) {
			// Removed since the folder was read: its session ended.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
		}
		unreadable = true;
	}
	return { records, unreadable };
}

/** Every session record of `state` that can be read. */
export function sessionRecords(state: string): SessionRecord[] {
	return readRecords(state).records;
}

/** The error MXC printed last, on stdout or stderr: `{ code, message, remediation, nativeCode }`. */
function wxcEnvelope(stdout: string, stderr: string): Record<string, unknown> | undefined {
	for (let text of [stdout, stderr]) {
		try {
			let error = JSON.parse(text.trim().split("\n").at(-1) ?? "")?.error;
			if (error && typeof error === "object") return error;
		} catch { /* Not JSON. */ }
	}
	return undefined;
}

/** MXC's error message in what a failed `wxc-exec` printed, or the text itself. */
export function wxcError(stdout: string, stderr: string) {
	let error = wxcEnvelope(stdout, stderr);
	if (error?.message) {
		return [error.message, error.remediation, error.nativeCode].filter(Boolean).join(" ");
	}
	return (stderr || stdout).trim().slice(0, 500) || "no output";
}

/**
 * Whether MXC said the session is already gone: its `stale_id` code, never its words, which Windows
 * gives in the machine's language. MXC says `stale_id` only when Windows said so of the session
 * itself, not for any "not found".
 */
export function wxcStale(done: WxcDone) {
	return wxcEnvelope(done.stdout, done.stderr)?.code === "stale_id";
}

/** Whether Windows refused a provision because another was being made (`BUSY`). */
function wxcBusy(done: WxcDone) {
	return String(wxcEnvelope(done.stdout, done.stderr)?.nativeCode).toLowerCase() === BUSY;
}

/** Why a `wxc-exec` step to `verb` a session failed, in words a person can act on. */
function stepFailure(done: WxcDone, verb: string) {
	if (done.failed !== undefined) {
		return `Windows couldn't ${verb} the agent's session: wxc-exec didn't run (${done.failed}).`;
	}
	if (done.code === null) {
		return `Windows didn't ${verb} the agent's session within ${SESSION_STEP_MS / 1000} s.`;
	}
	return `Windows couldn't ${verb} the agent's session: ${wxcError(done.stdout, done.stderr)}`;
}

/** Runs the pinned `wxc-exec.exe` at `path`. */
export function wxcRunner(path: string): WxcRun {
	return (args, timeoutMs) =>
		new Promise(resolve => {
			execFile(
				path,
				args,
				{ timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
				(error, stdout, stderr) => {
					let printed = { stdout: String(stdout), stderr: String(stderr) };
					if (!error) resolve({ code: 0, ...printed });
					else if (typeof error.code === "number") resolve({ code: error.code, ...printed });
					// Ended at its deadline.
					else if (error.killed) resolve({ code: null, ...printed });
					// Never ran (missing, or not allowed to run), or printed more than is kept.
					else resolve({ code: null, ...printed, failed: error.message });
				},
			);
		});
}

/** The variables a session's program gets, each name once: Windows reads them case-insensitively. */
export function windowsEnvironment(env: Record<string, string | undefined>) {
	let byName = new Map<string, [string, string]>();
	for (let [name, value] of Object.entries(env)) {
		if (value === undefined || !name || name.includes("=")) continue;
		byName.set(name.toUpperCase(), [name, value]);
	}
	return [...byName.values()].map(([name, value]) => `${name}=${value}`);
}

/** The session `wxc-exec` said provision made, read from what it printed. */
function made(id: string, printed: string): Session {
	let result: {
		sandboxId?: unknown;
		metadata?: { agentUserName?: unknown; agentUserSid?: unknown };
	} | undefined;
	try {
		result = JSON.parse(printed)?.result;
	} catch { /* Not its answer. */ }
	let { agentUserName, agentUserSid } = result?.metadata ?? {};
	if (
		typeof result?.sandboxId !== "string" || typeof agentUserName !== "string"
		|| typeof agentUserSid !== "string"
	) {
		throw new SessionFailed(
			`Windows created the agent's session, but wxc-exec's answer couldn't be read: ${
				printed.trim().slice(0, 500) || "no output"
			}`,
		);
	}
	return { id, sandboxId: result.sandboxId, agentUserName, agentUserSid };
}

/** `probe`, saying it can't tell rather than failing. */
function answering(probe: StartProbe): StartProbe {
	return pid => probe(pid).catch(() => undefined);
}

export type SessionsOptions = {
	/** The connector's state directory. */
	state: string;
	/** The pinned `wxc-exec.exe`. */
	wxcExec: string;
	run?: WxcRun;
	probe?: StartProbe;
	/** How a session's program is started; for tests. */
	spawnExec?: typeof spawn;
};

/**
 * The sessions this connector makes, one provision at a time, in this process and across the chopins
 * of `state` (a lock file beside the records), as Windows provisions only one at a time.
 */
export function windowsSessions(options: SessionsOptions) {
	let { state } = options;
	let run = options.run ?? wxcRunner(options.wxcExec);
	let probe = answering(options.probe ?? processStart());
	let appId = appIdFor(state);
	// When this process started, which its records name; asked again until it can be read.
	let ownerStart: string | undefined;
	let request = (id: string, name: string, value: unknown) => {
		let folder = controlFolder(state, id);
		mkdirSync(folder, { recursive: true });
		let file = join(folder, name);
		writeFileSync(file, JSON.stringify(value));
		return file;
	};
	let life = (id: string) => request(id, "life.json", { version: "1.0.0" });
	let step = async (session: Session, operation: "start" | "stop" | "deprovision") => {
		let done = await run(
			[life(session.id), "--operation", operation, "--container-id", session.sandboxId],
			SESSION_STEP_MS,
		);
		if (done.code === 0) return;
		// A session already gone is as good as ended.
		if (operation !== "start" && wxcStale(done)) return;
		throw new SessionFailed(stepFailure(done, operation));
	};
	let provisionNow = async (id: string): Promise<Session> => {
		let iso = request(id, "provision.json", {
			version: "1.0.0",
			containment: "isolation_session",
			network: {
				egress: { default: "allow" },
				ingress: { default: "allow", hostLoopback: "allow" },
			},
			isolationSession: { provision: { appId } },
		});
		let done: WxcDone | undefined;
		for (let wait of PROVISION_TRIES) {
			if (wait) await new Promise(resolve => setTimeout(resolve, wait));
			done = await run([iso, "--operation", "provision"], SESSION_STEP_MS);
			if (done.code === 0) return made(id, done.stdout);
			if (!wxcBusy(done)) break;
		}
		throw new SessionFailed(stepFailure(done!, "create"));
	};
	return {
		appId,
		/**
		 * A new session, recorded before Windows is asked for it, and again once made: whatever the
		 * connector dies in, the next one finds it.
		 */
		async provision(): Promise<Session> {
			let id = randomBytes(8).toString("hex");
			ownerStart ??= (await probe(process.pid))?.id;
			let record: SessionRecord = {
				id,
				owner: process.pid,
				...ownerStart ? { ownerStart } : {},
				appId,
				at: Date.now(),
			};
			writeRecord(state, record);
			try {
				// Named before the lock is let go: a sweep, which holds it, never finds the session
				// made and its record not naming it.
				return await withProvisionLock(state, probe, async () => {
					let session = await provisionNow(id);
					writeRecord(state, { ...record, ...session });
					return session;
				});
			} catch (error) {
				rmSync(join(sessionsFolder(state), `${id}.json`), { force: true });
				rmSync(controlFolder(state, id), { recursive: true, force: true });
				throw error;
			}
		},
		start: (session: Session) => step(session, "start"),
		/**
		 * Runs `command` in the session as its agent account, with live stdio. `env` is laid over the
		 * account's own.
		 */
		exec(
			session: Session,
			launch: {
				/** The program and its arguments, or a whole command line as Windows parses one. */
				command: string[] | { commandLine: string };
				cwd: string;
				env: Record<string, string | undefined>;
				stdin: "pipe" | "ignore";
			},
		): ChildProcess {
			let line = Array.isArray(launch.command) ? undefined : launch.command.commandLine;
			let file = request(session.id, `exec-${randomBytes(4).toString("hex")}.json`, {
				version: "1.0.0",
				process: {
					...line === undefined ? {} : { commandLine: line },
					cwd: launch.cwd,
					env: windowsEnvironment(launch.env),
					inheritDefaultEnv: true,
					timeout: 0,
				},
			});
			let words = Array.isArray(launch.command) ? ["--", ...launch.command] : [];
			return (options.spawnExec ?? spawn)(
				options.wxcExec,
				[file, "--operation", "exec", "--container-id", session.sandboxId, ...words],
				{ stdio: [launch.stdin, "pipe", "pipe"], windowsHide: true },
			);
		},
		/**
		 * Stops every process of the session, runs `stopped` (what must go before the account does,
		 * such as the session's network, which Windows won't delete while a process of the session
		 * holds it), then deletes its account; then its record.
		 */
		async end(session: Session, stopped?: () => Promise<void>) {
			await step(session, "stop");
			await stopped?.();
			await step(session, "deprovision");
			rmSync(controlFolder(state, session.id), { recursive: true, force: true });
			rmSync(join(sessionsFolder(state), `${session.id}.json`), { force: true });
		},
	};
}

export type WindowsSessions = ReturnType<typeof windowsSessions>;

/** How long a provision or a sweep waits while another chopin holds the provision lock. */
const LOCK_WAIT_MS = 10 * SESSION_STEP_MS;

/** How often a lock found held is checked again while it is waited for. */
const LOCK_CHECK_MS = 5_000;

/** The provision locks this process takes, each by one provision or sweep at a time. */
const locking = new Map<string, Promise<unknown>>();

/** What this process's locks and takeovers under way hold: any other naming it was left behind. */
const live = new Set<string>();

/**
 * Hold the provision lock of `state` while `f` runs: in this process one caller at a time, and
 * across chopins a file made whole, naming its holder, and taken over when that holder has died.
 */
export function withProvisionLock<T>(
	state: string,
	probe: StartProbe,
	f: () => Promise<T>,
): Promise<T> {
	let file = join(state, "windows", "provision.lock");
	let turn = (locking.get(file) ?? Promise.resolve()).then(() =>
		holdLock(file, answering(probe), f)
	);
	locking.set(file, turn.catch(() => {}));
	return turn;
}

/** What `path` holds: undefined when it's gone, null when it can't be read now. */
function contents(path: string): string | null | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
}

function remove(path: string) {
	try {
		rmSync(path, { force: true });
	} catch { /* Left behind: once this process no longer holds it, it is taken over. */ }
}

/**
 * Whether the holder `text` names has died: its process is gone, or its number is another's, which
 * started after the lock was made. One whose start can't be read is held. One naming this process is
 * held only while this process still holds or takes it. A lock is written whole before it is made,
 * so one that doesn't name a holder was never one, as when a machine stopped as it was made.
 */
async function abandoned(text: string, probe: StartProbe) {
	let held: Record<string, unknown>;
	try {
		held = JSON.parse(text);
	} catch {
		return true;
	}
	if (!Number.isSafeInteger(held?.pid) || (held.pid as number) <= 0) return true;
	if (held.pid === process.pid) return !live.has(text);
	return !await holds(held, probe);
}

/**
 * Holds the lock at `file` while `f` runs. A lock is a file written whole and then linked, so nobody
 * reads one half made, and what it holds is never held by another. A lock whose holder died is taken
 * over through guards of its own, `<file>.takeover-<lock>-1`, `-2`, …, each made once and removed only
 * by the chopin that made it, once that lock is gone for good: two chopins never both take one lock
 * over, nor does one remove a lock another took meanwhile, and one that died taking it over stops
 * nobody. Letting go removes the lock only while it is this one's.
 */
async function holdLock<T>(file: string, probe: StartProbe, f: () => Promise<T>): Promise<T> {
	let folder = dirname(file);
	mkdirSync(folder, { recursive: true });
	let mine = JSON.stringify({
		pid: process.pid,
		started: Date.now(),
		nonce: randomBytes(8).toString("hex"),
	});
	let holder = `${file}-${process.pid}-${randomBytes(4).toString("hex")}`;
	// Whether `seen` was taken over, by this chopin or another; false while another takes it over.
	let takeOver = async (seen: string) => {
		let guards = `${basename(file)}.takeover-${
			createHash("sha256").update(seen).digest("hex").slice(0, 16)
		}-`;
		for (let k = 1;; k++) {
			let guard = join(folder, `${guards}${k}`);
			try {
				linkSync(holder, guard);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				let taker = contents(guard);
				if (taker === undefined) return true;
				if (taker !== null && await abandoned(taker, probe)) continue;
				return false;
			}
			if (contents(file) === seen) remove(file);
			if (contents(file) === seen) {
				// Windows won't let it go yet: another may take it over meanwhile, and this one later.
				remove(guard);
				return false;
			}
			// Only once `seen` is gone, never to return: until then a guard says who may take it over.
			for (let name of readdirSync(folder)) {
				if (name.startsWith(guards)) remove(join(folder, name));
			}
			return true;
		}
	};
	live.add(mine);
	try {
		writeWhole(holder, mine);
		let deadline = Date.now() + LOCK_WAIT_MS;
		let held: { seen: string; at: number } | undefined;
		for (let wait = 50;; wait = Math.min(wait * 2, 1000)) {
			try {
				linkSync(holder, file);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			let seen = contents(file);
			let checked = held !== undefined && held.seen === seen
				&& Date.now() - held.at < LOCK_CHECK_MS;
			if (typeof seen === "string" && !checked) {
				if (!await abandoned(seen, probe)) held = { seen, at: Date.now() };
				else if (await takeOver(seen)) continue;
			}
			if (Date.now() > deadline) {
				throw new SessionFailed("Another chopin has held the session lock for too long.");
			}
			await new Promise(resolve => setTimeout(resolve, wait));
		}
		try {
			return await f();
		} finally {
			if (contents(file) === mine) remove(file);
		}
	} finally {
		live.delete(mine);
		remove(holder);
	}
}

/** An agent account Windows recorded for a caller: its name, SID and the app it was made for. */
export type AgentUser = { name: string; sid?: string; registrationId?: string };

/**
 * The agent accounts in `reg query <AGENT_USERS_KEY>\<owner SID>\AgentUsers /s` output, with the app
 * each was made for (`RegistrationId`).
 */
export function agentUsersOf(shown: string): AgentUser[] {
	let users: AgentUser[] = [];
	let current: AgentUser | undefined;
	for (let line of shown.split(/\r?\n/)) {
		if (line.startsWith("HKEY_")) {
			// An account's own key; any key under it holds none of its values.
			let key = line.match(/\\AgentUsers\\([^\\]+)$/);
			current = key ? { name: key[1]! } : undefined;
			if (current) users.push(current);
			continue;
		}
		let value = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/);
		if (!value || !current) continue;
		if (value[1] === "RegistrationId") current.registrationId = value[2]!.trim();
		if (value[1] === "SID") current.sid = value[2]!.trim();
	}
	return users;
}

/** The SID in `whoami /user /fo csv /nh` output: `"machine\user","S-1-5-…"`. */
export function sidOf(shown: string) {
	return shown.match(/"(S-1-[\d-]+)"/)?.[1];
}

/** What `file` printed; nothing when it failed or didn't finish, as what it printed may be cut. */
const execText = (file: string, args: string[]) =>
	new Promise<string>(resolve => {
		execFile(file, args, { timeout: 30_000, windowsHide: true }, (error, stdout) =>
			resolve(error ? "" : String(stdout)));
	});

/** Windows' own `program`, never one found on PATH. */
function system32(program: string) {
	return win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", program);
}

/** The agent accounts Windows recorded for this process's user. */
export async function recordedAgentUsers(read = execText): Promise<AgentUser[]> {
	let sid = sidOf(await read(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"]));
	if (!sid) return [];
	return agentUsersOf(
		await read(system32("reg.exe"), ["query", `${AGENT_USERS_KEY}\\${sid}\\AgentUsers`, "/s"]),
	);
}

/**
 * Ends the sessions a chopin of `state` left when it died: each record's whose chopin is gone, while
 * Windows still has that account (by name and SID: a name Windows gives again is another account's),
 * and each agent account Windows recorded as made for this state directory's app that no record names
 * (a chopin died inside provision, or stopped waiting for one Windows made anyway). It holds the provision
 * lock throughout, so no session is being made meanwhile, and every one made is named in its record.
 * Nothing is ended on what can't be told: a record whose chopin may still run (its start can't be
 * read, or wasn't recorded) is kept, and while any record can't be read, accounts no record names
 * wait for the next sweep, as it may name one. Accounts of other apps are never touched. Says which
 * accounts it ended: those Windows deprovisioned, or said were gone.
 */
export async function sweepSessions(options: {
	state: string;
	run: WxcRun;
	probe?: StartProbe;
	agentUsers?: () => Promise<AgentUser[]>;
}) {
	let { state, run } = options;
	let probe = answering(options.probe ?? processStart());
	let appId = appIdFor(state);
	return await withProvisionLock(state, probe, async () => {
		let folder = controlFolder(state, `sweep-${randomBytes(4).toString("hex")}`);
		try {
			mkdirSync(folder, { recursive: true });
			let life = join(folder, "life.json");
			writeFileSync(life, JSON.stringify({ version: "1.0.0" }));
			// A session never started can't be stopped; deprovision says whether it is gone.
			let end = async (sandboxId: string) => {
				await run([life, "--operation", "stop", "--container-id", sandboxId], SESSION_STEP_MS);
				let done = await run(
					[life, "--operation", "deprovision", "--container-id", sandboxId],
					SESSION_STEP_MS,
				);
				return done.code === 0 || wxcStale(done);
			};
			let users = (await (options.agentUsers ?? recordedAgentUsers)()).filter(user =>
				user.registrationId === appId
			);
			let { records, unreadable } = readRecords(state);
			let named = new Set(records.flatMap(record => record.agentUserName ?? []));
			let ended: string[] = [];
			for (let record of records) {
				if (await holds({ pid: record.owner, processStart: record.ownerStart }, probe)) continue;
				// Its account, unless it is gone: Windows may give a deleted account's name, and so
				// its id, to an account it makes later, which has a SID of its own.
				let account = record.agentUserSid === undefined
					? undefined
					: users.find(user =>
						user.name === record.agentUserName && user.sid === record.agentUserSid
					);
				if (account && record.sandboxId) {
					// One Windows didn't end keeps its record, for the next sweep.
					if (!await end(record.sandboxId)) continue;
					ended.push(account.name);
				}
				rmSync(controlFolder(state, record.id), { recursive: true, force: true });
				rmSync(join(sessionsFolder(state), `${record.id}.json`), { force: true });
			}
			if (!unreadable) {
				for (let user of users) {
					if (named.has(user.name)) continue;
					if (await end(sandboxIdOf(user.name, appId))) ended.push(user.name);
				}
			}
			return ended;
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
}
