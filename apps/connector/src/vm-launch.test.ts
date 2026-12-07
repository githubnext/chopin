import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { PassThrough } from "node:stream";
import { GuestLauncher } from "./guest-channel";
import { serveLauncher } from "./guest-launcher";
import type { Spawned } from "./sandbox";
import { spawnInGuest } from "./vm-launch";

type Message = Record<string, any>;
/** What the guest answers `request` with in place of `reply`, on its `connection`th connection. */
type Answer = (request: Message, reply: Message, connection: number) => Message;

const TMPFS_MAGIC = 0x01021994;
const linux = process.platform === "linux" && existsSync("/dev/shm")
	&& statfsSync("/dev/shm").type === TMPFS_MAGIC;

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/**
 * Passes each connection to `path` on to the launcher at `to`, answering each request as `answer`
 * says the guest does.
 */
function relay(path: string, to: string, answer: Answer) {
	let connections = 0;
	let lines = (each: (message: Message) => void) => {
		let rest = "";
		return (chunk: Buffer) => {
			let parts = (rest + chunk.toString()).split("\n");
			rest = parts.pop()!;
			for (let part of parts) each(JSON.parse(part));
		};
	};
	let server = createServer(host => {
		let connection = connections++;
		let launcher = connect(to);
		let asked = new Map<number, Message>();
		let close = () => (host.destroy(), launcher.destroy());
		host.on("close", close).on("error", close);
		launcher.on("close", close).on("error", close);
		host.on(
			"data",
			lines(request => {
				asked.set(request.id, request);
				launcher.write(`${JSON.stringify(request)}\n`);
			}),
		);
		launcher.on(
			"data",
			lines(message => {
				let request = asked.get(message.id);
				let sent = request ? answer(request, message, connection) : message;
				host.write(`${JSON.stringify(sent)}\n`);
			}),
		);
	});
	server.listen(path);
	return server;
}

/**
 * A real launcher on a unix socket, and a session that opens a new connection to it each time, as a
 * guest machine's does through the pool image helper; `sockets` are the connections it opened. With
 * `answer`, each connection passes through a relay that answers as it says; with `holdFirst`, the
 * first connection takes that many milliseconds to open.
 */
