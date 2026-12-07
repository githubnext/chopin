import { afterEach, expect, jest, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentUsersOf,
	appIdFor,
	BUSY,
	knownAgentUsers,
	recordedAgentUsers,
	sandboxIdOf,
	type Session,
	SESSION_STEP_MS,
	SessionFailed,
	type SessionRecord,
	sessionRecords,
	sidOf,
	sweepSessions,
	windowsEnvironment,
	windowsSessions,
	withProvisionLock,
	wxcError,
	type WxcRun,
	wxcRunner,
} from "./windows-session";

let folders: string[] = [];
let children: ChildProcess[] = [];
afterEach(() => {
	for (let child of children.splice(0)) child.kill();
	for (let folder of folders.splice(0)) {
		spawnSync("chmod", ["-R", "u+rwx", folder]);
		rmSync(folder, { recursive: true, force: true });
	}
});

function state() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-sessions-"));
	folders.push(folder);
	return folder;
}

/** Every process started at "s<pid>"; `unreadable` ones' starts can't be read. */
function probe(unreadable: number[] = []) {
	return async (pid: number) => unreadable.includes(pid) ? undefined : { id: `s${pid}`, at: 0 };
}

/** The number of a process that has exited. */
function exited() {
	return spawnSync("true").pid!;
}

/** The number of another process, running until the test ends. */
function running() {
	let child = spawn("sleep", ["60"]);
	children.push(child);
	return child.pid!;
}

/**
 * A stand-in for `wxc-exec.exe`: provisions agent accounts named A1-B1, A2-B2, … for the app its
 * request names, and says what it was asked, in order. `answer` answers an operation instead.
 */
function fakeWxc(
	options: {
		busyFirst?: number;
		failWith?: string;
		hang?: boolean;
		/** The names of the accounts it makes, in order, before A1-B1, A2-B2, …. */
		names?: string[];
		answer?: (operation: string) => Awaited<ReturnType<WxcRun>> | undefined;
	} = {},
) {
	let calls: string[] = [];
	let accounts = new Set<string>();
	let sids = new Map<string, string>();
	let made = 0;
	let busy = options.busyFirst ?? 0;
	let running = 0;
	let most = 0;
	let run: WxcRun = async args => {
		let operation = args[args.indexOf("--operation") + 1]!;
		let id = args[args.indexOf("--container-id") + 1];
		calls.push(id && args.includes("--container-id") ? `${operation} ${id}` : operation);
		let answer = options.answer?.(operation);
		if (answer) return answer;
		if (operation === "provision") {
			running++;
			most = Math.max(most, running);
			await new Promise(resolve => setTimeout(resolve, 5));
			running--;
			if (options.hang) return { code: null, stdout: "", stderr: "" };
			if (options.failWith) {
				return {
					code: 1,
					stdout: JSON.stringify({ error: { code: "backend_error", message: options.failWith } }),
					stderr: "",
				};
			}
			if (busy > 0) {
				busy--;
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({
						error: { code: "backend_error", message: "AddUserAsync2 failed", nativeCode: BUSY },
					}),
				};
			}
			let appId = JSON.parse(readFileSync(args[0]!, "utf8")).isolationSession.provision.appId;
			made++;
			let name = options.names?.shift() ?? `A${made}-B${made}`;
			accounts.add(name);
			sids.set(name, `S-1-5-21-1-2-3-${1000 + made}`);
			return {
				code: 0,
				stdout: JSON.stringify({
					result: {
						sandboxId: sandboxIdOf(name, appId),
						metadata: {
							agentUserName: name,
							agentUserSid: `S-1-5-21-1-2-3-${1000 + made}`,
							ephemeralWorkspacePath: `C:\\Users\\${name}\\Shared`,
						},
					},
				}),
				stderr: "",
			};
		}
		let name = JSON.parse(Buffer.from(id!.slice(4), "base64url").toString()).agentUserName;
		if (!accounts.has(name)) {
			return {
				code: 1,
				stdout: JSON.stringify({
					error: { code: "stale_id", message: "The provision was not found." },
				}),
				stderr: "",
			};
		}
		if (operation === "deprovision") accounts.delete(name);
		return { code: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
	};
	return { run, calls, accounts, sids, most: () => most };
}

/** Windows' record of `wxc`'s accounts, all made for the app of `base`. */
function registry(base: string, wxc: ReturnType<typeof fakeWxc>) {
	return async () =>
		[...wxc.accounts].map(name => ({
			name,
			sid: wxc.sids.get(name),
			registrationId: appIdFor(base),
		}));
}

/** Rewrites the record of `session` in `base` as `change` says. */
function rewrite(base: string, session: Session, change: (record: SessionRecord) => SessionRecord) {
	let file = join(base, "windows", "sessions", `${session.id}.json`);
	writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, "utf8")))));
}

/** A record without what Windows said of its session, as one its chopin died inside provision. */
function unnamed(record: SessionRecord): SessionRecord {
	let { sandboxId: _s, agentUserName: _n, agentUserSid: _i, ...rest } = record;
	return rest;
}

test("a session's id is MXC's own, rebuilt from the account's name and the app", () => {
	// As provision returned it on Windows 26H2 for account P9-E4 made for app "chopin".
	expect(sandboxIdOf("P9-E4", "chopin")).toBe(
		"iso:eyJ2ZXJzaW9uIjoxLCJhZ2VudFVzZXJOYW1lIjoiUDktRTQiLCJhcHBJZCI6ImNob3BpbiJ9",
	);
	expect(appIdFor("C:\\Users\\ada\\.local\\state\\chopin")).toMatch(/^chopin-[0-9a-f]{8}$/);
	expect(appIdFor("a")).toBe(appIdFor("a"));
	expect(appIdFor("a")).not.toBe(appIdFor("b"));
});

