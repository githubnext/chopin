import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { processStart, type StartProbe } from "./workspace";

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

/** One `wxc-exec.exe` call: its exit code and what it printed. */
export type WxcRun = (
	args: string[],
	timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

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

function writeRecord(state: string, record: SessionRecord) {
	let folder = sessionsFolder(state);
	mkdirSync(folder, { recursive: true });
	let file = join(folder, `${record.id}.json`);
	writeFileSync(`${file}.tmp`, JSON.stringify(record));
	renameSync(`${file}.tmp`, file);
}

/** Every session record of `state`, unreadable ones left out. */
export function sessionRecords(state: string): SessionRecord[] {
	let folder = sessionsFolder(state);
	let names: string[];
	try {
		names = readdirSync(folder).filter(name => name.endsWith(".json"));
	} catch {
		return [];
	}
	let records: SessionRecord[] = [];
	for (let name of names) {
		try {
			let record = JSON.parse(readFileSync(join(folder, name), "utf8")) as SessionRecord;
			if (typeof record.id === "string" && typeof record.owner === "number") records.push(record);
		} catch { /* Being written, or not one of ours. */ }
	}
	return records;
}

/** MXC's error message in what a failed `wxc-exec` printed, or the text itself. */
export function wxcError(stdout: string, stderr: string) {
	for (let text of [stdout, stderr]) {
		try {
			let error = JSON.parse(text.trim().split("\n").at(-1) ?? "")?.error;
			if (error?.message) {
				return [error.message, error.remediation, error.nativeCode].filter(Boolean).join(" ");
			}
		} catch { /* Not JSON. */ }
	}
	return (stderr || stdout).trim().slice(0, 500) || "no output";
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
					let code = error ? (typeof error.code === "number" ? error.code : null) : 0;
					resolve({ code, stdout: String(stdout), stderr: String(stderr) });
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
	let probe = options.probe ?? processStart();
	let appId = appIdFor(state);
	let queue: Promise<unknown> = Promise.resolve();
	let ownerStart: Promise<string | undefined> = probe(process.pid).then(start => start?.id);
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
		let said = wxcError(done.stdout, done.stderr);
		// A session already gone is as good as ended.
		if (operation !== "start" && /stale_id|not found/i.test(said)) return;
		throw new SessionFailed(
			done.code === null
				? `Windows didn't ${operation} the agent's session within ${SESSION_STEP_MS / 1000} s.`
				: `Windows couldn't ${operation} the agent's session: ${said}`,
		);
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
		let said = "";
		for (let wait of PROVISION_TRIES) {
			if (wait) await new Promise(resolve => setTimeout(resolve, wait));
			let done = await run([iso, "--operation", "provision"], SESSION_STEP_MS);
			if (done.code === null) {
				throw new SessionFailed(
					`Windows didn't create the agent's session within ${SESSION_STEP_MS / 1000} s.`,
				);
			}
			if (done.code === 0) {
				let result = JSON.parse(done.stdout).result as {
					sandboxId: string;
					metadata: { agentUserName: string; agentUserSid: string };
				};
				return {
					id,
					sandboxId: result.sandboxId,
					agentUserName: result.metadata.agentUserName,
					agentUserSid: result.metadata.agentUserSid,
				};
			}
			said = wxcError(done.stdout, done.stderr);
			if (!said.toLowerCase().includes(BUSY)) break;
		}
		throw new SessionFailed(`Windows couldn't create the agent's session: ${said}`);
	};
	return {
		appId,
		/**
		 * A new session, recorded before Windows is asked for it, and again once made: whatever the
		 * connector dies in, the next one finds it.
		 */
		async provision(): Promise<Session> {
			let id = randomBytes(8).toString("hex");
			let start = await ownerStart;
			let record: SessionRecord = {
				id,
				owner: process.pid,
				...start ? { ownerStart: start } : {},
				appId,
				at: Date.now(),
			};
			writeRecord(state, record);
			let made = queue.then(() => withProvisionLock(state, probe, () => provisionNow(id)));
			queue = made.catch(() => {});
			let session: Session;
			try {
				session = await made;
			} catch (error) {
				rmSync(join(sessionsFolder(state), `${id}.json`), { force: true });
				throw error;
			}
			writeRecord(state, { ...record, ...session });
			return session;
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

/**
 * Hold the provision lock of `state` while `f` runs: a file made only if absent, naming its holder,
 * taken over when that holder has died.
 */
export async function withProvisionLock<T>(
	state: string,
	probe: StartProbe,
	f: () => Promise<T>,
): Promise<T> {
	let file = join(state, "windows", "provision.lock");
	mkdirSync(join(state, "windows"), { recursive: true });
	let me = JSON.stringify({ pid: process.pid, start: (await probe(process.pid))?.id });
	for (let waited = 0;; waited += 200) {
		try {
			let handle = openSync(file, "wx");
			writeFileSync(handle, me);
			closeSync(handle);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let holder: { pid?: unknown; start?: unknown } = {};
		try {
			holder = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			// Being written: its maker is alive, unless it stays so for long.
			let age = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
			if (age < 10_000) {
				await new Promise(resolve => setTimeout(resolve, 200));
				continue;
			}
		}
		let alive = typeof holder.pid === "number"
			&& (await probe(holder.pid).catch(() => undefined))?.id === holder.start;
		if (!alive) rmSync(file, { force: true });
		else await new Promise(resolve => setTimeout(resolve, 200));
		if (waited > 10 * SESSION_STEP_MS) {
			throw new SessionFailed("Another chopin has held the session lock for too long.");
		}
	}
	try {
		return await f();
	} finally {
		rmSync(file, { force: true });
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
		let key = line.match(/\\AgentUsers\\([^\\]+)$/);
		if (key) {
			current = { name: key[1]! };
			users.push(current);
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

const execText = (file: string, args: string[]) =>
	new Promise<string>(resolve => {
		execFile(file, args, { timeout: 30_000, windowsHide: true }, (_error, stdout) =>
			resolve(String(stdout)));
	});

/** The agent accounts Windows recorded for this process's user. */
export async function recordedAgentUsers(read = execText): Promise<AgentUser[]> {
	let sid = sidOf(await read("whoami.exe", ["/user", "/fo", "csv", "/nh"]));
	if (!sid) return [];
	return agentUsersOf(
		await read("reg.exe", ["query", `${AGENT_USERS_KEY}\\${sid}\\AgentUsers`, "/s"]),
	);
}

/**
 * Ends the sessions a chopin of `state` left when it died: each record whose chopin is gone, and each
 * agent account Windows recorded as made for this state directory's app that no record names (a
 * chopin died inside provision, before Windows answered). A session whose chopin still runs is left
 * alone; while such a chopin is mid-provision, unnamed accounts wait for the next sweep, as one may be
 * the account it is being given. Accounts of other apps are never touched.
 */
export async function sweepSessions(options: {
	state: string;
	run: WxcRun;
	probe?: StartProbe;
	agentUsers?: () => Promise<AgentUser[]>;
}) {
	let { state, run } = options;
	let probe = options.probe ?? processStart();
	let appId = appIdFor(state);
	let life = join(controlFolder(state, "sweep"), "life.json");
	mkdirSync(controlFolder(state, "sweep"), { recursive: true });
	writeFileSync(life, JSON.stringify({ version: "1.0.0" }));
	let end = async (sandboxId: string) => {
		for (let operation of ["stop", "deprovision"]) {
			await run([life, "--operation", operation, "--container-id", sandboxId], SESSION_STEP_MS);
		}
	};
	let alive = async (record: SessionRecord) =>
		record.ownerStart !== undefined
		&& (await probe(record.owner).catch(() => undefined))?.id === record.ownerStart;
	let named = new Set<string>();
	let provisioning = false;
	let ended: string[] = [];
	for (let record of sessionRecords(state)) {
		if (record.agentUserName) named.add(record.agentUserName);
		if (await alive(record)) {
			if (!record.agentUserName) provisioning = true;
			continue;
		}
		if (record.sandboxId) await end(record.sandboxId);
		if (record.agentUserName) ended.push(record.agentUserName);
		rmSync(controlFolder(state, record.id), { recursive: true, force: true });
		rmSync(join(sessionsFolder(state), `${record.id}.json`), { force: true });
	}
	if (!provisioning) {
		for (let user of await (options.agentUsers ?? recordedAgentUsers)()) {
			if (user.registrationId !== appId || named.has(user.name)) continue;
			await end(sandboxIdOf(user.name, appId));
			ended.push(user.name);
		}
	}
	rmSync(controlFolder(state, "sweep"), { recursive: true, force: true });
	return ended;
}
