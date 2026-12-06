import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { GuestLauncher } from "./guest-channel";
import { serveLauncher } from "./guest-launcher";
import type { Spawned } from "./sandbox";
import { spawnInGuest } from "./vm-launch";

const TMPFS_MAGIC = 0x01021994;
const linux = process.platform === "linux" && existsSync("/dev/shm")
	&& statfsSync("/dev/shm").type === TMPFS_MAGIC;

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/**
 * A real launcher on a unix socket, and a session that opens a new connection to it each time, as a
 * guest machine's does through the pool image helper; `sockets` are the connections it opened.
 */
function guest() {
	let root = mkdtempSync("/dev/shm/chopin-guest-launch-");
	let path = join(root, "launcher.sock");
	let served = serveLauncher({ socket: path, root });
	let sockets: Socket[] = [];
	let launchers: GuestLauncher[] = [];
	// Undone last first: the connections, then the launcher, then its folder.
	cleanups.push(
		() => rmSync(root, { recursive: true, force: true }),
		() => served.close(),
		() => launchers.forEach(launcher => launcher.close()),
	);
	return {
		root,
		sockets,
		session: {
			async connectLauncher() {
				let socket = connect(path);
				await new Promise<void>((resolve, reject) =>
					socket.once("connect", resolve).once("error", reject)
				);
				sockets.push(socket);
				let launcher = new GuestLauncher(socket);
				launchers.push(launcher);
				await launcher.hello();
				return launcher;
			},
		},
		/** The launcher restarted: a new one on the same socket, which holds no launches. */
		async restart() {
			for (let socket of sockets) socket.destroy();
			await served.close();
			rmSync(path, { force: true });
			served = serveLauncher({ socket: path, root });
		},
	};
}

const sh = (script: string) => ({
	argv: ["/bin/sh", "-c", script],
	env: { PATH: "/usr/bin:/bin" },
	cwd: "/",
	stdin: "ignore" as const,
});

/** Everything a launch printed, its events in order, and how it ended. */
function watch(child: Spawned) {
	let out: Buffer[] = [];
	let err: Buffer[] = [];
	let events: string[] = [];
	child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
	child.on("workload", () => events.push("workload"));
	child.on("error", (error: Error) => events.push(`error ${error.message}`));
	child.on("exit", (code, signal) => events.push(`exit ${code} ${signal}`));
	let closed = new Promise<{ code: number | null; signal: string | null }>(resolve =>
		child.on("close", (code, signal) => {
			events.push(`close ${code} ${signal}`);
			resolve({ code, signal });
		})
	);
	return {
		closed,
		events,
		stdout: () => Buffer.concat(out),
		stderr: () => Buffer.concat(err).toString(),
	};
}

