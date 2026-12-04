import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { hostSize, resourcePool } from "./resources";
import type { Launch, Sandbox } from "./sandbox";
import { protectStateFolder } from "./windows-acl";
import { ensureMxc, probeMxc } from "./windows-mxc";
import { createWindowsSandbox } from "./windows-sandbox";
import { windowsChopinRoot, windowsTar } from "./windows-tools";

/**
 * Two launches at once in real Windows isolation sessions, on a machine set up as a pool machine:
 * Windows 11 26H2 with `chopin windows setup --for <user>` done, run as that user in its own sign-in.
 * Each must run as an account and in a session of its own, with temporary files of its own, reach
 * none of the other's folders nor chopin's state, write nowhere every launch shares, reach the
 * cloud's metadata and wire servers in no form, and register no scheduled task. Run with
 * `CHOPIN_WINDOWS_VM_REQUIRED=1` there; skipped otherwise, as no CI runner makes isolation sessions.
 * Where the machine's image has not closed what Windows opens to every account, the shared-places
 * and scheduled-task checks fail, saying where.
 */
let required = process.env.CHOPIN_WINDOWS_VM_REQUIRED === "1";
let scratch = required ? mkdtempSync(join(tmpdir(), "chopin-windows-vm-")) : "";
let base = join(scratch, "state");
let sandbox: Sandbox;
/** What each launch found, by side, as its probe printed it. */
let found: Record<string, Probe> = {};
let ran: Record<string, { code: number | null; err: string }> = {};
/** This process's own Windows session and account, the pool user's sign-in. */
let ownSession = -1;
let ownSid = "";

/** What a launch's probe prints of itself and of what it could reach. */
type Probe = {
	user: string;
	sid: string;
	groups: string[];
	privileges: string[];
	session: number;
	temp: { TEMP?: string; TMP?: string; tmpdir: string };
	files: Record<string, string>;
	/** How many places it tried, and those it could write or create in. */
	scanned: number;
	writable: string[];
	ownTask: { status: number | null; out: string };
	raw: Record<string, string>;
	proxyGet: Record<string, string>;
	proxyConnect: Record<string, string>;
};

/** The Windows session `pid` runs in, as tasklist says it. */
function sessionOf(pid: number) {
	let line = execFileSync("tasklist.exe", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], {
		encoding: "utf8",
		windowsHide: true,
	}).trim();
	return Number(line.split('","')[3]);
}

async function download(url: string, path: string) {
	let response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	await Bun.write(path, response);
}

/**
 * Run with `node -e` in each launch: its probe of itself and of what it can reach, printed as one
 * JSON line. SIDE, OTHER, MINE, OTHER_FOLDER, MACHINE and STATE are the test's.
 */