test("a session is recorded before Windows is asked for it, and named once it is made", async () => {
	let base = state();
	let wxc = fakeWxc();
	let seen: SessionRecord[][] = [];
	let sessions = windowsSessions({
		state: base,
		wxcExec: "wxc-exec.exe",
		probe: probe(),
		run: async (args, timeout) => {
			if (args.includes("provision")) seen.push(sessionRecords(base));
			return wxc.run(args, timeout);
		},
	});
	let session = await sessions.provision();
	expect(seen[0]).toEqual([
		{
			id: session.id,
			owner: process.pid,
			ownerStart: `s${process.pid}`,
			appId: sessions.appId,
			at: expect.any(Number),
		},
	]);
	expect(sessionRecords(base)).toEqual([
		{
			...seen[0]![0]!,
			sandboxId: sandboxIdOf("A1-B1", sessions.appId),
			agentUserName: "A1-B1",
			agentUserSid: "S-1-5-21-1-2-3-1001",
		},
	]);
	await sessions.start(session);
	await sessions.end(session, async () => void wxc.calls.push("between"));
	expect(wxc.calls).toEqual([
		"provision",
		`start ${session.sandboxId}`,
		`stop ${session.sandboxId}`,
		"between",
		`deprovision ${session.sandboxId}`,
	]);
	expect(sessionRecords(base)).toEqual([]);
	expect(wxc.accounts.size).toBe(0);
});

test("provisions run one at a time, and one Windows refuses as busy is tried again", async () => {
	let wxc = fakeWxc({ busyFirst: 2 });
	let sessions = windowsSessions({
		state: state(),
		wxcExec: "wxc-exec.exe",
		probe: probe(),
		run: wxc.run,
	});
	let made = await Promise.all([sessions.provision(), sessions.provision(), sessions.provision()]);
	expect(new Set(made.map(session => session.agentUserName)).size).toBe(3);
	expect(wxc.most()).toBe(1);
	expect(wxc.calls.filter(call => call === "provision")).toHaveLength(5);
});

test("a provision Windows keeps refusing as busy fails after three tries, saying so", async () => {
	let wxc = fakeWxc({ busyFirst: 3 });
	let base = state();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	await expect(sessions.provision()).rejects.toThrow(
		new SessionFailed(
			`Windows couldn't create the agent's session: AddUserAsync2 failed (${BUSY}, Win32 error 1450 ERROR_NO_SYSTEM_RESOURCES)`,
		),
	);
	expect(wxc.calls).toEqual(["provision", "provision", "provision"]);
	expect(sessionRecords(base)).toEqual([]);
});

test("a provision Windows refuses, or never answers, fails with why, and leaves nothing behind", async () => {
	let base = state();
	let refused = windowsSessions({
		state: base,
		wxcExec: "wxc-exec.exe",
		probe: probe(),
		run: fakeWxc({ failWith: "Isolation sessions are turned off on this device." }).run,
	});
	await expect(refused.provision()).rejects.toThrow(
		new SessionFailed(
			"Windows couldn't create the agent's session: Isolation sessions are turned off on this device.",
		),
	);
	await refused.provision().catch(() => {});
	let hung = windowsSessions({
		state: base,
		wxcExec: "wxc-exec.exe",
		probe: probe(),
		run: fakeWxc({ hang: true }).run,
	});
	await expect(hung.provision()).rejects.toThrow(
		`Windows didn't create the agent's session within ${SESSION_STEP_MS / 1000} s.`,
	);
	expect(sessionRecords(base)).toEqual([]);
	// Nor the requests each provision gave wxc-exec.
	expect(readdirSync(join(base, "windows", "control"))).toEqual([]);
});

test("a provision whose answer can't be read fails with what wxc-exec printed", async () => {
	let base = state();
	let sessions = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe(),
		run: async () => ({ code: 0, stdout: "Provisioned.\r\n", stderr: "" }),
	});
	await expect(sessions.provision()).rejects.toThrow(
		new SessionFailed(
			"Windows created the agent's session, but wxc-exec's answer couldn't be read: Provisioned.",
		),
	);
	expect(sessionRecords(base)).toEqual([]);
});

test("wxc-exec that can't be run says why at once, and one that runs out of time says nothing failed", async () => {
	let missing = await wxcRunner("/nonexistent/wxc-exec.exe")(["--probe"], SESSION_STEP_MS);
	expect(missing).toMatchObject({ code: null, failed: expect.stringContaining("ENOENT") });
	let base = state();
	let script = join(base, "wxc-exec.exe");
	writeFileSync(script, "#!/bin/sh\n");
	chmodSync(script, 0o644);
	let blocked = await wxcRunner(script)(["--probe"], SESSION_STEP_MS);
	expect(blocked).toMatchObject({ code: null, failed: expect.stringContaining("EACCES") });
	let slow = await wxcRunner("sleep")(["5"], 100);
	expect(slow).toEqual({ code: null, stdout: "", stderr: "" });
	expect(await wxcRunner("sh")(["-c", "echo out; exit 3"], SESSION_STEP_MS)).toEqual({
		code: 3,
		stdout: "out\n",
		stderr: "",
	});
	let sessions = windowsSessions({
		state: base,
		wxcExec: "/nonexistent/wxc-exec.exe",
		probe: probe(),
	});
	// At once: with the clock stopped, no step's deadline or wait before trying again can come, and
	// it fails all the same.
	jest.useFakeTimers();
	let failed;
	try {
		failed = await sessions.provision().catch(error => error);
	} finally {
		jest.useRealTimers();
	}
	expect(failed).toBeInstanceOf(SessionFailed);
	expect(failed.message).toStartWith(
		"Windows couldn't create the agent's session: wxc-exec didn't run (ENOENT",
	);
});

