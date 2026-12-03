import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentUsersOf,
	appIdFor,
	BUSY,
	sandboxIdOf,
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
} from "./windows-session";

let folders: string[] = [];
afterEach(() => {
	for (let folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function state() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-sessions-"));
	folders.push(folder);
	return folder;
}

/** Every process is alive and started at "s<pid>"; `dead` ones are gone. */
function probe(dead: number[] = []) {
	return async (pid: number) => dead.includes(pid) ? undefined : { id: `s${pid}`, at: 0 };
}

/**
 * A stand-in for `wxc-exec.exe`: provisions agent accounts named A1-B1, A2-B2, … for the app its
 * request names, and says what it was asked, in order.
 */
function fakeWxc(options: { busyFirst?: number; failWith?: string; hang?: boolean } = {}) {
	let calls: string[] = [];
	let accounts = new Set<string>();
	let made = 0;
	let busy = options.busyFirst ?? 0;
	let running = 0;
	let most = 0;
	let run: WxcRun = async args => {
		let operation = args[args.indexOf("--operation") + 1]!;
		let id = args[args.indexOf("--container-id") + 1];
		calls.push(id && args.includes("--container-id") ? `${operation} ${id}` : operation);
		if (operation === "provision") {
			running++;
			most = Math.max(most, running);
			await new Promise(resolve => setTimeout(resolve, 5));
			running--;
			if (options.hang) return { code: null, stdout: "", stderr: "" };
			if (options.failWith) {
				return {
					code: 1,
					stdout: JSON.stringify({ error: { message: options.failWith } }),
					stderr: "",
				};
			}
			if (busy > 0) {
				busy--;
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ error: { message: "AddUserAsync2 failed", nativeCode: BUSY } }),
				};
			}
			let appId = JSON.parse(readFileSync(args[0]!, "utf8")).isolationSession.provision.appId;
			made++;
			let name = `A${made}-B${made}`;
			accounts.add(name);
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
	return { run, calls, accounts, most: () => most };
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

test("a provision Windows refuses, or never answers, fails with why, and leaves no record", async () => {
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
	expect(sessionRecords(base)).toEqual([]);
	let hung = windowsSessions({
		state: base,
		wxcExec: "wxc-exec.exe",
		probe: probe(),
		run: fakeWxc({ hang: true }).run,
	});
	await expect(hung.provision()).rejects.toThrow(
		`Windows didn't create the agent's session within ${SESSION_STEP_MS / 1000} s.`,
	);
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
	).toBe("No active session exists. Start a session first. 0x80070520");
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
	].join("\r\n");
	expect(agentUsersOf(shown)).toEqual([
		{ name: "Z9-T5", sid: "S-1-5-21-9-1033", registrationId: "chopin-0a1b2c3d" },
		{ name: "A5-X7", registrationId: "other-app" },
	]);
	expect(sidOf('"win-vmm\\chopinuser","S-1-5-21-2759721941-2096544666-1513421812-1001"\r\n')).toBe(
		"S-1-5-21-2759721941-2096544666-1513421812-1001",
	);
	expect(sidOf("")).toBeUndefined();
});

test("the sweep ends what a dead chopin left, and nothing of a live one's or another app's", async () => {
	let base = state();
	let wxc = fakeWxc();
	let appId = appIdFor(base);
	// A dead chopin (pid 7) made two sessions, the second still unnamed (it died inside provision,
	// after Windows made the account); a live one (pid 8) runs one.
	let dead = windowsSessions({ state: base, wxcExec: "w", probe: probe(), run: wxc.run });
	let one = await dead.provision();
	let two = await dead.provision();
	let three = await dead.provision();
	let records = sessionRecords(base);
	let folder = join(base, "windows", "sessions");
	let rewrite = (record: SessionRecord) =>
		writeFileSync(join(folder, `${record.id}.json`), JSON.stringify(record));
	for (let record of records) {
		let { sandboxId: _s, agentUserName: _n, agentUserSid: _i, ...unnamed } = record;
		if (record.id === one.id) rewrite({ ...record, owner: 7, ownerStart: "s7" });
		if (record.id === two.id) rewrite({ ...unnamed, owner: 7, ownerStart: "s7" });
		if (record.id === three.id) rewrite({ ...record, owner: 8, ownerStart: "s8" });
	}
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe([7]),
		agentUsers: async () => [
			{ name: one.agentUserName, registrationId: appId },
			{ name: two.agentUserName, registrationId: appId },
			{ name: three.agentUserName, registrationId: appId },
			{ name: "Q1-Q1", registrationId: "another-app" },
		],
	});
	expect(ended.sort()).toEqual([one.agentUserName, two.agentUserName].sort());
	expect([...wxc.accounts]).toEqual([three.agentUserName]);
	expect(sessionRecords(base).map(record => record.id)).toEqual([three.id]);
	expect(wxc.calls).not.toContain(`stop ${sandboxIdOf("Q1-Q1", "another-app")}`);
});

test("while a live chopin is mid-provision, an account no record names is left for the next sweep", async () => {
	let base = state();
	let wxc = fakeWxc();
	mkdirSync(join(base, "windows", "sessions"), { recursive: true });
	writeFileSync(
		join(base, "windows", "sessions", "aaaa.json"),
		JSON.stringify({ id: "aaaa", owner: 8, ownerStart: "s8", appId: appIdFor(base), at: 0 }),
	);
	let ended = await sweepSessions({
		state: base,
		run: wxc.run,
		probe: probe(),
		agentUsers: async () => [{ name: "M1-M1", registrationId: appIdFor(base) }],
	});
	expect(ended).toEqual([]);
	expect(wxc.calls).toEqual([]);
});

test("the provision lock is taken over from a chopin that died holding it, and waited for from a live one", async () => {
	let base = state();
	mkdirSync(join(base, "windows"), { recursive: true });
	let lock = join(base, "windows", "provision.lock");
	writeFileSync(lock, JSON.stringify({ pid: 7, start: "s7" }));
	expect(await withProvisionLock(base, probe([7]), async () => "ran")).toBe("ran");
	expect(existsSync(lock)).toBe(false);
	writeFileSync(lock, JSON.stringify({ pid: 8, start: "s8" }));
	let order: string[] = [];
	let waiting = withProvisionLock(base, probe(), async () => order.push("second"));
	await new Promise(resolve => setTimeout(resolve, 300));
	order.push("first released");
	rmSync(lock);
	await waiting;
	expect(order).toEqual(["first released", "second"]);
});
