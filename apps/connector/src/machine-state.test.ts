import { afterEach, expect, test } from "bun:test";
import { linkSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	machineFile,
	machineTokenToUse,
	pair,
	secureState,
	type StateAccess,
	unpair,
} from "./machine";
import { createOutput } from "./output";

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
 * A Windows-like state folder on this disk: `strangers` are another account's, and the folder was
 * reachable by others until it was first protected when `reached`.
 */
function access(strangers: string[] = [], reached = false): StateAccess {
	return {
		protect() {
			let was = reached;
			reached = false;
			return was;
		},
		entry(path: string) {
			try {
				let found = lstatSync(path);
				return {
					owned: !strangers.includes(path),
					links: found.nlink,
					folder: found.isDirectory(),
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
	expect((error as Error).message).toContain("belonged to another Windows account");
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
	await secureState(home, access([], true));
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
	let linked = join(home, "config.json");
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

test("a token to be replaced is replaced before use, kept beside the new one until Chopin took it", async () => {
	let home = await scratch();
	let server = chopin();
	await keep(home, { [server.url]: { token: OLD, label: "box", rotate: true } });
	let token = await use(server.url, home);
	expect(token).toMatch(/^chopin_m_N+1$/);
	expect(server.token).toBe(token!);
	expect(server.calls).toEqual([
		["/api/connector/machine/token", OLD],
		["/api/connector/machine", token!],
	]);
	expect(await saved(home)).toEqual({ [server.url]: { token, label: "box" } });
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
