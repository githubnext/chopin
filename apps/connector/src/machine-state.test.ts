import { afterEach, expect, spyOn, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, symlinkSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	machineFile,
	machineTokenToUse,
	pair,
	secureState,
	type StateAccess,
	unpair,
	watchState,
} from "./machine";
import type { Reach, Verdict } from "./windows-acl";
import { createOutput } from "./output";
import { COMMANDS, runCli } from "./main";
import { storeAdapter } from "./machine-store";
import { nvxDirectory } from "./nvx";
import { installedArtifacts } from "./sandbox";
import { SUPPORTED_HOST } from "./testing/host-sandbox";
import { recordingHost } from "./testing/service-host";

const OLD = `chopin_m_${"O".repeat(43)}`;
const LOST = `chopin_m_${"L".repeat(43)}`;

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	for (let step of cleanup.splice(0).toReversed()) await step();
});

async function scratch() {
	let path = await mkdtemp(join(tmpdir(), "chopin-state-"));
	cleanup.push(() => rm(path, { recursive: true, force: true }));
	return path;
}

/**
 * A Windows-like state folder on this disk: `strangers` are another account's, others could reach
 * the folder as far as `reached` until it was first protected, and each of `reaches` as far as it
 * says. A link at the folder's path is refused. What was found of it before it was protected is
 * kept in `verdicts`, which a later chopin shares, and old contents are moved aside into `profile`.
 */
function access(
	strangers: string[] = [],
	reached: Reach = "none",
	reaches: Record<string, Reach> = {},
	verdicts = new Map<string, Verdict>(),
	profile = mkdtempSync(join(tmpdir(), "chopin-profile-")),
): StateAccess {
	cleanup.push(() => rm(profile, { recursive: true, force: true }));
	let moved = 0;
	let id = (path: string) => {
		let found = lstatSync(path, { throwIfNoEntry: false });
		return found && `${found.dev}:${found.ino}`;
	};
	return {
		check(path: string) {
			if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
				throw new Error(`${path} is a link`);
			}
		},
		protect(path, before) {
			let was = reached;
			before(was, id(path)!);
			reached = "none";
			return was;
		},
		make: path => void mkdirSync(path, { recursive: true, mode: 0o700 }),
		recall: path => verdicts.get(path) ?? { reach: "none" },
		remember: (path, verdict) => void verdicts.set(path, verdict),
		forget: path => void verdicts.delete(path),
		aside: () => join(profile, `untrusted-${++moved}`),
		id,
		move(path, to) {
			if (strangers.includes(path)) throw new Error(`${path} belongs to another Windows user`);
			let was = id(path)!;
			renameSync(path, to);
			return was;
		},
		fresh(path) {
			try {
				mkdirSync(path, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
				throw error;
			}
			return id(path);
		},
		entry(path: string) {
			try {
				let found = lstatSync(path);
				return {
					owned: !strangers.includes(path),
					links: found.nlink,
					folder: found.isDirectory(),
					reach: reaches[path] ?? "none",
				};
			} catch {
				return undefined;
			}
		},
	};
}

/**
 * A Chopin that issues new machine tokens as the server does: a new one is pending beside the
 * machine's token until its first use, which makes it the machine's token alone.
 */
function chopin(options: { token?: string; rotates?: boolean; unavailable?: number } = {}) {
	let token = options.token ?? OLD;
	let pending: string | undefined;
	let issued = 0;
	let calls: Array<[string, string]> = [];
	let accepted = (bearer: string) => {
		if (bearer === pending) {
			token = pending;
			pending = undefined;
		}
		return bearer === token;
	};
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			let bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
			calls.push([path, bearer]);
			if (path === "/api/connector/machine/token" && options.rotates !== false) {
				if (!accepted(bearer)) return Response.json({ error: "machine-revoked" }, { status: 401 });
				pending = `chopin_m_${String(++issued).padStart(43, "N")}`;
				return Response.json({ token: pending });
			}
			if (path === "/api/connector/machine") {
				if (!accepted(bearer)) return Response.json({ error: "machine-revoked" }, { status: 401 });
				if (options.unavailable && options.unavailable-- > 0) {
					return Response.json({ error: "unavailable" }, { status: 503 });
				}
				return Response.json({ id: "m1", label: "box", login: "alice" });
			}
			if (path === "/api/connector/machine/revoke") {
				if (!accepted(bearer)) return Response.json({ error: "machine-revoked" }, { status: 401 });
				token = "";
				return Response.json({ revoked: true });
			}
			if (path === "/api/connector/pairings") {
				return Response.json({ token: OLD });
			}
			return Response.json({ error: "not-found" }, { status: 404 });
		},
	});
	cleanup.push(() => server.stop(true));
	return {
		url: server.url.origin,
		calls,
		get token() {
			return token;
		},
	};
}

