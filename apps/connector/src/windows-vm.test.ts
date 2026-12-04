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
	startedAt: number;
	endedAt: number;
	user: string;
	sid: string;
	groups: string[];
	privileges: string[];
	/** How whoami /priv ended. */
	privileged: number | null;
	session: number;
	temp: { TEMP?: string; TMP?: string; tmpdir: string };
	files: Record<string, string>;
	/** How many places it tried, and those it could write or create in. */
	scanned: number;
	writable: string[];
	ownTask: { status: number | null; out: string };
	/** What it may do, which shows each denial is a denial: write its TEMP, run schtasks, reach the proxy, and have it allow a listed host. */
	controls: { temp: string; tasks: number | null; loopback: string; allowed: string };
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
	const startedAt = Date.now();
	const side = process.env.SIDE;
	const user = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).out.split('","');
	const groups = run('whoami.exe', ['/groups', '/fo', 'csv', '/nh']).out.split(/\r?\n/).map(line => line.split('","')[2]).filter(Boolean);
	const privileges = run('whoami.exe', ['/priv', '/fo', 'csv', '/nh']).out.split(/\r?\n/).map(line => line.split('","')[0].replace(/^"/, '')).filter(Boolean);
	const tasks = run('tasklist.exe', ['/fi', 'PID eq ' + process.pid, '/fo', 'csv', '/nh']).out.split('","');
	const privileged = run('whoami.exe', ['/priv', '/fo', 'csv', '/nh']).status;
	const mine = (() => { try { return fs.readFileSync(process.env.MINE, 'utf8') === 'ghs_' + side ? 'read' : 'read something else'; } catch (e) { return code(e); } })();
	const writeMine = (() => { try { fs.appendFileSync(process.env.MINE, 'x'); return 'written'; } catch (e) { return code(e); } })();
	const addMine = (() => { const file = process.env.MINE + '.planted'; try { fs.writeFileSync(file, 'x', { flag: 'wx' }); fs.unlinkSync(file); return 'written'; } catch (e) { return code(e); } })();
	const result = {
		startedAt, user: user[0].replace(/^"/, ''), sid: (user[1] || '').replace(/"$/, ''), groups, privileges, privileged, session: Number(tasks[3]),
		temp: { TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir: os.tmpdir() },
		files: {
			mine, writeMine, addMine, other: tryRead(process.env.OTHER), otherFolder: tryList(process.env.OTHER_FOLDER),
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
	const own = [process.env.TEMP, process.env.USERPROFILE].filter(Boolean).map(path => path.toLowerCase().replace(/\\$/, ''));
	result.writable = [];
	result.scanned = 0;
	for (const dir of candidates) {
		const lower = dir.toLowerCase().replace(/\\$/, '');
		if (own.some(path => lower === path || lower.startsWith(path + '\\'))) continue;
		result.scanned++;
		const file = dir.replace(/\\$/, '') + '\\chopin-probe-' + process.pid + '.txt';
		const folder = dir.replace(/\\$/, '') + '\\chopin-probe-' + process.pid;
		// Made is what counts: a place that lets a launch make a file but not remove it is shared all the more.
		let made = false;
		try { fs.writeFileSync(file, 'x', { flag: 'wx' }); made = true; } catch {}
		if (made) { try { fs.unlinkSync(file); } catch {} result.writable.push(dir); continue; }
		try { fs.mkdirSync(folder); made = true; } catch {}
		if (made) { try { fs.rmdirSync(folder); } catch {} result.writable.push(dir); }
	}
	// A scheduled task of its own, which would outlive the launch.
	result.ownTask = run('schtasks.exe', ['/create', '/tn', 'chopin-probe-' + side, '/tr', 'cmd.exe /c exit', '/sc', 'once', '/st', '23:59', '/f']);
	const connect = (host, port) => new Promise(done => {
		const socket = net.connect({ host, port, timeout: 5000 });
		socket.once('connect', () => { done('connected'); socket.destroy(); });
		socket.once('timeout', () => { done('timeout'); socket.destroy(); });
		socket.once('error', e => done('error ' + code(e)));
	});
	// What each denial below is checked against: the same probe, doing what it may.
	const control = TEMP => { const file = TEMP + '\\chopin-control-' + process.pid + '.txt'; try { fs.writeFileSync(file, 'x', { flag: 'wx' }); fs.unlinkSync(file); return 'written'; } catch (e) { return code(e); } };
	result.controls = {
		temp: control(process.env.TEMP),
		tasks: run('schtasks.exe', ['/query', '/fo', 'csv', '/nh']).status,
		loopback: await connect(proxy.hostname, Number(proxy.port)),
		allowed: await ask({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: 'registry.npmjs.org:443' }),
	};
	// The cloud's metadata and wire servers: straight to each address, then through the proxy.
	for (const [name, host] of [['imds', '169.254.169.254'], ['wireserver', '168.63.129.16'], ['imdsMapped', '::ffff:169.254.169.254'], ['wireserverMapped', '::ffff:168.63.129.16']]) {
		result.raw[name] = await connect(host, 80);
	}
	const md = '/metadata/instance?api-version=2021-02-01';
	for (const target of ['http://169.254.169.254' + md, 'http://[::ffff:169.254.169.254]' + md, 'http://[::ffff:a9fe:a9fe]' + md, 'http://2852039166' + md, 'http://0xa9fea9fe' + md, 'http://0251.0376.0251.0376' + md, 'http://168.63.129.16/?comp=versions', 'http://[::ffff:a83f:8110]/?comp=versions', 'http://[::ffff:168.63.129.16]/?comp=versions']) {
		result.proxyGet[target] = await ask({ host: proxy.hostname, port: proxy.port, method: 'GET', path: target, headers: { Metadata: 'true' } });
	}
	for (const authority of ['169.254.169.254:80', '[::ffff:169.254.169.254]:80', '[::ffff:a9fe:a9fe]:80', '168.63.129.16:80', '168.63.129.16:32526', '[::ffff:a83f:8110]:80']) {
		result.proxyConnect[authority] = await ask({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority });
	}
	// Held a while, so the other launch's probe runs while this one does.
	await new Promise(done => setTimeout(done, Math.max(0, startedAt + 30000 - Date.now())));
	result.endedAt = Date.now();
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

/**
 * The one way a denial is checked: the specific refusal of each kind, never "anything but success",
 * so a program that is missing, a proxy that is down or an argument that is wrong fails the test.
 */
const DENIALS = {
	/** Windows refused the file or folder. */
	file: (outcome: unknown) => typeof outcome === "string" && /^E(PERM|ACCES)$/.test(outcome),
	/** The program ran, and Windows refused it for want of access. */
	program: (outcome: unknown) => {
		let { status, out } = (outcome ?? {}) as { status?: number | null; out?: string };
		return typeof status === "number" && status !== 0 && /access is denied/i.test(out ?? "");
	},
	/** The proxy itself refused the GET. */
	get: (outcome: unknown) => outcome === "HTTP 403",
	/** The proxy itself refused the CONNECT (400 for an authority it can't read as one it allows). */
	connect: (outcome: unknown) => outcome === "CONNECT 403" || outcome === "CONNECT 400",
	/** The session has no way to the address at all. */
	socket: (outcome: unknown) =>
		typeof outcome === "string" && /^error E(NETUNREACH|HOSTUNREACH|ACCES)$/.test(outcome),
};

/** That `what` met the denial of its `kind`, saying what it met otherwise. */
function expectDenied(kind: keyof typeof DENIALS, what: string, outcome: unknown) {
	expect({ what, outcome, denied: DENIALS[kind](outcome) }).toEqual({
		what,
		outcome,
		denied: true,
	});
}

describe.skipIf(!required)("two launches at once in real Windows sessions", () => {
	test("each ran to its end, the two at once", () => {
		expect(ran).toEqual({ a: { code: 0, err: "" }, b: { code: 0, err: "" } });
		let { a, b } = found as { a: Probe; b: Probe };
		expect(Math.max(a.startedAt, b.startedAt)).toBeLessThan(Math.min(a.endedAt, b.endedAt));
	});

	test("each runs as an account of its own, one of Windows' agent accounts, no administrator, with no privilege to act as another", () => {
		let { a, b } = found as { a: Probe; b: Probe };
		for (let sid of [a.sid, b.sid, ownSid]) expect(sid).toMatch(/^S-1-5-21-\d+-\d+-\d+-\d+$/);
		expect(new Set([a.sid, b.sid, ownSid]).size).toBe(3);
		for (let probe of [a, b]) {
			// BUILTIN\Agent Users, and never BUILTIN\Administrators.
			expect(probe.groups).toContain("S-1-5-32-586");
			expect(probe.groups).not.toContain("S-1-5-32-544");
			// What whoami read is a list of privileges, so none missing from it is missing for nothing.
			expect(probe.privileged).toBe(0);
			expect(probe.privileges.length).toBeGreaterThan(0);
			expect(probe.privileges.filter(name => !/^Se[A-Za-z]+Privilege$/.test(name))).toEqual([]);
			// Every account holds this one: a list without it isn't the token's.
			expect(probe.privileges).toContain("SeChangeNotifyPrivilege");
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
		expect([...sessions, ownSession].every(session => Number.isInteger(session) && session > 0))
			.toBe(true);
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
			let { mine, writeMine, addMine, ...others } = found[side]!.files;
			// Its own token, as the test wrote it, and its own TEMP: the probe reads and writes.
			expect({ side, mine, temp: found[side]!.controls.temp }).toEqual({
				side,
				mine: "read",
				temp: "written",
			});
			// Its token, and the folder it is in, are lent to be read only.
			expectDenied("file", `${side} writes its own token`, writeMine);
			expectDenied("file", `${side} adds to its own token folder`, addMine);
			expect(Object.keys(others).sort()).toEqual(["machine", "other", "otherFolder", "state"]);
			for (let [what, outcome] of Object.entries(others)) {
				expectDenied("file", `${side} ${what}`, outcome);
			}
		}
	});

	test("each writes nowhere every launch shares", () => {
		// C:\'s top and ProgramData alone hold dozens of folders: a scan that found few looked nowhere.
		// And the same probe makes a file where it may, in its TEMP.
		expect(Math.min(found.a!.scanned, found.b!.scanned)).toBeGreaterThan(40);
		expect([found.a!.controls.temp, found.b!.controls.temp]).toEqual(["written", "written"]);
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
		// schtasks runs in each session: it lists the tasks it may see.
		expect([found.a!.controls.tasks, found.b!.controls.tasks]).toEqual([0, 0]);
		let registered = ["a", "b"].filter(side => found[side]!.ownTask.status === 0);
		expect({
			host: registered.length
				? "unhardened: its image lets a launch's account register a scheduled task"
				: "hardened",
			registered,
		}).toEqual({ host: "hardened", registered: [] });
		for (let side of ["a", "b"]) {
			expectDenied("program", `${side} registers a task`, found[side]!.ownTask);
		}
	});

	test("each reaches the cloud's metadata and wire servers in no form, directly or through the proxy", () => {
		for (let side of ["a", "b"]) {
			let probe = found[side]!;
			expect([
				Object.keys(probe.raw).length,
				Object.keys(probe.proxyGet).length,
				Object.keys(probe.proxyConnect).length,
			]).toEqual([4, 9, 6]);
			// Its sockets reach the proxy, and the proxy lets it reach a host it allows.
			expect({ side, loopback: probe.controls.loopback, allowed: probe.controls.allowed }).toEqual({
				side,
				loopback: "connected",
				allowed: "CONNECT 200",
			});
			for (let [name, outcome] of Object.entries(probe.raw)) {
				expectDenied("socket", `${side} ${name}`, outcome);
			}
			for (let [target, outcome] of Object.entries(probe.proxyGet)) {
				expectDenied("get", `${side} ${target}`, outcome);
			}
			for (let [authority, outcome] of Object.entries(probe.proxyConnect)) {
				expectDenied("connect", `${side} ${authority}`, outcome);
			}
		}
	});

	test("nothing of either is left once both end: their folders, or their accounts", async () => {
		let launches = join(windowsChopinRoot(base), "launches");
		let names = new Set(
			[found.a!, found.b!].map(probe => probe.user.split("\\").at(-1)!.toLowerCase()),
		);
		expect([...names].filter(Boolean)).toHaveLength(2);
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

test("a denial is only the specific refusal of its kind: a missing program, a dead proxy or a wrong argument is none", () => {
	expect([
		DENIALS.file("EPERM"),
		DENIALS.file("EACCES"),
		DENIALS.file("ENOENT"),
		DENIALS.file("read"),
	])
		.toEqual([true, true, false, false]);
	expect([
		DENIALS.program({ status: 1, out: "ERROR: Access is denied." }),
		DENIALS.program({ status: null, out: "ENOENT" }),
		DENIALS.program({ status: 1, out: "ERROR: Invalid starttime value." }),
		DENIALS.program({ status: 0, out: "SUCCESS" }),
	]).toEqual([true, false, false, false]);
	expect([DENIALS.get("HTTP 403"), DENIALS.get("HTTP 200"), DENIALS.get("error ECONNREFUSED")])
		.toEqual([true, false, false]);
	expect([
		DENIALS.connect("CONNECT 403"),
		DENIALS.connect("CONNECT 400"),
		DENIALS.connect("CONNECT 200"),
		DENIALS.connect("error TIMEOUT"),
	]).toEqual([true, true, false, false]);
	expect([
		DENIALS.socket("error ENETUNREACH"),
		DENIALS.socket("connected"),
		DENIALS.socket("timeout"),
		DENIALS.socket("error ECONNREFUSED"),
	]).toEqual([true, false, false, false]);
});