describe.skipIf(!linux)("a launch in a guest", () => {
	test("its output arrives whole and in order when the host's connection breaks mid-way, and workload comes once", async () => {
		let { session, sockets } = guest();
		let child = spawnInGuest(
			session,
			"steady",
			sh("for i in $(seq 1 60); do echo line$i; sleep 0.01; done"),
		);
		let seen = watch(child);
		await new Promise(resolve => setTimeout(resolve, 250));
		// The relay drops: the launch attaches again from the offsets it reached.
		sockets.at(-1)!.destroy();
		expect(await seen.closed).toEqual({ code: 0, signal: null });
		expect(seen.stdout().toString()).toBe(
			Array.from({ length: 60 }, (_, i) => `line${i + 1}\n`).join(""),
		);
		expect(seen.events).toEqual(["workload", "exit 0 null", "close 0 null"]);
		expect(sockets.length).toBeGreaterThan(1);
	});

	test("a launch the guest can't start ends with exit code 125 and why on its stderr, without workload", async () => {
		let { session } = guest();
		let child = spawnInGuest(session, "missing", { ...sh(""), argv: ["/no/such/program"] });
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: 125, signal: null });
		expect(seen.events).toEqual(["exit 125 null", "close 125 null"]);
		expect(seen.stderr()).toContain("The guest couldn't start the launch");
		expect(seen.stderr()).toContain("ENOENT");
	});

	test("kill sends SIGTERM, or SIGKILL when that is what it names", async () => {
		let { session } = guest();
		let terminated = spawnInGuest(session, "term", sh("sleep 30 & wait"));
		let killed = spawnInGuest(session, "kill", sh("trap '' TERM; sleep 30 & wait"));
		let first = watch(terminated);
		let second = watch(killed);
		await new Promise(resolve => terminated.once("workload", resolve));
		await new Promise(resolve => killed.once("workload", resolve));
		terminated.kill();
		killed.kill("SIGKILL");
		expect(await first.closed).toEqual({ code: null, signal: "SIGTERM" });
		expect(await second.closed).toEqual({ code: null, signal: "SIGKILL" });
	});

	test("a launch is forgotten once it ended, with its credential files, whether or not its output was read", async () => {
		let { session, root } = guest();
		let child = spawnInGuest(session, "brief", {
			...sh(`cat ${root}/launches/brief/token; head -c 100000 /dev/zero`),
			files: { token: new TextEncoder().encode("from-the-file") },
		});
		// Nothing of its output is read.
		await new Promise(resolve => child.once("exit", resolve));
		let check = await session.connectLauncher();
		for (let i = 0; i < 50 && (await check.list()).length; i++) {
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		expect(await check.list()).toEqual([]);
		expect(existsSync(join(root, "launches", "brief"))).toBe(false);
	});

	test("its credential files are in place before it starts, and nowhere in its argv or env", async () => {
		let { session, root } = guest();
		let child = spawnInGuest(session, "reads", {
			...sh(
				`cat ${root}/launches/reads/token; echo; cat /proc/self/cmdline /proc/self/environ | grep -c from-the-file`,
			),
			files: { token: new TextEncoder().encode("from-the-file") },
		});
		let seen = watch(child);
		await seen.closed;
		expect(seen.stdout().toString()).toBe("from-the-file\n0\n");
	});

	test("its stdin reaches the process byte for byte across a broken connection, and closes", async () => {
		let { session, sockets } = guest();
		let child = spawnInGuest(session, "cat", { ...sh("cat"), stdin: "pipe" });
		let seen = watch(child);
		let sent = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7 + 3) % 251));
		await new Promise(resolve => child.once("workload", resolve));
		child.stdin!.write(sent.subarray(0, 100_000));
		await new Promise(resolve => child.stdin!.write(sent.subarray(100_000, 200_000), resolve));
		sockets.at(-1)!.destroy();
		child.stdin!.end(sent.subarray(200_000));
		expect(await seen.closed).toEqual({ code: 0, signal: null });
		expect(seen.stdout().equals(sent)).toBe(true);
	});

	test("steps that reconnect at once share one new connection, and a launch's ends close it", async () => {
		let { session, sockets } = guest();
		let child = spawnInGuest(session, "shared", sh("sleep 30 & wait"));
		let seen = watch(child);
		await new Promise(resolve => child.once("workload", resolve));
		// The attach and the kill both find the connection broken and open the next one together.
		sockets[0]!.destroy();
		child.kill();
		expect(await seen.closed).toEqual({ code: null, signal: "SIGTERM" });
		expect(sockets.length).toBe(2);
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(sockets.every(socket => socket.destroyed)).toBe(true);
	});

	test("a launch whose files were put but that couldn't start is forgotten, its files with it", async () => {
		let { session, root } = guest();
		let child = spawnInGuest(session, "unstarted", {
			...sh(""),
			argv: ["/no/such/program"],
			files: { token: new TextEncoder().encode("never-used") },
		});
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: 125, signal: null });
		for (let i = 0; i < 50 && existsSync(join(root, "launches", "unstarted")); i++) {
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		expect(existsSync(join(root, "launches", "unstarted"))).toBe(false);
	});

	test("a launch ends even when nobody listens for its error", async () => {
		let launcherGuest = guest();
		let child = spawnInGuest(launcherGuest.session, "unheard", sh("sleep 30"));
		await new Promise(resolve => child.once("workload", resolve));
		let exited = new Promise(resolve =>
			child.once("exit", (code, signal) => resolve([code, signal]))
		);
		await launcherGuest.restart();
		expect(await exited).toEqual([null, null]);
	});

	test("a launch whose launcher forgot it ends with one error, then exit and close with no code", async () => {
		let launcherGuest = guest();
		let child = spawnInGuest(launcherGuest.session, "lost", sh("sleep 30"));
		let seen = watch(child);
		await new Promise(resolve => child.once("workload", resolve));
		await launcherGuest.restart();
		expect(await seen.closed).toEqual({ code: null, signal: null });
		expect(seen.events.filter(event => event.startsWith("error")).length).toBe(1);
		expect(seen.events.slice(-2)).toEqual(["exit null null", "close null null"]);
	});
});