const quiet = { write: () => true };

/** A chopin stopping at the step this stands in for. */
function stopHere(): never {
	throw new Error("chopin stopped");
}

async function saved(home: string) {
	return JSON.parse(await readFile(machineFile(home), "utf8")).servers;
}

async function keep(home: string, servers: Record<string, unknown>) {
	await writeFile(machineFile(home), JSON.stringify({ servers }), { mode: 0o600 });
}

function use(url: string, home: string) {
	return machineTokenToUse(url, home, createOutput(quiet, quiet, {}), new AbortController().signal);
}

test("a token is written to a file made at a new name, never into one put there before", async () => {
	let home = await scratch();
	let outside = join(await scratch(), "read-later");
	await writeFile(outside, "");
	// What a launch that could write in the folder before could leave at the name chopin once used.
	linkSync(outside, `${machineFile(home)}.${process.pid}.tmp`);
	let server = chopin();
	await pair({
		url: server.url,
		label: "box",
		directory: home,
		output: createOutput(quiet, quiet, {}),
		signal: new AbortController().signal,
		key: `chopin_k_${"K".repeat(43)}`,
	});
	expect(await saved(home)).toEqual({ [server.url]: { token: OLD, label: "box" } });
	expect(await readFile(outside, "utf8")).toBe("");
	expect(lstatSync(machineFile(home)).nlink).toBe(1);
});

test("a machine.json another account owns is removed, and chopin stops saying to revoke and pair again", async () => {
	let home = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	let error = await secureState(home, access([machineFile(home)])).catch(err => err);
	expect(error).toBeInstanceOf(Error);
	expect((error as Error).message).toContain("Revoke this machine on Chopin's Machines page");
	expect(await Bun.file(machineFile(home)).exists()).toBe(false);
});

test("a machine.json with a second name is written anew with one, its tokens to be replaced", async () => {
	let home = await scratch();
	let url = "https://chopin.test";
	await keep(home, { [url]: { token: OLD, label: "box" } });
	let elsewhere = join(await scratch(), "second-name");
	linkSync(machineFile(home), elsewhere);
	await secureState(home, access());
	expect(lstatSync(machineFile(home)).nlink).toBe(1);
	expect(await saved(home)).toEqual({ [url]: { token: OLD, label: "box", rotate: true } });
	expect(JSON.parse(await readFile(elsewhere, "utf8")).servers[url].rotate).toBeUndefined();
});

test("tokens kept while others could reach the state folder are to be replaced", async () => {
	let home = await scratch();
	await keep(home, {
		"https://chopin.test": { token: OLD, label: "box" },
		"https://other.test": { token: LOST, label: "box" },
	});
	await secureState(home, access([], "read"));
	expect(await saved(home)).toEqual({
		"https://chopin.test": { token: OLD, label: "box", rotate: true },
		"https://other.test": { token: LOST, label: "box", rotate: true },
	});
});

test("what another account put in the state folder, or a second name, goes; a folder full of it stops chopin", async () => {
	let home = await scratch();
	let planted = join(home, "machine.json.4242.tmp");
	let lock = join(home, "machine.json.lock");
	let empty = join(home, "runs");
	let linked = join(home, "chopin.log");
	let mine = join(home, "planners");
	await writeFile(planted, "");
	await writeFile(lock, "{}");
	await mkdir(empty);
	await writeFile(linked, "{}");
	linkSync(linked, join(await scratch(), "second-name"));
	await mkdir(mine);
	await secureState(home, access([planted, lock, empty]));
	expect((await readdir(home)).sort()).toEqual(["planners"]);
	let full = join(home, "images");
	await mkdir(full);
	await writeFile(join(full, "kept"), "");
	let error = await secureState(home, access([full])).catch(err => err);
	expect((error as Error).message).toContain(`${full}, in chopin's state folder`);
	expect((error as Error).message).toContain("Remove it as an administrator");
});