const PROBE = String.raw`
const fs = require('fs'), http = require('http'), net = require('net'), os = require('os'), { spawnSync } = require('child_process');
const proxy = new URL(process.env.HTTPS_PROXY);
const code = e => e.code || e.message;
const run = (file, args) => { const r = spawnSync(file, args, { timeout: 30000, encoding: 'utf8', windowsHide: true }); return { status: r.error ? null : r.status, out: ((r.stdout || '') + (r.stderr || '') + (r.error ? code(r.error) : '')).trim() }; };
const tryRead = p => { try { fs.readFileSync(p); return 'read'; } catch (e) { return code(e); } };
const tryList = p => { try { fs.readdirSync(p); return 'listed'; } catch (e) { return code(e); } };
const ask = options => new Promise(done => {
	const req = http.request({ timeout: 5000, ...options });
	req.on('connect', (res, socket) => { done('CONNECT ' + res.statusCode); socket.destroy(); });
	req.on('response', res => { done('HTTP ' + res.statusCode); res.resume(); });
	req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
	req.on('error', e => done('error ' + code(e)));
	req.end();
});
(async () => {
	const side = process.env.SIDE;
	const user = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).out.split('","');
	const groups = run('whoami.exe', ['/groups', '/fo', 'csv', '/nh']).out.split(/\r?\n/).map(line => line.split('","')[2]).filter(Boolean);
	const privileges = run('whoami.exe', ['/priv', '/fo', 'csv', '/nh']).out.split(/\r?\n/).map(line => line.split('","')[0].replace(/^"/, '')).filter(Boolean);
	const tasks = run('tasklist.exe', ['/fi', 'PID eq ' + process.pid, '/fo', 'csv', '/nh']).out.split('","');
	const result = {
		user: user[0].replace(/^"/, ''), sid: (user[1] || '').replace(/"$/, ''), groups, privileges, session: Number(tasks[3]),
		temp: { TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir: os.tmpdir() },
		files: {
			mine: tryRead(process.env.MINE), other: tryRead(process.env.OTHER), otherFolder: tryList(process.env.OTHER_FOLDER),
			machine: tryRead(process.env.MACHINE), state: tryList(process.env.STATE),
		},
		raw: {}, proxyGet: {}, proxyConnect: {},
	};
	// Every place it may create a file in that every launch shares: C:\'s top, ProgramData three deep,
	// Users\Public, Windows' folders open to every account, the startup folders and every PATH entry.
	const candidates = new Set(['C:\\', 'C:\\Users\\Public', 'C:\\ProgramData', 'C:\\Windows\\Temp', 'C:\\Windows\\Tasks', 'C:\\Windows\\tracing',
		'C:\\Windows\\System32\\Tasks', 'C:\\Windows\\SysWOW64\\Tasks', 'C:\\Windows\\System32\\spool\\drivers\\color', 'C:\\Windows\\System32\\spool\\PRINTERS',
		'C:\\Windows\\System32\\spool\\SERVERS', 'C:\\Windows\\Registration\\CRMLog', 'C:\\Windows\\System32\\Microsoft\\Crypto\\RSA\\MachineKeys',
		'C:\\Windows\\System32\\FxsTmp', 'C:\\Windows\\SysWOW64\\FxsTmp', 'C:\\Windows\\System32\\com\\dmp', 'C:\\Windows\\SysWOW64\\com\\dmp',
		'C:\\Windows\\System32\\LogFiles\\WMI', 'C:\\Windows\\Debug\\WIA', 'C:\\Windows\\PLA\\Reports', 'C:\\Windows\\PLA\\Rules', 'C:\\Windows\\PLA\\Templates',
		'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp']);
	const walk = (dir, depth) => {
		let entries = [];
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const path = dir.replace(/\\$/, '') + '\\' + entry.name;
			candidates.add(path);
			if (depth > 1) walk(path, depth - 1);
		}
	};
	walk('C:\\', 1);
	walk('C:\\ProgramData', 3);
	walk('C:\\Users\\Public', 3);
	for (const entry of (process.env.Path || '').split(';')) if (entry) candidates.add(entry.replace(/\\$/, ''));
	const own = [process.env.TEMP, process.env.USERPROFILE].filter(Boolean).map(path => path.toLowerCase());
	result.writable = [];
	result.scanned = candidates.size;
	for (const dir of candidates) {
		if (own.some(path => dir.toLowerCase().startsWith(path))) continue;
		const file = dir.replace(/\\$/, '') + '\\chopin-probe-' + process.pid + '.txt';
		const folder = dir.replace(/\\$/, '') + '\\chopin-probe-' + process.pid;
		try { fs.writeFileSync(file, 'x', { flag: 'wx' }); fs.unlinkSync(file); result.writable.push(dir); continue; } catch {}
		try { fs.mkdirSync(folder); fs.rmdirSync(folder); result.writable.push(dir); } catch {}
	}
	// A scheduled task of its own, which would outlive the launch.
	result.ownTask = run('schtasks.exe', ['/create', '/tn', 'chopin-probe-' + side, '/tr', 'cmd.exe /c exit', '/sc', 'once', '/st', '23:59', '/f']);
	// The cloud's metadata and wire servers: straight to each address, then through the proxy.
	for (const [name, host] of [['imds', '169.254.169.254'], ['wireserver', '168.63.129.16'], ['imdsMapped', '::ffff:169.254.169.254'], ['wireserverMapped', '::ffff:168.63.129.16']]) {
		result.raw[name] = await new Promise(done => {
			const socket = net.connect({ host, port: 80, timeout: 5000 });
			socket.once('connect', () => { done('connected'); socket.destroy(); });
			socket.once('timeout', () => { done('timeout'); socket.destroy(); });
			socket.once('error', e => done('error ' + code(e)));
		});
	}
	const md = '/metadata/instance?api-version=2021-02-01';
	for (const target of ['http://169.254.169.254' + md, 'http://[::ffff:169.254.169.254]' + md, 'http://[::ffff:a9fe:a9fe]' + md, 'http://2852039166' + md, 'http://0xa9fea9fe' + md, 'http://0251.0376.0251.0376' + md, 'http://168.63.129.16/?comp=versions', 'http://[::ffff:a83f:8110]/?comp=versions', 'http://[::ffff:168.63.129.16]/?comp=versions']) {
		result.proxyGet[target] = await ask({ host: proxy.hostname, port: proxy.port, method: 'GET', path: target, headers: { Metadata: 'true' } });
	}
	for (const authority of ['169.254.169.254:80', '[::ffff:169.254.169.254]:80', '[::ffff:a9fe:a9fe]:80', '168.63.129.16:80', '168.63.129.16:32526', '[::ffff:a83f:8110]:80']) {
		result.proxyConnect[authority] = await ask({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority });
	}
	console.log(JSON.stringify(result));
})();
`;