test("a session MXC says is gone counts as ended, in any language, and one Windows merely didn't find doesn't", async () => {
	let base = state();
	let gone = { code: "stale_id", message: "Element nicht gefunden.", nativeCode: "0x80070490" };
	let stale = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe(),
		run: fakeWxc({
			answer: operation =>
				operation === "provision" ? undefined : {
					code: 1,
					stdout: JSON.stringify({ error: gone }),
					stderr: "",
				},
		}).run,
	});
	let session = await stale.provision();
	await stale.end(session);
	expect(sessionRecords(base)).toEqual([]);
	// Starting one that is gone is no start.
	await expect(stale.start(session)).rejects.toThrow(
		"Windows couldn't start the agent's session: Element nicht gefunden. (0x80070490, Win32 error 1168)",
	);
	let unfound = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe(),
		run: fakeWxc({
			answer: operation =>
				operation === "stop"
					? {
						code: 1,
						stdout: JSON.stringify({
							error: { code: "backend_error", message: "Element not found." },
						}),
						stderr: "",
					}
					: undefined,
		}).run,
	});
	let kept = await unfound.provision();
	await unfound.start(kept);
	await expect(unfound.end(kept)).rejects.toThrow(
		"Windows couldn't stop the agent's session: Element not found.",
	);
	expect(sessionRecords(base).map(record => record.id)).toEqual([kept.id]);
});

test("a session never started is deprovisioned without being stopped, so a refused stop can't keep its account", async () => {
	let base = state();
	// Measured with MXC 1.1.0 on Windows 11 26H2 (26300), as a standard user: `stop` of a session
	// provisioned and never started answered success (exit 0, `{"result":{}}`), twice, and
	// `deprovision` then removed its account. Nothing of such a session runs, so it isn't stopped at
	// all, and a stop that fails, on any build, can't keep its account and record.
	let wxc = fakeWxc({
		answer: operation =>
			operation === "stop"
				? {
					code: 1,
					stdout: JSON.stringify({ error: { code: "backend_error", message: "Not now." } }),
					stderr: "",
				}
				: undefined,
	});
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let session = await sessions.provision();
	let between = 0;
	await sessions.end(session, async () => void between++);
	expect(wxc.calls).toEqual(["provision", `deprovision ${session.sandboxId}`]);
	expect(between).toBe(1);
	expect([...wxc.accounts]).toEqual([]);
	expect(sessionRecords(base)).toEqual([]);
	// One asked to start is stopped first, even where its start failed.
	let started = await sessions.provision();
	await sessions.start(started);
	await expect(sessions.end(started)).rejects.toThrow(
		"Windows couldn't stop the agent's session: Not now.",
	);
	expect([...wxc.accounts]).toEqual([started.agentUserName]);
});