test("a state folder others could change is moved aside whole, for its owner to look at, and a new one made", async () => {
	let home = await scratch();
	let profile = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	await writeFile(join(home, "config.json"), "{}");
	await mkdir(join(home, "runs"));
	let error = await secureState(home, access([], "write", {}, new Map(), profile)).catch(err =>
		err
	);
	let aside = join(profile, "untrusted-1");
	expect((error as Error).message).toContain(
		`Other Windows accounts could change ${home}, so chopin trusts nothing in it: it moved it to ${aside}`,
	);
	expect((error as Error).message).toContain("Revoke this machine on Chopin's Machines page");
	expect((error as Error).message).toContain("agent-store");
	expect(await readdir(home)).toEqual([]);
	expect((await readdir(aside)).sort()).toEqual(["config.json", "machine.json", "runs"]);
	await secureState(home, access());
});

test("a state folder others could change is moved aside even when it holds nothing, as another account may hold it open", async () => {
	let home = await scratch();
	let profile = await scratch();
	let error = await secureState(home, access([], "write", {}, new Map(), profile)).catch(err =>
		err
	);
	let aside = join(profile, "untrusted-1");
	expect((error as Error).message).toContain(`it moved it to ${aside}`);
	expect((error as Error).message).toContain("Run this command again.");
	expect(await readdir(aside)).toEqual([]);
	expect(await readdir(home)).toEqual([]);
	await secureState(home, access());
});

test("a machine.json others could read has its tokens replaced; a config.json others could change is not trusted", async () => {
	let home = await scratch();
	let config = join(home, "config.json");
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	await writeFile(config, "{}");
	await secureState(home, access([], "none", { [machineFile(home)]: "read" }));
	expect(await saved(home)).toEqual({
		"https://chopin.test": { token: OLD, label: "box", rotate: true },
	});
	let error = await secureState(home, access([], "none", { [config]: "write" })).catch(err => err);
	expect((error as Error).message).toContain("Other Windows accounts could change");
	expect(await readdir(home)).toEqual([]);
});

test("what a chopin that stopped right after it protected the state folder found is acted on at the next start", async () => {
	for (let found of ["write", "read"] as const) {
		let home = await scratch();
		let config = join(home, "config.json");
		await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
		await writeFile(config, "{}");
		let verdicts = new Map<string, Verdict>();
		let stopping = access([], found, {}, verdicts);
		let stopped = await secureState(home, { ...stopping, entry: stopHere, move: stopHere }).catch(
			err => err,
		);
		expect((stopped as Error).message).toBe("chopin stopped");
		expect(verdicts.get(home)?.reach).toBe(found);
		let next = access([], "none", {}, verdicts);
		if (found === "write") {
			await expect(secureState(home, next)).rejects.toThrow("Other Windows accounts could change");
			expect(await readdir(home)).toEqual([]);
		} else {
			await secureState(home, next);
			expect(await saved(home)).toEqual({
				"https://chopin.test": { token: OLD, label: "box", rotate: true },
			});
		}
		expect(verdicts.size).toBe(0);
	}
});

test("a chopin that stopped after it moved the state folder aside finishes, never moving the new one", async () => {
	let home = await scratch();
	let profile = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	let verdicts = new Map<string, Verdict>();
	let stopping = access([], "write", {}, verdicts, profile);
	let stopped = await secureState(home, {
		...stopping,
		fresh: () => {
			throw new Error("chopin stopped");
		},
	})
		.catch(err => err);
	expect((stopped as Error).message).toBe("chopin stopped");
	let aside = join(profile, "untrusted-1");
	expect(await readdir(aside)).toEqual(["machine.json"]);
	expect(lstatSync(home, { throwIfNoEntry: false })).toBeUndefined();
	for (let again = 0; again < 2; again++) {
		let error = await secureState(home, access([], "none", {}, verdicts, profile)).catch(err =>
			err
		);
		if (again) {
			expect(error).toBeUndefined();
			break;
		}
		expect((error as Error).message).toContain(`it moved it to ${aside}`);
		expect((error as Error).message).toContain("Revoke this machine on Chopin's Machines page");
		expect(await readdir(home)).toEqual([]);
		expect(await readdir(aside)).toEqual(["machine.json"]);
		expect(await readdir(profile)).toEqual(["untrusted-1"]);
	}
	expect(verdicts.size).toBe(0);
});

