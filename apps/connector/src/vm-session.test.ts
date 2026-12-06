import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveLauncher } from "./guest-launcher";
import { helperStream, startVm, VmRefused } from "./vm-session";

const TMPFS_MAGIC = 0x01021994;
const linux = process.platform === "linux" && existsSync("/dev/shm")
	&& statfsSync("/dev/shm").type === TMPFS_MAGIC;

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/** A guest agent that answers the resync and `guest-shutdown`, as the stock agent does. */
function guestAgent(socket: Socket, said: string[]) {
	let held = "";
	socket.on("data", chunk => {
		held += chunk.toString("latin1");
		let lines = held.split("\n");
		held = lines.pop()!;
		for (let line of lines) {
			let command = JSON.parse(line.replace(/^\xff/, ""));
			said.push(command.execute);
			if (command.execute === "guest-sync-delimited") {
				socket.write(
					Buffer.concat([
						Buffer.from([0xff]),
						Buffer.from(`{"return": ${command.arguments.id}}\n`),
					]),
				);
			} else if (command.execute === "guest-shutdown") socket.end();
		}
	});
}

/**
 * A pool image helper on a unix socket: `start-vm` answers as `answers` says, in turn, and `vsock`
 * carries a stream to the guest's launcher (a real one, on its own socket) or its agent.
 */
function helper(
	answers: Array<Record<string, unknown> | "lost">,
	stops: Array<Record<string, unknown>> = [],
) {
	let root = mkdtempSync("/dev/shm/chopin-vm-session-");
	let launcherSocket = join(root, "launcher.sock");
	let served = serveLauncher({ socket: launcherSocket, root });
	let folder = mkdtempSync(join(tmpdir(), "chopin-helper-"));
	let path = join(folder, "helper.sock");
	let asked: Array<Record<string, unknown>> = [];
	let agent: string[] = [];
	let sockets = new Set<Socket>();
	let server: Server = createServer(socket => {
		sockets.add(socket);
		socket.once("data", chunk => {
			let request = JSON.parse(chunk.toString().split("\n")[0]!);
			asked.push(request);
			if (request.op === "start-vm") {
				let answer = answers.shift();
				// The machine started, but its answer never reached the connector.
				if (answer === "lost") socket.end();
				else socket.end(`${JSON.stringify(answer)}\n`);
			} else if (request.op === "stop-vm") {
				socket.end(`${JSON.stringify(stops.shift() ?? { ok: true, op: "stop-vm" })}\n`);
			} else if (request.op === "vsock" && request.port === 1002) {
				let guest = connect(launcherSocket);
				sockets.add(guest);
				guest.once("connect", () => {
					socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
					socket.pipe(guest).pipe(socket);
				});
			} else if (request.op === "vsock" && request.port === 1001) {
				socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
				guestAgent(socket, agent);
			} else socket.end(`${JSON.stringify({ ok: false, op: request.op, code: "bad-request" })}\n`);
		});
	});
	server.listen(path);
	cleanups.push(
		() => {
			for (let socket of sockets) socket.destroy();
			return new Promise<void>(resolve => server.close(() => resolve()));
		},
		() => served.close(),
		() => rmSync(root, { recursive: true, force: true }),
		() => rmSync(folder, { recursive: true, force: true }),
	);
	return { path, asked, agent };
}

const request = { imageId: "planner-1", cpus: 2, memoryMiB: 2048, tap: true, launchId: "launch-1" };
const started = { ok: true, op: "start-vm", slot: 0, proxy: "http://172.29.0.1:3128" };