test("a session whose network can't be taken away first keeps its account and its record", async () => {
	let base = state();
	let wxc = fakeWxc();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let session = await sessions.provision();
	await sessions.start(session);
	await expect(sessions.end(session, async () => {
		throw new Error("The compartment is still in use.");
	})).rejects.toThrow("The compartment is still in use.");
	expect(wxc.calls).toEqual([
		"provision",
		`start ${session.sandboxId}`,
		`stop ${session.sandboxId}`,
	]);
	expect([...wxc.accounts]).toEqual([session.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([session.id]);
});

test("a session's program gets each variable once, in Windows' own way, with live stdio", async () => {
	let base = state();
	let wxc = fakeWxc();
	let started: Array<{ file: string; args: string[]; options: unknown }> = [];
	let sessions = windowsSessions({
		state: base,
		wxcExec: "C:\\chopin\\wxc-exec.exe",
		probe: probe(),
		run: wxc.run,
		spawnExec: ((file: string, args: string[], options: unknown) => {
			started.push({ file, args, options });
			return new EventEmitter();
		}) as never,
	});
	let session = await sessions.provision();
	sessions.exec(session, {
		command: ["cmd.exe", "/d", "/c", "atomic-acp.cmd"],
		cwd: "C:\\ProgramData\\chopin-1\\launches\\x\\repo",
		env: {
			Path: "C:\\tools",
			PATH: "C:\\later",
			HTTPS_PROXY: "http://127.0.0.1:9",
			gone: undefined,
		},
		stdin: "pipe",
	});
	let [call] = started;
	expect(call!.file).toBe("C:\\chopin\\wxc-exec.exe");
	expect(call!.args.slice(1)).toEqual([
		"--operation",
		"exec",
		"--container-id",
		session.sandboxId,
		"--",
		"cmd.exe",
		"/d",
		"/c",
		"atomic-acp.cmd",
	]);
	expect(call!.options).toEqual({ stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	expect(JSON.parse(readFileSync(call!.args[0]!, "utf8"))).toEqual({
		version: "1.0.0",
		process: {
			cwd: "C:\\ProgramData\\chopin-1\\launches\\x\\repo",
			env: ["PATH=C:\\later", "HTTPS_PROXY=http://127.0.0.1:9"],
			inheritDefaultEnv: true,
			timeout: 0,
		},
	});
	// A whole command line, as a tools build's is, goes in the request, with nothing after it.
	sessions.exec(session, {
		command: { commandLine: 'powershell.exe -File "C:\\b\\build.ps1"' },
		cwd: "C:\\b",
		env: {},
		stdin: "ignore",
	});
	let line = started[1]!;
	expect(line.args.slice(1)).toEqual(["--operation", "exec", "--container-id", session.sandboxId]);
	expect(JSON.parse(readFileSync(line.args[0]!, "utf8")).process.commandLine).toBe(
		'powershell.exe -File "C:\\b\\build.ps1"',
	);
	expect(windowsEnvironment({ SystemRoot: "C:\\Windows", SYSTEMROOT: "D:\\W", "=C:": "x" }))
		.toEqual([
			"SYSTEMROOT=D:\\W",
		]);
});

test("MXC's error is read from what it printed", () => {
	expect(
		wxcError(
			"",
			`{"error":{"code":"backend_error","message":"No active session exists.","remediation":"Start a session first.","nativeCode":"0x80070520"}}`,
		),
	).toBe("No active session exists. (0x80070520, Win32 error 1312) Start a session first.");
	expect(wxcError("", "plain words\n")).toBe("plain words");
	expect(wxcError("", "")).toBe("no output");
});

test("the agent accounts Windows recorded, and for which app, are read from the registry", () => {
	// `reg query …\Data2\Users\<SID>\AgentUsers /s` on Windows 26H2, with two accounts.
	let shown = [
		"",
		"HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users\\S-1-5-21-9-500\\AgentUsers\\Z9-T5",
		"    ProfileDir    REG_SZ    C:\\Users\\Z9-T5",
		"    SID    REG_SZ    S-1-5-21-9-1033",
		"    Durable    REG_DWORD    0x1",
		"    RegistrationId    REG_SZ    chopin-0a1b2c3d",
		"",
		"HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users\\S-1-5-21-9-500\\AgentUsers\\A5-X7",
		"    RegistrationId    REG_SZ    other-app",
		"",
		// A key under an account's holds none of the account's values.
		"HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users\\S-1-5-21-9-500\\AgentUsers\\A5-X7\\Extra",
		"    RegistrationId    REG_SZ    chopin-0a1b2c3d",
		"",
	].join("\r\n");
	expect(agentUsersOf(shown)).toEqual([
		{ name: "Z9-T5", sid: "S-1-5-21-9-1033", registrationId: "chopin-0a1b2c3d" },
		{ name: "A5-X7", registrationId: "other-app" },
	]);
	expect(sidOf('"workstation\\ada","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n')).toBe(
		"S-1-5-21-1111111111-2222222222-3333333333-1001",
	);
	expect(sidOf("")).toBeUndefined();
});

test("the registry is read with Windows' own whoami and reg, never ones found on PATH", async () => {
	let asked: string[] = [];
	let users = await recordedAgentUsers(async (file, args) => {
		asked.push([file, ...args].join(" "));
		return file.endsWith("whoami.exe")
			? '"workstation\\ada","S-1-5-21-1-2-3-1001"\r\n'
			: "HKEY_LOCAL_MACHINE\\X\\AgentUsers\\Z9-T5\r\n    RegistrationId    REG_SZ    chopin-1\r\n";
	});
	let windows = process.env.SystemRoot ?? "C:\\Windows";
	expect(asked).toEqual([
		`${windows}\\System32\\whoami.exe /user /fo csv /nh`,
		`${windows}\\System32\\reg.exe query HKLM\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users\\S-1-5-21-1-2-3-1001\\AgentUsers /s`,
	]);
	expect(users).toEqual([{ name: "Z9-T5", registrationId: "chopin-1" }]);
});

/** What `reg query` prints of `key`, the key itself first, then a key for each of `under`. */
function listing(key: string, under: string[]) {
	return ["", key, "    Start    REG_DWORD    0x3", "", ...under.map(name => `${key}\\${name}`), ""]
		.join("\r\n");
}

test("a reading of the agent accounts that must be known tells accounts that aren't there from a registry that couldn't be read", async () => {
	let windows = process.env.SystemRoot ?? "C:\\Windows";
	let root = "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession";
	let me = "S-1-5-21-1-2-3-1001";
	let accounts =
		`\r\n${root}\\Data2\\Users\\${me}\\AgentUsers\\Z9-T5\r\n    SID    REG_SZ    S-1-5-21-9-1033\r\n    RegistrationId    REG_SZ    chopin-1\r\n`;
	/** A reader of a registry holding `keys` (each key's subkeys), failing on `failing`. */
	let reader =
		(keys: Record<string, string[]>, failing = "") => async (file: string, args: string[]) => {
			let asked = `${[file, ...args].join(" ")} `;
			if (failing && asked.includes(failing)) throw new Error(`${file} failed`);
			if (file === `${windows}\\System32\\whoami.exe`) return `"workstation\\ada","${me}"\r\n`;
			let key = args[1]!.replace(/^HKLM\\/, "HKEY_LOCAL_MACHINE\\");
			if (args[2] === "/s") return accounts;
			return listing(key, keys[key] ?? []);
		};
	let full = {
		[root]: ["Parameters", "Data2"],
		[`${root}\\Data2`]: ["Users"],
		[`${root}\\Data2\\Users`]: [me, "S-1-5-21-1-2-3-1002"],
		[`${root}\\Data2\\Users\\${me}`]: ["AgentUsers"],
	};
	expect(await knownAgentUsers(reader(full))).toEqual([
		{ name: "Z9-T5", sid: "S-1-5-21-9-1033", registrationId: "chopin-1" },
	]);
	// Keys that aren't there say there are no accounts: none were made for this user yet.
	expect(
		await knownAgentUsers(reader({ ...full, [`${root}\\Data2\\Users`]: ["S-1-5-21-1-2-3-1002"] })),
	)
		.toEqual([]);
	expect(await knownAgentUsers(reader({ ...full, [root]: ["Parameters"] }))).toEqual([]);
	// Any reading that fails says nothing of them.
	for (
		let failing of [
			"whoami.exe",
			`query HKLM\\SYSTEM\\CurrentControlSet\\Services\\IsolationSession `,
			"\\Data2\\Users ",
			"AgentUsers /s",
		]
	) {
		await expect(knownAgentUsers(reader(full, failing)), failing).rejects.toThrow();
	}
	let nobody = async (file: string) => file.endsWith("whoami.exe") ? "" : listing(root, []);
	await expect(knownAgentUsers(nobody)).rejects.toThrow(SessionFailed);
});

test("a complete sweep reads the agent accounts as they must be known: one it can't read fails, where another sweep takes it for none", async () => {
	if (process.platform === "win32") return;
	let base = state();
	let wxc = fakeWxc();
	expect(await sweepSessions({ state: base, run: wxc.run, probe: probe() })).toEqual([]);
	await expect(sweepSessions({ state: base, run: wxc.run, probe: probe(), complete: true }))
		.rejects.toThrow();
});

test("an account no record names is ended even when a record of a gone session had its name, as it has another SID", async () => {
	let base = state();
	let wxc = fakeWxc({ names: ["N1-N1", "N1-N1"] });
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	// A chopin that died ended its session but not its record; Windows gave the name to an account
	// a chopin then died making, before its record named it.
	let gone = await sessions.provision();
	let owner = exited();
	rewrite(base, gone, record => ({ ...record, owner }));
	let deadRecord = readFileSync(join(base, "windows", "sessions", `${gone.id}.json`), "utf8");
	await sessions.end(gone);
	let unrecorded = await sessions.provision();
	rmSync(join(base, "windows", "sessions", `${unrecorded.id}.json`));
	writeFileSync(join(base, "windows", "sessions", `${gone.id}.json`), deadRecord);
	expect(unrecorded.agentUserName).toBe(gone.agentUserName);
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: registry(base, wxc),
	});
	expect(ended).toEqual([unrecorded.agentUserName]);
	expect(wxc.accounts.size).toBe(0);
	expect(sessionRecords(base)).toEqual([]);
});

test("the sweep ends what a dead chopin left, and nothing of a live one's or another app's", async () => {
	let base = state();
	let wxc = fakeWxc();
	// A dead chopin made two sessions, the second still unnamed (it died inside provision, after
	// Windows made the account); this one, still running, made a third.
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let one = await sessions.provision();
	let two = await sessions.provision();
	let three = await sessions.provision();
	let dead = exited();
	rewrite(base, one, record => ({ ...record, owner: dead, ownerStart: `s${dead}` }));
	rewrite(base, two, record => ({ ...unnamed(record), owner: dead, ownerStart: `s${dead}` }));
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: async () => [
			...await registry(base, wxc)(),
			{ name: "Q1-Q1", registrationId: "another-app" },
		],
	});
	expect(ended.sort()).toEqual([one.agentUserName, two.agentUserName].sort());
	expect([...wxc.accounts]).toEqual([three.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([three.id]);
	expect(wxc.calls).not.toContain(`stop ${sandboxIdOf("Q1-Q1", "another-app")}`);
	expect(readdirSync(join(base, "windows", "control"))).toEqual([three.id]);
});

test("a sweep asked to be complete fails, having ended all it could, while it leaves anything that may still run", async () => {
	let base = state();
	let refuse = true;
	let wxc = fakeWxc({
		answer: operation =>
			operation === "deprovision" && refuse
				? {
					code: 1,
					stdout: JSON.stringify({ error: { code: "backend_error", message: "busy" } }),
					stderr: "",
				}
				: undefined,
	});
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let dead = exited();
	// A dead chopin's recorded session, and an account of this app no record names.
	let recorded = await sessions.provision();
	let unnamedOne = await sessions.provision();
	rewrite(base, recorded, record => ({ ...record, owner: dead, ownerStart: `s${dead}` }));
	rmSync(join(base, "windows", "sessions", `${unnamedOne.id}.json`));
	let sweep = () =>
		sweepSessions({
			state: base,
			run: wxc.run,
			probe: probe(),
			agentUsers: registry(base, wxc),
			complete: true,
		});
	await expect(sweep()).rejects.toThrow("2 session(s) left from before may still run.");
	refuse = false;
	expect((await sweep()).sort()).toEqual(
		[recorded.agentUserName, unnamedOne.agentUserName].sort(),
	);
	expect(wxc.accounts.size).toBe(0);
	// A record it can't read may name a session that runs.
	writeFileSync(join(base, "windows", "sessions", "0123456789abcdef.json"), "{");
	await expect(sweep()).rejects.toThrow("A session record couldn't be read");
	rmSync(join(base, "windows", "sessions", "0123456789abcdef.json"));
	expect(await sweep()).toEqual([]);
	// Nor one another process that still runs holds.
	let other = await sessions.provision();
	let alive = running();
	rewrite(base, other, record => ({ ...record, owner: alive, ownerStart: `s${alive}` }));
	await expect(sweep()).rejects.toThrow("1 session(s) left from before may still run.");
	expect(wxc.accounts.has(other.agentUserName)).toBe(true);
});

test("the sweep ends the session of a chopin whose number another process now has", async () => {
	let base = state();
	let wxc = fakeWxc();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let session = await sessions.provision();
	rewrite(base, session, record => ({ ...record, ownerStart: "a start long gone" }));
	expect(
		await sweepSessions({
			state: base,
			run: wxc.run,
			probe: probe(),
			agentUsers: registry(base, wxc),
		}),
	).toEqual([session.agentUserName]);
	expect(wxc.accounts.size).toBe(0);
});

test("an account Windows made again with a dead chopin's account's name is never ended for it", async () => {
	let base = state();
	let wxc = fakeWxc({ names: ["N1-N1", "N1-N1"] });
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	// A chopin ended its session and died before removing its record; Windows then gave the
	// account's name to this chopin's next session.
	let gone = await sessions.provision();
	let owner = exited();
	rewrite(base, gone, record => ({ ...record, owner }));
	let deadRecord = readFileSync(join(base, "windows", "sessions", `${gone.id}.json`), "utf8");
	await sessions.end(gone);
	writeFileSync(join(base, "windows", "sessions", `${gone.id}.json`), deadRecord);
	let live = await sessions.provision();
	expect(live.agentUserName).toBe(gone.agentUserName);
	expect(live.agentUserSid).not.toBe(gone.agentUserSid);
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: registry(base, wxc),
	});
	expect(ended).toEqual([]);
	expect([...wxc.accounts]).toEqual([live.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([live.id]);
	// Nor for a record that doesn't say which account it was, whatever Windows says of the name.
	let { agentUserSid: _sid, ...sidless } = JSON.parse(deadRecord) as SessionRecord;
	writeFileSync(join(base, "windows", "sessions", `${gone.id}.json`), JSON.stringify(sidless));
	expect(
		await sweepSessions({
			state: base,
			run: wxc.run,
			probe: probe(),
			agentUsers: async () => [{ name: live.agentUserName, registrationId: appIdFor(base) }],
		}),
	).toEqual([]);
	expect([...wxc.accounts]).toEqual([live.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([live.id]);
});

test("the sweep ends the session of a chopin that recorded no start, once its number is another's", async () => {
	let base = state();
	let wxc = fakeWxc();
	// Its start couldn't be read as it provisioned.
	let sessions = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe([process.pid]),
		run: wxc.run,
	});
	let session = await sessions.provision();
	let other = running();
	rewrite(base, session, record => ({ ...record, owner: other, at: Date.now() - 3_600_000 }));
	// The process with its number now started a minute ago, long after the record was written.
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: async pid => ({ id: `s${pid}`, at: Date.now() - 60_000 }),
		agentUsers: registry(base, wxc),
	});
	expect(ended).toEqual([session.agentUserName]);
	expect(wxc.accounts.size).toBe(0);
});