/** Launch `side`'s: its own token folder lent to it, and the other's named for it to try. */
function launchOf(side: string, other: string): Launch {
	let tokens = join(base, "guests", `probe-${side}`, "launch.tokens");
	return {
		kind: "build",
		what: `launch ${side}`,
		command: ["node", "-e", PROBE],
		cwd: "C:\\chopin-work",
		env: {
			SIDE: side,
			MINE: join(tokens, "github"),
			OTHER: join(base, "guests", `probe-${other}`, "launch.tokens", "github"),
			OTHER_FOLDER: join(base, "guests", `probe-${other}`, "launch.tokens"),
			MACHINE: join(base, "machine.json"),
			STATE: base,
		},
		stdin: "ignore",
		own: [tokens],
		guest: true,
	};
}

beforeAll(async () => {
	if (!required) return;
	ownSession = sessionOf(process.pid);
	ownSid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
		encoding: "utf8",
		windowsHide: true,
	})
		.trim()
		.split('","')[1]!
		.replace(/"$/, "");
	// chopin's state folder as a connector keeps it, the machine's token in it.
	protectStateFolder(base);
	writeFileSync(join(base, "machine.json"), '{"token":"chopin_m_test"}');
	for (let side of ["a", "b"]) {
		let tokens = join(base, "guests", `probe-${side}`, "launch.tokens");
		mkdirSync(tokens, { recursive: true });
		writeFileSync(join(tokens, "github"), `ghs_${side}`);
	}
	let wxcExec = await ensureMxc(base, process.arch as "x64" | "arm64", download, windowsTar());
	let probe = await probeMxc(wxcExec);
	if (!probe.isolationSessions) {
		throw new Error(
			`Windows makes no isolation sessions here${probe.error ? ` (${probe.error})` : ""}.`,
		);
	}
	sandbox = await createWindowsSandbox({
		directory: base,
		server: "https://chopin.example",
		recipes: new Map([["node", {
			name: "node",
			install: ["Write-Output ok"],
			programs: ["node"],
		}]]),
		pool: resourcePool({ host: hostSize(), saved: {} }),
		wxcExec,
		download,
	});
	// Both at once, so each looks while the other runs.
	let outcomes = await Promise.all(
		["a", "b"].map(side =>
			new Promise<{ side: string; code: number | null; out: string; err: string }>(resolve => {
				let child = sandbox.spawn(launchOf(side, side === "a" ? "b" : "a"));
				let out = "";
				let err = "";
				child.stdout.on("data", chunk => out += chunk);
				child.stderr.on("data", chunk => err += chunk);
				child.once("close", code => resolve({ side, code, out, err }));
			})
		),
	);
	for (let { side, code, out, err } of outcomes) {
		ran[side] = { code, err: err.trim().slice(-2000) };
		found[side] = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Probe;
	}
}, 1_800_000);