function guest(options: { answer?: Answer; holdFirst?: number } = {}) {
	let root = mkdtempSync("/dev/shm/chopin-guest-launch-");
	let path = join(root, "launcher.sock");
	let served = serveLauncher({ socket: path, root, accepted: join(root, "accepted") });
	let relayed = options.answer && relay(join(root, "relay.sock"), path, options.answer);
	let sockets: Socket[] = [];
	let launchers: GuestLauncher[] = [];
	let opened = 0;
	// Undone last first: the connections, then the launcher, then its folder.
	cleanups.push(
		() => rmSync(root, { recursive: true, force: true }),
		() => served.close(),
		() => relayed?.close(),
		() => launchers.forEach(launcher => launcher.close()),
	);
	return {
		root,
		sockets,
		session: {
			async connectLauncher() {
				if (options.holdFirst && opened++ === 0) await Bun.sleep(options.holdFirst);
				let socket = connect(relayed ? join(root, "relay.sock") : path);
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
			served = serveLauncher({ socket: path, root, accepted: join(root, "accepted") });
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

/** What `seq 0 <count - 1>` prints, without the byte ranges in `skipped`. */
function seqWithout(count: number, skipped: Array<[number, number]>) {
	let printed = Buffer.from(Array.from({ length: count }, (_, i) => `${i}\n`).join(""));
	let kept: Buffer[] = [];
	let at = 0;
	for (let [from, to] of skipped) {
		kept.push(printed.subarray(at, from));
		at = to;
	}
	kept.push(printed.subarray(at));
	return Buffer.concat(kept);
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
			...sh(`cat ${root}/launches/brief/token; head -c 10000 /dev/zero`),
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
		// The start's connection, then the output's.
		while (sockets.length < 2) await Bun.sleep(10);
		// Both kills find the start's connection broken and open the next one together.
		sockets[0]!.destroy();
		child.kill();
		child.kill();
		expect(await seen.closed).toEqual({ code: null, signal: "SIGTERM" });
		expect(sockets.length).toBe(3);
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

	test("output nobody reads holds no more than its high-water mark here, and arrives in order once read", async () => {
		let { session, root } = guest();
		let child = spawnInGuest(session, "loud", {
			...sh("seq 0 199999"),
			files: { token: new TextEncoder().encode("loud") },
		});
		let skipped: Array<[number, number]> = [];
		child.on("skipped", (_stream, from: number, to: number) => skipped.push([from, to]));
		await new Promise(resolve => child.once("workload", resolve));
		// Its process ended in the guest, and its credential files went with it, while nothing was read.
		while (existsSync(join(root, "launches", "loud"))) await Bun.sleep(20);
		await Bun.sleep(200);
		let stdout = child.stdout as PassThrough;
		expect(stdout.readableLength + stdout.writableLength).toBeLessThanOrEqual(256 * 1024);
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: 0, signal: null });
		expect(seen.stdout().equals(seqWithout(200_000, skipped))).toBe(true);
	});

	test(
		"output nobody reads holds no more here however often its connection breaks, and arrives in order once read",
		async () => {
			let { session, sockets } = guest();
			let child = spawnInGuest(session, "broken", sh("seq 0 199999"));
			let skipped: Array<[number, number]> = [];
			child.on("skipped", (_stream, from: number, to: number) => skipped.push([from, to]));
			let stdout = child.stdout as PassThrough;
			let held = () => stdout.readableLength + stdout.writableLength;
			await new Promise(resolve => child.once("exit", resolve));
			let before = held();
			for (let i = 0; i < 3; i++) {
				sockets.at(-1)!.destroy();
				await Bun.sleep(1_200);
				expect(held()).toBe(before);
			}
			let seen = watch(child);
			expect(await seen.closed).toEqual({ code: 0, signal: null });
			expect(seen.stdout().equals(seqWithout(200_000, skipped))).toBe(true);
		},
		15_000,
	);

	test("a launch whose output nobody reads still says it exited once its process ended, and closes once its output is read", async () => {
		let { session, root } = guest();
		let child = spawnInGuest(session, "unread", {
			...sh("seq 0 199999"),
			files: { token: new TextEncoder().encode("unread") },
		});
		let closed = false;
		child.on("close", () => (closed = true));
		let exited = new Promise(resolve =>
			child.once("exit", (code, signal) => resolve([code, signal]))
		);
		expect(await exited).toEqual([0, null]);
		expect(child.exitCode).toBe(0);
		expect(existsSync(join(root, "launches", "unread"))).toBe(false);
		expect(closed).toBe(false);
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: 0, signal: null });
		expect(seen.events).toEqual(["close 0 null"]);
		let check = await session.connectLauncher();
		for (let i = 0; i < 50 && (await check.list()).length; i++) {
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		expect(await check.list()).toEqual([]);
	});

	test("a launch whose output nobody reads ends with one error when its launcher no longer knows it", async () => {
		let { session } = guest({
			answer: (request, reply) => request.op === "list" ? { ...reply, launches: [] } : reply,
		});
		let child = spawnInGuest(session, "unknown", sh("seq 0 199999"));
		let errors: string[] = [];
		child.on("error", (error: Error) => errors.push(error.message));
		let exited = new Promise(resolve =>
			child.once("exit", (code, signal) => resolve([code, signal]))
		);
		expect(await exited).toEqual([null, null]);
		expect(errors).toEqual(["The guest's launcher no longer knows launch unknown."]);
		child.stdout.resume();
	});

	test("stdin written before the launch started reaches it once it starts", async () => {
		let { session } = guest({ holdFirst: 300 });
		let child = spawnInGuest(session, "early", { ...sh("cat"), stdin: "pipe" });
		let seen = watch(child);
		child.stdin!.end("written early\n");
		expect(await seen.closed).toEqual({ code: 0, signal: null });
		expect(seen.stdout().toString()).toBe("written early\n");
	});

	let lies: Array<[string, Answer, boolean]> = [
		[
			"doesn't move on",
			(request, reply) =>
				request.op === "input"
					? { ...reply, input: { ...reply.input, written: request.offset } }
					: reply,
			false,
		],
		[
			"goes past the bytes sent",
			(request, reply) =>
				request.op === "input"
					? { ...reply, input: { ...reply.input, written: reply.input.written + 1 } }
					: reply,
			false,
		],
		[
			"closes before the last byte",
			(request, reply) =>
				request.op === "close-input"
					? { ...reply, input: { written: request.at - 1, closed: true } }
					: reply,
			true,
		],
	];
	test.each(lies)(
		"its stdin fails at once when the guest's answer %s",
		async (_name, answer, ends) => {
			let { session } = guest({ answer });
			// It outlives its stdin, which the guest does close where the answer says so, so the kill below always finds it
			// running: `cat` alone ends on that end of input as soon as it reads it, before a kill sent a moment later.
			let child = spawnInGuest(session, "lied-to", { ...sh("cat; exec sleep 30"), stdin: "pipe" });
			let seen = watch(child);
			let failed = new Promise<Error>(resolve => child.stdin!.once("error", resolve));
			child.stdin!.write("hello");
			if (ends) child.stdin!.end();
			expect((await failed).message).toContain("which no launcher keeping the protocol answers");
			child.kill("SIGKILL");
			expect(await seen.closed).toEqual({ code: null, signal: "SIGKILL" });
		},
	);

	test("a launch whose start's answer was lost is stopped and forgotten before it ends with exit code 125", async () => {
		let pid = 0;
		let { session, root } = guest({
			answer(request, reply, connection) {
				if (request.op !== "start" || connection > 0) return reply;
				pid = reply.launch.pid;
				return { id: reply.id, ok: true, changed: true };
			},
		});
		let child = spawnInGuest(session, "unanswered", {
			...sh("exec sleep 30"),
			files: { token: new TextEncoder().encode("unanswered") },
		});
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: 125, signal: null });
		expect(seen.events).toEqual(["exit 125 null", "close 125 null"]);
		expect(seen.stderr()).toContain("It had started after all, its answer lost, and was stopped.");
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).toThrow();
		expect(existsSync(join(root, "launches", "unanswered"))).toBe(false);
		expect(await (await session.connectLauncher()).list()).toEqual([]);
	});

	test("a launch whose start's answer was lost, in a guest that can't confirm it stopped, ends as a lost guest", async () => {
		let pid = 0;
		let { session } = guest({
			answer(request, reply, connection) {
				if (request.op === "hello" && connection > 0) return { ...reply, version: 2 };
				if (request.op !== "start") return reply;
				pid = reply.launch.pid;
				return { id: reply.id, ok: true, changed: true };
			},
		});
		let child = spawnInGuest(session, "unconfirmed", sh("exec sleep 30"));
		let seen = watch(child);
		expect(await seen.closed).toEqual({ code: null, signal: null });
		expect(seen.events.length).toBe(3);
		expect(seen.events[0]).toStartWith(
			"error The guest may still run the launch, or hold its credential files",
		);
		expect(seen.events.slice(1)).toEqual(["exit null null", "close null null"]);
		expect(pid).toBeGreaterThan(1);
		process.kill(pid, "SIGKILL");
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