test("a session a live chopin makes while a sweep runs is never ended by it", async () => {
	let base = state();
	let wxc = fakeWxc();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let made: Promise<Session> | undefined;
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: async () => {
			// Windows' accounts are read as a provision starts.
			made = sessions.provision();
			await Promise.race([made, new Promise(resolve => setTimeout(resolve, 100))]);
			return registry(base, wxc)();
		},
	});
	let session = await made!;
	expect(ended).toEqual([]);
	expect([...wxc.accounts]).toEqual([session.agentUserName]);
	expect(sessionRecords(base).map(record => record.agentUserName)).toEqual([
		session.agentUserName,
	]);
});

test("while a chopin waits to provision, an account no record names is ended, as none is being made", async () => {
	let base = state();
	let wxc = fakeWxc();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let left = await sessions.provision();
	rmSync(join(base, "windows", "sessions", `${left.id}.json`));
	mkdirSync(join(base, "windows", "sessions"), { recursive: true });
	writeFileSync(
		join(base, "windows", "sessions", "aaaa.json"),
		JSON.stringify({
			id: "aaaa",
			owner: process.pid,
			ownerStart: `s${process.pid}`,
			appId: appIdFor(base),
			at: 0,
		}),
	);
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: registry(base, wxc),
	});
	expect(ended).toEqual([left.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual(["aaaa"]);
});