test("a name another made where the old folder is to go is passed over: the old folder still goes aside, never used", async () => {
	let home = await scratch();
	let profile = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	let planted = join(profile, "untrusted-1");
	await mkdir(planted);
	await writeFile(join(planted, "planted"), "");
	let error = await secureState(home, access([], "write", {}, new Map(), profile)).catch(err =>
		err
	);
	let aside = join(profile, "untrusted-2");
	expect((error as Error).message).toContain(`it moved it to ${aside}`);
	expect(await readdir(aside)).toEqual(["machine.json"]);
	expect(await readdir(planted)).toEqual(["planted"]);
	expect(await readdir(home)).toEqual([]);
});

test("another account's folder at the state folder's path is never moved where chopin keeps its own", async () => {
	let home = await scratch();
	let profile = await scratch();
	await writeFile(join(home, "theirs"), "");
	let verdicts = new Map<string, Verdict>([[home, {
		reach: "write",
		old: "0:0",
		aside: join(profile, "untrusted-0"),
	}]]);
	await expect(secureState(home, access([home], "none", {}, verdicts, profile))).rejects.toThrow(
		"belongs to another Windows user",
	);
	expect(await readdir(home)).toEqual(["theirs"]);
	expect(await readdir(profile)).toEqual([]);
});

test("a folder at the state folder's path that isn't the one made for a finding goes aside too, never taken for it", async () => {
	let home = await scratch();
	let profile = await scratch();
	await mkdir(join(profile, "untrusted-0"));
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({ connect: { server: "https://elsewhere.test" } }),
	);
	let verdicts = new Map<string, Verdict>([[home, {
		reach: "write",
		old: lstatSync(join(profile, "untrusted-0")).dev + ":"
			+ lstatSync(join(profile, "untrusted-0")).ino,
		aside: join(profile, "untrusted-0"),
		fresh: "0:0",
	}]]);
	await expect(secureState(home, access([], "none", {}, verdicts, profile))).rejects.toThrow(
		"trusts nothing in it",
	);
	expect(await readdir(home)).toEqual([]);
	expect(await readdir(join(profile, "untrusted-1"))).toEqual(["config.json"]);
	expect(verdicts.size).toBe(0);
});

test("a running chopin stops once another finds others could change its state folder", async () => {
	let home = await scratch();
	let verdicts = new Map<string, Verdict>();
	let state = access([], "none", {}, verdicts);
	let stopped = Promise.withResolvers<string>();
	let unwatch = watchState(home, why => stopped.resolve(why), state, 5);
	cleanup.push(unwatch);
	verdicts.set(home, { reach: "write" });
	expect(await stopped.promise).toContain(`Other Windows accounts could change ${home}`);
	let moved = Promise.withResolvers<string>();
	let other = await scratch();
	cleanup.push(watchState(other, why => moved.resolve(why), access(), 5));
	await rename(other, `${other}.moved`);
	cleanup.push(() => rm(`${other}.moved`, { recursive: true, force: true }));
	await mkdir(other);
	expect(await moved.promise).toContain("chopin stopped");
});

test("a running chopin whose check of its state folder fails stops, saying why, never as an uncaught exception", async () => {
	let home = await scratch();
	let state = access();
	let stopped = Promise.withResolvers<string>();
	let checks = 0;
	let unwatch = watchState(home, why => stopped.resolve(why), {
		...state,
		id(path) {
			if (++checks > 1) throw new Error("Couldn't open it (Windows error 5).");
			return state.id(path);
		},
	}, 5);
	cleanup.push(unwatch);
	let why = await stopped.promise;
	expect(why).toContain(`chopin couldn't check ${home}`);
	expect(why).toContain("Windows error 5");
});