describe.skipIf(!linux)("a guest machine started through the pool image helper", () => {
	test("is reached only through the helper, its launcher answering, and stops in order", async () => {
		let { path, asked, agent } = helper([{ ...started, restored: true }]);
		let session = await startVm(path, { ...request, fenced: true }, new AbortController().signal);
		expect({ slot: session.slot, proxy: session.proxy, restored: session.restored }).toEqual({
			slot: 0,
			proxy: "http://172.29.0.1:3128",
			restored: true,
		});
		// The helper is asked for the machine and for its two guest ports, nothing else.
		expect(asked).toEqual([
			{ op: "start-vm", ...request, os: "linux", fenced: true },
			{ op: "vsock", imageId: "planner-1", port: 1002 },
			{ op: "vsock", imageId: "planner-1", port: 1001 },
		]);
		expect(session.credentialFile("launch-1", "planner-token")).toBe(
			"/run/chopin/launch-1/planner-token",
		);
		// The launcher behind the relay runs a launch.
		let launched = await session.launcher.start("echo-1", {
			argv: ["/bin/sh", "-c", "echo hi"],
			env: {},
			cwd: "/",
		});
		expect(launched).toMatchObject({ launch: "echo-1" });
		await session.stop(new AbortController().signal);
		await session.stop(new AbortController().signal);
		expect(agent).toEqual(["guest-sync-delimited", "guest-shutdown"]);
		expect(asked.filter(item => item.op === "stop-vm")).toEqual([
			{ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" },
		]);
	});

	test("is down only once the helper says so of this stop, and a stop that failed may be tried again", async () => {
		for (
			let [what, answer] of [
				["a yes to another request", { ok: true, op: "start-vm" }],
				["a refusal of another request", { ok: false, op: "vsock", code: "not-running" }],
				["another launch's machine", { ok: false, op: "stop-vm", code: "other-launch" }],
				["a busy helper", { ok: false, op: "stop-vm", code: "busy" }],
			] as const
		) {
			let { path, asked } = helper([started], [answer]);
			let session = await startVm(path, request, new AbortController().signal);
			let error = await session.stop(new AbortController().signal).catch(e => e);
			expect(error, what).toBeInstanceOf(VmRefused);
			// Tried again, it asks the helper again, and a yes for this stop ends it.
			await session.stop(new AbortController().signal);
			await session.stop(new AbortController().signal);
			expect(asked.filter(item => item.op === "stop-vm"), what).toHaveLength(2);
		}
		// The helper's own word that no such machine runs is down too.
		let { path } = helper([started], [{ ok: false, op: "stop-vm", code: "not-running" }]);
		let session = await startVm(path, request, new AbortController().signal);
		await session.stop(new AbortController().signal);
	});

	test("a stop the caller can't wait for skips the guest's shutdown, never the helper's", async () => {
		let { path, asked, agent } = helper([started]);
		let session = await startVm(path, request, new AbortController().signal);
		await session.stop(AbortSignal.abort());
		expect(agent).toEqual(["guest-sync-delimited"]);
		expect(asked.filter(item => item.op === "stop-vm")).toHaveLength(1);
	});

	test(
		"a start whose cleanup can't be confirmed hands the caller that cleanup, to try again",
		async () => {
			let busy = { ok: false, op: "stop-vm", code: "busy" };
			let { path, asked } = helper(["lost"], [busy, busy, busy]);
			let error = await startVm(path, request, new AbortController().signal).catch(e => e);
			expect(error).toBeInstanceOf(VmRefused);
			expect((error as VmRefused).code).toBe("cleanup-unconfirmed");
			expect(asked.filter(item => item.op === "stop-vm")).toHaveLength(3);
			// The caller tries again, as before giving the machine's disk back; now the helper confirms it.
			await (error as VmRefused).cleanup!(new AbortController().signal);
			expect(asked.filter(item => item.op === "stop-vm")).toEqual(
				Array(4).fill({ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" }),
			);
		},
		15_000,
	);

	test("a start whose answer was lost takes down the machine it may have started, and only it", async () => {
		let { path, asked } = helper(["lost"]);
		let error = await startVm(path, request, new AbortController().signal).catch(e => e);
		expect(error).toBeInstanceOf(Error);
		expect(asked.map(item => item.op)).toEqual(["start-vm", "stop-vm"]);
		expect(asked[1]).toEqual({ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" });
	});

	test("a boot that timed out is tried once more; any other refusal names the helper's code", async () => {
		let retried = helper([{ ok: false, op: "start-vm", code: "boot-timeout" }, started]);
		let session = await startVm(retried.path, request, new AbortController().signal);
		expect(retried.asked.filter(item => item.op === "start-vm")).toHaveLength(2);
		await session.stop(new AbortController().signal);

		for (
			let code of ["boot-timeout", "kvm-unavailable", "disk-unverified", "busy", "not-configured"]
		) {
			let refused = helper([
				{ ok: false, op: "start-vm", code },
				{ ok: false, op: "start-vm", code },
			]);
			let error = await startVm(refused.path, request, new AbortController().signal).catch(e => e);
			expect(error, code).toBeInstanceOf(VmRefused);
			expect((error as VmRefused).code, code).toBe(code);
			// Nothing was started, so nothing is reached or taken down.
			expect(refused.asked.filter(item => item.op !== "start-vm"), code).toEqual([]);
		}
	});

	test("an answer it can't use takes the machine down and starts nothing", async () => {
		for (
			let answer of [
				{ ...started, slot: -1 },
				{ ...started, proxy: "http://example.com:3128" },
				{ ...started, proxy: "file:///etc/passwd" },
				{ ...started, proxy: "http://300.29.0.1:3128" },
				{ ...started, proxy: "http://172.29.0.01:3128" },
				{ ...started, proxy: "http://172.29.0.1:0" },
				{ ...started, proxy: "http://172.29.0.1:70000" },
				{ ok: true, op: "stop-vm" },
			]
		) {
			let { path, asked } = helper([answer]);
			let error = await startVm(path, request, new AbortController().signal).catch(e => e);
			expect((error as VmRefused).code, JSON.stringify(answer)).toBe("malformed");
			expect(asked.map(item => item.op), JSON.stringify(answer)).toEqual(["start-vm", "stop-vm"]);
		}
	});
});

describe.skipIf(process.platform === "win32")("a stream through the helper", () => {
	test("starts after the helper's ok line, with the bytes that came with it", async () => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-helper-"));
		let path = join(folder, "helper.sock");
		let server = createServer(socket =>
			socket.once(
				"data",
				() => socket.write(`${JSON.stringify({ ok: true, op: "console" })}\nboot log`),
			)
		);
		server.listen(path);
		cleanups.push(
			() => new Promise<void>(resolve => server.close(() => resolve())),
			() => rmSync(folder, { recursive: true, force: true }),
		);
		let stream = await helperStream(
			path,
			{ op: "console", imageId: "planner-1" },
			new AbortController().signal,
		);
		let first = await new Promise<string>(resolve =>
			stream.once("data", chunk => resolve(chunk.toString())).resume()
		);
		stream.destroy();
		expect(first).toBe("boot log");
	});

	test("a refusal, a wrong op or no answer fails with a code, never a stream", async () => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-helper-"));
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		let serve = (name: string, answer: (socket: Socket) => void) => {
			let path = join(folder, `${name}.sock`);
			let server = createServer(socket => socket.once("data", () => answer(socket)));
			server.listen(path);
			cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
			return path;
		};
		let refused = serve(
			"refused",
			socket => socket.end(`${JSON.stringify({ ok: false, op: "vsock", code: "not-running" })}\n`),
		);
		let wrong = serve(
			"wrong",
			socket => socket.write(`${JSON.stringify({ ok: true, op: "console" })}\n`),
		);
		let closed = serve("closed", socket => socket.end());
		let silent = serve("silent", () => {});
		let long = serve(
			"long",
			socket =>
				socket.write(`${JSON.stringify({ ok: true, op: "vsock", pad: "x".repeat(5000) })}\n`),
		);
		let ask = (path: string) =>
			helperStream(
				path,
				{ op: "vsock", imageId: "planner-1", port: 1002 },
				new AbortController().signal,
				100,
			).catch((error: VmRefused) => error.code);
		expect(await ask(refused)).toBe("not-running");
		expect(await ask(wrong)).toBe("malformed");
		expect(await ask(closed)).toBe("closed");
		expect(await ask(silent)).toBe("timeout");
		expect(await ask(long)).toBe("malformed");
	});
});