test("a sweep keeps a live chopin's sessions when it can't tell when that chopin started", async () => {
	let base = state();
	let wxc = fakeWxc();
	// This chopin's start couldn't be read as it recorded its first session, nor as the sweep looks.
	let sessions = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe([process.pid]),
		run: wxc.run,
	});
	let unrecorded = await sessions.provision();
	expect(sessionRecords(base)[0]!.ownerStart).toBeUndefined();
	let recorded = await windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run })
		.provision();
	for (let unreadable of [[], [process.pid]]) {
		let ended = await sweepSessions({
			state: base,
			run: wxc.run,
			probe: probe(unreadable),
			agentUsers: registry(base, wxc),
		});
		expect(ended).toEqual([]);
	}
	expect([...wxc.accounts].sort()).toEqual(
		[unrecorded.agentUserName, recorded.agentUserName].sort(),
	);
	// Once that chopin is gone, they are ended, start or none.
	let dead = exited();
	for (let session of [unrecorded, recorded]) {
		rewrite(base, session, record => ({ ...record, owner: dead }));
	}
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe([dead]),
		agentUsers: registry(base, wxc),
	});
	expect(ended.sort()).toEqual([unrecorded.agentUserName, recorded.agentUserName].sort());
});

test("a chopin whose start can't be read yet still provisions, and records its start once it can", async () => {
	let base = state();
	let asked = 0;
	let sessions = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: async pid => {
			if (asked++ === 0) throw new Error("PowerShell didn't answer.");
			return { id: `s${pid}`, at: 0 };
		},
		run: fakeWxc().run,
	});
	let first = await sessions.provision();
	let second = await sessions.provision();
	let starts = Object.fromEntries(
		sessionRecords(base).map(record => [record.id, record.ownerStart]),
	);
	expect(starts).toEqual({ [first.id]: undefined, [second.id]: `s${process.pid}` });
});

test("while a record can't be read, accounts no record names are left for the next sweep", async () => {
	let base = state();
	let wxc = fakeWxc();
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let live = await sessions.provision();
	let dead = await sessions.provision();
	let owner = exited();
	rewrite(base, dead, record => ({ ...record, owner }));
	// As a record being replaced reads on Windows for a moment, whichever session it names.
	writeFileSync(join(base, "windows", "sessions", `${live.id}.json`), "{");
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: registry(base, wxc),
	});
	expect(ended).toEqual([dead.agentUserName]);
	expect([...wxc.accounts]).toEqual([live.agentUserName]);
});