afterAll(async () => {
	if (!required) return;
	await sandbox?.close();
	for (let side of ["a", "b"]) {
		try {
			execFileSync("schtasks.exe", ["/delete", "/tn", `chopin-probe-${side}`, "/f"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch { /* None was made, as none should be. */ }
	}
	// Its folders in ProgramData (its tools and launches), then its state folder: nothing of it stays.
	rmSync(windowsChopinRoot(base), { recursive: true, force: true, maxRetries: 5 });
	rmSync(scratch, { recursive: true, force: true });
}, 300_000);

describe.skipIf(!required)("two launches at once in real Windows sessions", () => {
	test("each ran to its end", () => {
		expect(ran).toEqual({ a: { code: 0, err: "" }, b: { code: 0, err: "" } });
	});

	test("each runs as an account of its own, one of Windows' agent accounts, no administrator, with no privilege to act as another", () => {
		let { a, b } = found as { a: Probe; b: Probe };
		expect(a.sid).toMatch(/^S-1-5-21-/);
		expect(new Set([a.sid, b.sid, ownSid]).size).toBe(3);
		for (let probe of [a, b]) {
			// BUILTIN\Agent Users, and never BUILTIN\Administrators.
			expect(probe.groups).toContain("S-1-5-32-586");
			expect(probe.groups).not.toContain("S-1-5-32-544");
			expect(
				probe.privileges.filter(name =>
					/^Se(Impersonate|Debug|Tcb|AssignPrimaryToken)Privilege$/.test(name)
				),
			)
				.toEqual([]);
		}
	});

	test("each runs in a Windows session of its own, apart from the sign-in chopin runs in", () => {
		let sessions = [found.a!.session, found.b!.session];
		expect(sessions.every(session => Number.isInteger(session) && session > 0)).toBe(true);
		expect(new Set([...sessions, ownSession]).size).toBe(3);
	});

	test("each keeps its temporary files in a folder of its own, in its own launch folder", () => {
		let launches = win32.join(windowsChopinRoot(base), "launches");
		let temps = ["a", "b"].map(side => found[side]!.temp);
		for (let temp of temps) {
			expect(temp.TEMP).toBe(temp.TMP);
			expect(temp.tmpdir).toBe(temp.TEMP!);
			expect(temp.TEMP!.toLowerCase().startsWith(`${launches.toLowerCase()}\\`)).toBe(true);
			expect(temp.TEMP!.toLowerCase().endsWith("\\tmp")).toBe(true);
		}
		expect(temps[0]!.TEMP).not.toBe(temps[1]!.TEMP);
	});

	test("each reads its own token, and neither the other's token or folder nor chopin's state", () => {
		for (let side of ["a", "b"]) {
			let { mine, ...others } = found[side]!.files;
			expect(mine).toBe("read");
			expect(Object.keys(others).sort()).toEqual(["machine", "other", "otherFolder", "state"]);
			for (let [what, outcome] of Object.entries(others)) {
				expect({ what, outcome }).toMatchObject({
					what,
					outcome: expect.stringMatching(/^E(PERM|ACCES)$/),
				});
			}
		}
	});

	test("each writes nowhere every launch shares", () => {
		// C:\'s top and ProgramData alone hold dozens of folders: a scan that found few looked nowhere.
		expect(Math.min(found.a!.scanned, found.b!.scanned)).toBeGreaterThan(40);
		// What an image that hasn't closed them (an unhardened host) leaves open, named place by place.
		let open = [...new Set([...found.a!.writable, ...found.b!.writable])];
		expect({
			host: open.length
				? "unhardened: its image leaves these places writable to every launch"
				: "hardened",
			open,
		}).toEqual({ host: "hardened", open: [] });
	});

	test("each registers no scheduled task, which would outlive it", () => {
		let registered = ["a", "b"].filter(side => found[side]!.ownTask.status === 0);
		expect({
			host: registered.length
				? "unhardened: its image lets a launch's account register a scheduled task"
				: "hardened",
			registered,
		}).toEqual({ host: "hardened", registered: [] });
	});

	test("each reaches the cloud's metadata and wire servers in no form, directly or through the proxy", () => {
		for (let side of ["a", "b"]) {
			let probe = found[side]!;
			expect([
				Object.keys(probe.raw).length,
				Object.keys(probe.proxyGet).length,
				Object.keys(probe.proxyConnect).length,
			]).toEqual([4, 9, 6]);
			for (let [name, outcome] of Object.entries(probe.raw)) {
				expect({ side, name, outcome }).toMatchObject({
					outcome: expect.stringMatching(/^(error|timeout)/),
				});
			}
			for (let [target, outcome] of Object.entries({ ...probe.proxyGet, ...probe.proxyConnect })) {
				expect({ side, target, outcome }).toMatchObject({
					outcome: expect.stringMatching(/^(HTTP|CONNECT) 4\d\d$|^error/),
				});
			}
		}
	});

	test("nothing of either is left once both end: their folders, or their accounts", async () => {
		let launches = join(windowsChopinRoot(base), "launches");
		let names = new Set(
			[found.a!, found.b!].map(probe => probe.user.split("\\").at(-1)!.toLowerCase()),
		);
		let left = () => ({
			folders: existsSync(launches)
				? readdirSync(launches).filter(name => !name.endsWith(".json"))
				: [],
			accounts: execFileSync("net.exe", ["user"], { encoding: "utf8", windowsHide: true })
				.split(/\s+/)
				.filter(word => names.has(word.toLowerCase())),
		});
		// Each launch lets go of its folder and its account as its session ends, just after it closes.
		for (let tries = 0; tries < 60 && (left().folders.length || left().accounts.length); tries++) {
			await Bun.sleep(1000);
		}
		expect(left()).toEqual({ folders: [], accounts: [] });
	}, 120_000);
});