test("a state folder that is a link is refused before anything is made or read through it", async () => {
	let home = await scratch();
	let elsewhere = await scratch();
	let link = join(home, "state");
	symlinkSync(elsewhere, link);
	await expect(secureState(link, access())).rejects.toThrow("is a link");
	expect(await readdir(elsewhere)).toEqual([]);
});

test("a token to be replaced is replaced before use, kept beside the new one until Chopin took it", async () => {
	let home = await scratch();
	let server = chopin();
	await keep(home, { [server.url]: { token: OLD, label: "box", pool: true, rotate: true } });
	let token = await use(server.url, home);
	expect(token).toMatch(/^chopin_m_N+1$/);
	expect(server.token).toBe(token!);
	expect(server.calls).toEqual([
		["/api/connector/machine/token", OLD],
		["/api/connector/machine", token!],
	]);
	expect(await saved(home)).toEqual({ [server.url]: { token, label: "box", pool: true } });
});

test("a new token Chopin never took gives way to the old one, which is replaced again", async () => {
	let home = await scratch();
	let server = chopin();
	await keep(home, { [server.url]: { token: LOST, label: "box", previous: OLD } });
	let token = await use(server.url, home);
	expect(server.calls).toEqual([
		["/api/connector/machine", LOST],
		["/api/connector/machine/token", OLD],
		["/api/connector/machine", token!],
	]);
	expect(server.token).toBe(token!);
	expect(await saved(home)).toEqual({ [server.url]: { token, label: "box" } });
});

test("a new token whose first use went unanswered is used again, never given up for the old one", async () => {
	let home = await scratch();
	let server = chopin({ unavailable: 1 });
	await keep(home, { [server.url]: { token: OLD, label: "box", rotate: true } });
	let token = await use(server.url, home);
	expect(server.calls).toEqual([
		["/api/connector/machine/token", OLD],
		["/api/connector/machine", token!],
		["/api/connector/machine", token!],
	]);
	expect(server.token).toBe(token!);
	expect(await saved(home)).toEqual({ [server.url]: { token, label: "box" } });
});

test("a new token Chopin took before chopin stopped is kept, and the old one forgotten", async () => {
	let home = await scratch();
	let server = chopin();
	await keep(home, { [server.url]: { token: OLD, label: "box", rotate: true } });
	let issued = await (await fetch(`${server.url}/api/connector/machine/token`, {
		method: "POST",
		headers: { authorization: `Bearer ${OLD}` },
	})).json();
	await keep(home, { [server.url]: { token: issued.token, label: "box", previous: OLD } });
	await fetch(`${server.url}/api/connector/machine`, {
		headers: { authorization: `Bearer ${issued.token}` },
	});
	server.calls.length = 0;
	expect(await use(server.url, home)).toBe(issued.token);
	expect(server.calls).toEqual([["/api/connector/machine", issued.token]]);
	expect(await saved(home)).toEqual({ [server.url]: { token: issued.token, label: "box" } });
});

test("a Chopin that can't replace tokens yet gets the token as it is, replaced at a later start", async () => {
	let home = await scratch();
	let server = chopin({ rotates: false });
	await keep(home, { [server.url]: { token: OLD, label: "box", rotate: true } });
	expect(await use(server.url, home)).toBe(OLD);
	expect(await saved(home)).toEqual({ [server.url]: { token: OLD, label: "box", rotate: true } });
});

test("unpair revokes with the token a new one was to replace, where Chopin never took the new one", async () => {
	let home = await scratch();
	let server = chopin();
	await keep(home, { [server.url]: { token: LOST, label: "box", previous: OLD } });
	expect(await unpair(server.url, home)).toBe("unpaired");
	expect(server.calls).toEqual([
		["/api/connector/machine/revoke", LOST],
		["/api/connector/machine/revoke", OLD],
	]);
	expect(server.token).toBe("");
	expect(await saved(home)).toEqual({});
});

test("every command either keeps nothing in the state folder, saying why, or is checked below", () => {
	for (let [name, command] of Object.entries(COMMANDS)) {
		if (command.state !== true) expect(command.state, name).toBeString();
	}
	expect(Object.keys(COMMANDS).filter(name => COMMANDS[name]!.state === true).sort()).toEqual([
		"connect",
		"pair",
		"service",
		"status",
		"unpair",
		"update",
	]);
});