test("a sweep counts a session ended only once Windows ended it, and keeps the record of one it didn't", async () => {
	let base = state();
	let refusing = true;
	let wxc = fakeWxc({
		answer: operation =>
			refusing && operation !== "provision"
				? {
					code: 1,
					stdout: JSON.stringify({ error: { code: "backend_error", message: "Access denied" } }),
					stderr: "",
				}
				: undefined,
	});
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let recorded = await sessions.provision();
	let unrecorded = await sessions.provision();
	let owner = exited();
	rewrite(base, recorded, record => ({ ...record, owner }));
	rmSync(join(base, "windows", "sessions", `${unrecorded.id}.json`));
	let sweep = () =>
		sweepSessions({ state: base, run: wxc.run, probe: probe(), agentUsers: registry(base, wxc) });
	expect(await sweep()).toEqual([]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([recorded.id]);
	refusing = false;
	expect((await sweep()).sort()).toEqual(
		[recorded.agentUserName, unrecorded.agentUserName].sort(),
	);
	expect(sessionRecords(base)).toEqual([]);
	expect(wxc.accounts.size).toBe(0);
});

test("sweeps at once each give wxc-exec a request of their own, and leave none behind", async () => {
	let base = state();
	let missing: string[] = [];
	let wxc = fakeWxc();
	let run: WxcRun = async (args, timeout) => {
		if (!existsSync(args[0]!)) missing.push(args.join(" "));
		return wxc.run(args, timeout);
	};
	let sessions = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let left = await sessions.provision();
	rmSync(join(base, "windows", "sessions", `${left.id}.json`));
	rmSync(join(base, "windows", "control", left.id), { recursive: true });
	let slowly = async () => {
		await new Promise(resolve => setTimeout(resolve, 50));
		return [{ name: left.agentUserName, registrationId: appIdFor(base) }];
	};
	let both = await Promise.all([
		sweepSessions({ state: base, run, probe: probe(), agentUsers: registry(base, wxc) }),
		sweepSessions({ state: base, run, probe: probe(), agentUsers: slowly }),
	]);
	expect(both.flat()).toEqual([left.agentUserName, left.agentUserName]);
	expect(missing).toEqual([]);
	await expect(sweepSessions({
		state: base,
		run,
		probe: probe(),
		agentUsers: async () => {
			throw new Error("reg.exe failed");
		},
	})).rejects.toThrow("reg.exe failed");
	expect(readdirSync(join(base, "windows", "control"))).toEqual([]);
});

test("the provision lock is taken over from a chopin that died holding it, and waited for from a live one", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	let lock = join(base, "windows", "provision.lock");
	let dead = exited();
	writeFileSync(lock, JSON.stringify({ pid: dead, processStart: `s${dead}` }));
	expect(await withProvisionLock(base, probe(), async () => "ran")).toBe("ran");
	expect(readdirSync(join(base, "windows"))).toEqual([]);
	writeFileSync(lock, JSON.stringify({ pid: running(), started: Date.now() }));
	let order: string[] = [];
	let waiting = withProvisionLock(base, probe(), async () => order.push("second"));
	await new Promise(resolve => setTimeout(resolve, 300));
	order.push("first released");
	rmSync(lock);
	await waiting;
	expect(order).toEqual(["first released", "second"]);
});

test("a lock left by a chopin that died is taken over, whatever it recorded of when it started", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	let lock = join(base, "windows", "provision.lock");
	let dead = exited();
	writeFileSync(lock, JSON.stringify({ pid: dead }));
	let ran = withProvisionLock(base, probe([dead]), async () => "ran");
	let first = await Promise.race([
		ran,
		new Promise(resolve => setTimeout(resolve, 2_000, "waited")),
	]);
	rmSync(lock, { force: true });
	await ran;
	expect(first).toBe("ran");
});

test("a lock a stopped machine never finished writing is taken over", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	writeFileSync(join(base, "windows", "provision.lock"), Buffer.alloc(64));
	let ran = withProvisionLock(base, probe(), async () => "ran");
	let first = await Promise.race([
		ran,
		new Promise(resolve => setTimeout(resolve, 2_000, "waited")),
	]);
	await ran;
	expect(first).toBe("ran");
}, 15_000);

test("a live chopin's lock is never taken from it, even when its start can't be read", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	let lock = join(base, "windows", "provision.lock");
	let holder = running();
	writeFileSync(lock, JSON.stringify({ pid: holder, start: `s${holder}` }));
	let ran = false;
	let waiting = withProvisionLock(base, probe([holder]), async () => {
		ran = true;
	});
	await new Promise(resolve => setTimeout(resolve, 1_500));
	expect(ran).toBe(false);
	// Once it is gone, its lock is.
	children.splice(0).forEach(child => child.kill());
	await waiting;
	expect(ran).toBe(true);
}, 15_000);

test("waiting on a live chopin's lock asks when it started now and then, not each moment", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	let lock = join(base, "windows", "provision.lock");
	let holder = running();
	writeFileSync(lock, JSON.stringify({ pid: holder, started: Date.now() }));
	let asked = 0;
	let counting = async (pid: number) => {
		asked++;
		return probe()(pid);
	};
	let waiting = withProvisionLock(base, counting, async () => {});
	await new Promise(resolve => setTimeout(resolve, 1_500));
	rmSync(lock);
	await waiting;
	expect(asked).toBeLessThanOrEqual(2);
});

test("chopins taking over a dead chopin's lock at once never both hold it", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	// The same state directory by another name, as another chopin might find it.
	let other = `${base}-link`;
	symlinkSync(base, other);
	folders.push(other);
	let dead = exited();
	writeFileSync(
		join(base, "windows", "provision.lock"),
		JSON.stringify({ pid: dead, processStart: `s${dead}` }),
	);
	let slow = async (pid: number) => {
		await new Promise(resolve => setTimeout(resolve, 50));
		return probe()(pid);
	};
	let holding = 0;
	let most = 0;
	let hold = async () => {
		holding++;
		most = Math.max(most, holding);
		await new Promise(resolve => setTimeout(resolve, 150));
		holding--;
	};
	await Promise.all([
		withProvisionLock(base, slow, hold),
		withProvisionLock(other, slow, hold),
		withProvisionLock(base, slow, hold),
	]);
	expect(most).toBe(1);
	expect(readdirSync(join(base, "windows"))).toEqual([]);
});

test("a lock names when its holder started, so a process given its number soon after is told apart", async () => {
	let base = state();
	let lock = join(base, "windows", "provision.lock");
	let held = "";
	await withProvisionLock(base, probe(), async () => {
		held = readFileSync(lock, "utf8");
	});
	expect(JSON.parse(held)).toMatchObject({ pid: process.pid, processStart: `s${process.pid}` });
	// Its holder died, and half a second after it took the lock, another process got its number.
	let other = running();
	let { started } = JSON.parse(held);
	writeFileSync(lock, JSON.stringify({ ...JSON.parse(held), pid: other }));
	let ran = withProvisionLock(
		base,
		async pid => pid === other ? { id: "another start", at: started + 500 } : probe()(pid),
		async () => "ran",
	);
	let first = await Promise.race([
		ran,
		new Promise(resolve => setTimeout(resolve, 2_000, "waited")),
	]);
	rmSync(lock, { force: true });
	await ran;
	expect(first).toBe("ran");
});

test("a lock Windows won't let go of at once is let go a moment later", async () => {
	if (process.getuid?.() === 0) return;
	let base = state();
	let folder = join(base, "windows");
	await withProvisionLock(base, probe(), async () => {
		// As while another chopin reads it.
		chmodSync(folder, 0o500);
		setTimeout(() => chmodSync(folder, 0o700), 150);
	});
	expect(readdirSync(folder)).toEqual([]);
});

test("a lock whose name Windows refuses for a moment, as one just removed while another read it, is taken once it lets go", async () => {
	if (process.getuid?.() === 0) return;
	let base = state();
	// Another chopin, reaching the state directory by another name.
	let other = `${base}-link`;
	symlinkSync(base, other);
	folders.push(other);
	let letGo = Promise.withResolvers<void>();
	let holding = withProvisionLock(other, probe(), () => letGo.promise);
	await new Promise(resolve => setTimeout(resolve, 50));
	let waiting = withProvisionLock(base, probe(), async () => "ran");
	await new Promise(resolve => setTimeout(resolve, 100));
	letGo.resolve();
	await holding;
	// The holder let it go, and its name is refused to everyone a moment.
	let folder = join(base, "windows");
	chmodSync(folder, 0o500);
	setTimeout(() => chmodSync(folder, 0o700), 600);
	expect(await waiting).toBe("ran");
	expect(readdirSync(folder)).toEqual([]);
});

test("a lock that can't be read as it is taken over keeps the guards of those taking it over", async () => {
	if (process.getuid?.() === 0) return;
	let base = state();
	let folder = join(base, "windows");
	mkdirSync(folder, { recursive: true });
	let lock = join(folder, "provision.lock");
	// A chopin whose number another process has now, and one that died taking its lock over.
	let other = running();
	let left = JSON.stringify({
		pid: other,
		processStart: "a start long gone",
		started: 0,
		nonce: "n",
	});
	writeFileSync(lock, left);
	let guard = join(
		folder,
		`provision.lock.takeover-${createHash("sha256").update(left).digest("hex").slice(0, 16)}-1`,
	);
	writeFileSync(guard, JSON.stringify({ pid: exited(), nonce: "taker" }));
	let asked = 0;
	let ran = withProvisionLock(base, async pid => {
		// Windows won't let the lock be read for a moment.
		if (pid === other && asked++ === 0) chmodSync(lock, 0o000);
		return probe()(pid);
	}, async () => "ran");
	await new Promise(resolve => setTimeout(resolve, 300));
	expect(existsSync(guard)).toBe(true);
	chmodSync(lock, 0o600);
	expect(await ran).toBe("ran");
	expect(readdirSync(folder)).toEqual([]);
});

test("letting the lock go removes only this chopin's own, and never fails what ran under it", async () => {
	let base = state();
	let lock = join(base, "windows", "provision.lock");
	let theirs = JSON.stringify({ pid: running(), started: Date.now() });
	await withProvisionLock(base, probe(), async () => {
		writeFileSync(lock, theirs);
	});
	expect(readFileSync(lock, "utf8")).toBe(theirs);
	rmSync(lock);
	if (process.getuid?.() === 0) return;
	// A lock Windows won't let go of yet, as one being read elsewhere.
	let wxc = fakeWxc();
	let sessions = windowsSessions({
		state: base,
		wxcExec: "w",
		probe: probe(),
		run: async (args, timeout) => {
			let done = await wxc.run(args, timeout);
			if (args.includes("provision")) chmodSync(join(base, "windows"), 0o500);
			return done;
		},
	});
	let session = await sessions.provision();
	chmodSync(join(base, "windows"), 0o700);
	expect(sessionRecords(base).map(record => record.agentUserName)).toEqual([
		session.agentUserName,
	]);
	// It is taken back from this chopin as it provisions again.
	expect((await sessions.provision()).agentUserName).toBe("A2-B2");
});