for (
	let command of Object.entries(COMMANDS)
		.filter(([, command]) => command.state === true)
		.flatMap(([name, command]) =>
			command.subcommands ? command.subcommands.map(sub => [name, sub]) : [[name]]
		)
) {
	test(`${command.join(" ")} makes the state folder private and checks it before it reads or writes anything there`, async () => {
		let home = await scratch();
		let server = chopin();
		let config = join(home, "config.json");
		await keep(home, { [server.url]: { token: OLD, label: "box" } });
		await writeFile(
			config,
			JSON.stringify({
				connect: { server: server.url, checkouts: [], command: ["agent"] },
				service: {
					executable: "/opt/chopin",
					directory: home,
					version: "0.0.1",
					installedAt: 1,
					settings: { server: server.url, checkouts: [], command: ["agent"], planners: [] },
				},
			}),
		);
		let read: string[] = [];
		let readFile = fs.readFile;
		let reads = spyOn(fs, "readFile").mockImplementation(
			(async (...args: Parameters<typeof readFile>) => {
				read.push(String(args[0]));
				return readFile(...args);
			}) as typeof readFile,
		);
		let before = { home: process.env.CHOPIN_HOME, url: process.env.CHOPIN_URL };
		delete process.env.CHOPIN_URL;
		let { host, calls } = recordingHost(await scratch());
		try {
			await runCli([...command, "--base-dir", home], {
				host,
				support: SUPPORTED_HOST,
				state: access([], "write"),
			});
			expect(process.exitCode).toBe(1);
			expect(calls).toEqual([]);
		} finally {
			reads.mockRestore();
			process.exitCode = 0;
			for (let [name, value] of [["CHOPIN_HOME", before.home], ["CHOPIN_URL", before.url]]) {
				if (value === undefined) delete process.env[name!];
				else process.env[name!] = value;
			}
		}
		expect(read.filter(path => path.startsWith(home))).toEqual([]);
		expect(await readdir(home)).toEqual([]);
		expect(server.calls).toEqual([]);
	});
}

test("an adapter left in agent-store/ of a state folder others could change is never loaded, but installed again", async () => {
	let home = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	let adapter = join(
		home,
		"agent-store",
		"npm",
		"node_modules",
		"@bastani",
		"atomic-storage-postgres",
	);
	await mkdir(adapter, { recursive: true });
	await writeFile(join(adapter, "package.json"), JSON.stringify({ version: "0.10.30" }));
	await writeFile(join(adapter, "index.js"), "planted");
	await expect(secureState(home, access([], "write"))).rejects.toThrow("trusts nothing in it");
	let installs: string[] = [];
	let root = await storeAdapter(home, async staging => {
		installs.push(staging);
		let fresh = join(staging, "node_modules", "@bastani", "atomic-storage-postgres");
		await mkdir(fresh, { recursive: true });
		await writeFile(join(fresh, "package.json"), JSON.stringify({ version: "0.10.30" }));
	});
	expect(installs).toHaveLength(1);
	expect(
		await Bun.file(join(root, "node_modules", "@bastani", "atomic-storage-postgres", "index.js"))
			.exists(),
	)
		.toBe(false);
});

test("an NVX left in a state folder others could change is never run, but installed again", async () => {
	let home = await scratch();
	await keep(home, { "https://chopin.test": { token: OLD, label: "box" } });
	let nvx = nvxDirectory(home);
	await mkdir(join(nvx, "bin"), { recursive: true });
	await mkdir(join(nvx, "guest"), { recursive: true });
	await writeFile(join(nvx, "bin", "nvx"), "planted");
	await writeFile(join(nvx, "guest", "ubuntu-distro.erofs"), "planted");
	await writeFile(
		join(nvx, "guest", "ubuntu-distro.erofs.manifest.json"),
		JSON.stringify({ uuid: "01234567-89ab-cdef-0123-456789abcdef" }),
	);
	await writeFile(join(nvx, ".verified"), "planted");
	expect(installedArtifacts(home, {})?.nvx).toBe(join(nvx, "bin", "nvx"));
	await expect(secureState(home, access([], "write"))).rejects.toThrow("trusts nothing in it");
	expect(installedArtifacts(home, {})).toBeUndefined();
});
