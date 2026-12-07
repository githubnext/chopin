import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuestChannelError } from "./guest-channel";
import { serveLauncher } from "./guest-launcher";
import { CREDENTIALS_ROOT } from "./guest-protocol";
import {
	createStartVm,
	helperStream,
	openGuestMachines,
	relayStream,
	type StartVm,
	vmCleanups,
	VmRefused,
	type VmSession,
} from "./vm-session";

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
			} else if (command.execute === "guest-get-time") {
				socket.write(`{"return": 1700000000000000000}\n`);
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
	onStart?: () => void,
	/** What each relay asked for is answered first, until none is left. */
	relays: Array<Record<string, unknown>> = [],
	/**
	 * How many relays to the launcher end at once with nothing sent, as at a boot before the
	 * launcher listens; `partly`, after sending half a line.
	 */
	launcherAway: { count: number; partly?: true } = { count: 0 },
	/**
	 * Relays opened but never answered: the launcher's (`hello`), or the agent's (its resync); or the
	 * launcher's, answered `hello` alone (`afterHello`).
	 */
	silent: { launcher?: true; agent?: true; afterHello?: true } = {},
) {
	let root = mkdtempSync("/dev/shm/chopin-vm-session-");
	let launcherSocket = join(root, "launcher.sock");
	let served = serveLauncher({ socket: launcherSocket, root, accepted: join(root, "accepted") });
	let folder = mkdtempSync(join(tmpdir(), "chopin-helper-"));
	let path = join(folder, "helper.sock");
	let asked: Array<Record<string, unknown>> = [];
	let agent: string[] = [];
	let sockets = new Set<Socket>();
	/** The launch whose machine runs, as the helper knows it: a relay is only ever to it. */
	let running: string | undefined;
	/** The connections to the guest's agent open now: it serves one at a time, as qemu-ga does. */
	let agentClients = 0;
	let agentMost = 0;
	let server: Server = createServer(socket => {
		sockets.add(socket);
		socket.once("data", chunk => {
			let request = JSON.parse(chunk.toString().split("\n")[0]!);
			asked.push(request);
			if (request.op === "start-vm") {
				onStart?.();
				let answer = answers.shift();
				if (answer !== "lost" && answer?.ok === true) running = request.launchId;
				// The machine started, but its answer never reached the connector.
				if (answer === "lost") socket.end();
				else socket.end(`${JSON.stringify(answer)}\n`);
			} else if (request.op === "stop-vm") {
				socket.end(`${JSON.stringify(stops.shift() ?? { ok: true, op: "stop-vm" })}\n`);
			} else if (request.op === "vsock" && relays.length) {
				socket.end(`${JSON.stringify(relays.shift())}\n`);
			} else if (request.op === "vsock" && request.launchId !== running) {
				let code = typeof request.launchId !== "string" ? "malformed" : "other-launch";
				socket.end(`${JSON.stringify({ ok: false, op: "vsock", code })}\n`);
			} else if (request.op === "vsock" && request.port === 1002 && silent.launcher) {
				socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
			} else if (request.op === "vsock" && request.port === 1002 && launcherAway.count > 0) {
				launcherAway.count--;
				socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
				if (launcherAway.partly) socket.end('{"id":1,"ok":tr');
				else socket.end();
			} else if (request.op === "vsock" && request.port === 1002) {
				let guest = connect(launcherSocket);
				sockets.add(guest);
				guest.once("connect", () => {
					socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
					guest.pipe(socket);
					if (!silent.afterHello) return void socket.pipe(guest);
					// The launcher hears hello, and nothing after it, until the connector hangs up.
					socket.once("close", () => guest.destroy());
					let heard = "";
					let hear = (chunk: Buffer) => {
						heard += chunk.toString("latin1");
						if (!heard.includes("\n")) return;
						socket.off("data", hear);
						guest.write(heard.slice(0, heard.indexOf("\n") + 1), "latin1");
					};
					socket.on("data", hear);
				});
			} else if (request.op === "vsock" && request.port === 1001 && agentClients > 0) {
				// As the helper answers while its own step, or another client, holds the agent.
				socket.end(`${JSON.stringify({ ok: false, op: "vsock", code: "busy" })}\n`);
			} else if (request.op === "vsock" && request.port === 1001) {
				agentClients++;
				agentMost = Math.max(agentMost, agentClients);
				socket.once("close", () => agentClients--);
				socket.write(`${JSON.stringify({ ok: true, op: "vsock" })}\n`);
				if (!silent.agent) guestAgent(socket, agent);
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
	return {
		path,
		asked,
		agent,
		root,
		/** How many connections to the guest's agent are open now, and the most ever at once. */
		agentClients: () => agentClients,
		agentMost: () => agentMost,
		/**
		 * The helper's checkpoint: it holds the agent for its freeze, once no one else does, waiting a
		 * bounded time for that, as the helper does; answers whether it got it.
		 */
		async checkpoint(waitMs = 2_000) {
			let until = performance.now() + waitMs;
			while (performance.now() <= until) {
				if (agentClients === 0) break;
				await Bun.sleep(5);
			}
			if (agentClients > 0) return false;
			agentClients++;
			await Bun.sleep(20);
			agentClients--;
			return true;
		},
	};
}

/** Waits, a second at most, for every connection to the guest's agent to be gone. */
async function letGo(machine: { agentClients(): number }) {
	for (let until = performance.now() + 1_000; machine.agentClients() > 0;) {
		if (performance.now() > until) {
			throw new Error("A connection to the guest's agent stayed open.");
		}
		await Bun.sleep(5);
	}
}

const request = { imageId: "planner-1", cpus: 2, memoryMiB: 2048, tap: true, launchId: "launch-1" };
const started = { ok: true, op: "start-vm", slot: 0, proxy: "http://172.29.0.1:3128" };
const busy = { ok: false, op: "stop-vm", code: "busy" };

/** Starts a machine as the connector does, its launches written down in a folder of their own. */
const startVm: StartVm = (path, given, signal) =>
	createStartVm(vmCleanups(recordFolder()))(path, given, signal);

/** A record folder of its own, removed after the test. */
function recordFolder() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
	cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
	return folder;
}

/** The launches kept in `folder`, where moving one on to `state` fails as a full disk would. */
function failingMove(folder: string, state: "running" | "stopping") {
	let kept = vmCleanups(folder);
	return {
		...kept,
		move(imageId: string, launchId: string, to: "running" | "stopping") {
			if (to === state) throw new Error("No space left on the device.");
			kept.move(imageId, launchId, to);
		},
	};
}

describe.skipIf(!linux)("a guest machine started through the pool image helper", () => {
	test("is reached only through the helper, its launcher answering, and stops in order", async () => {
		let { path, asked, agent, root } = helper([{ ...started, restored: true }]);
		let session = await startVm(path, { ...request, fenced: true }, new AbortController().signal);
		expect({ slot: session.slot, proxy: session.proxy, restored: session.restored }).toEqual({
			slot: 0,
			proxy: "http://172.29.0.1:3128",
			restored: true,
		});
		// The helper is asked for the machine and for its launcher's port, nothing else: the agent's is
		// opened only to ask it something.
		expect(asked).toEqual([
			{ op: "start-vm", ...request, os: "linux", fenced: true },
			{ op: "vsock", imageId: "planner-1", port: 1002, launchId: "launch-1" },
		]);
		// A credential file the launcher keeps is where the session says, in the guest's tmpfs.
		await session.launcher.put("echo-1", "planner-token", Buffer.from("token"));
		let file = session.credentialFile("echo-1", "planner-token");
		expect(file.startsWith(`${CREDENTIALS_ROOT}/`)).toBe(true);
		expect(readFileSync(`${root}${file.slice(CREDENTIALS_ROOT.length)}`, "utf8")).toBe("token");
		// The launcher behind the relay runs a launch.
		let launched = await session.launcher.start("echo-1", {
			argv: ["/bin/sh", "-c", "echo hi"],
			env: {},
			cwd: "/",
		});
		expect(launched).toMatchObject({ launch: "echo-1" });
		// A launch can have a connection of its own to the launcher, through the helper too.
		let own = await session.connectLauncher(new AbortController().signal);
		expect(asked.at(-1)).toEqual({
			op: "vsock",
			imageId: "planner-1",
			port: 1002,
			launchId: "launch-1",
		});
		expect(await own.start("echo-2", { argv: ["/bin/true"], env: {}, cwd: "/" })).toMatchObject({
			launch: "echo-2",
		});
		own.close();
		await session.stop(new AbortController().signal);
		await session.stop(new AbortController().signal);
		expect(agent).toEqual(["guest-sync-delimited", "guest-shutdown"]);
		expect(asked.filter(item => item.op === "stop-vm")).toEqual([
			{ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" },
		]);
	});

	test("holds no connection to the guest's agent between its asks, so the helper's checkpoint gets it once an ask is answered", async () => {
		let machine = helper([started]);
		let session = await startVm(machine.path, request, new AbortController().signal);
		expect(machine.agentClients()).toBe(0);
		// The helper checkpoints while the connector asks the agent the time: each in turn.
		let [time, checkpointed] = await Promise.all([
			session.agent!("guest-get-time"),
			machine.checkpoint(),
		]);
		expect(time).toBe(1700000000000000000);
		expect(checkpointed).toBe(true);
		// Answered, its connection goes.
		await letGo(machine);
		// An ask while the helper holds the agent waits its turn rather than failing.
		let holding = machine.checkpoint();
		await Bun.sleep(1);
		expect(await session.agent!("guest-get-time")).toBe(1700000000000000000);
		await holding;
		expect(machine.agentMost()).toBe(1);
		// Its stop still asks the guest to shut down, then lets the agent go.
		await session.stop(new AbortController().signal);
		expect(machine.agent).toEqual([
			"guest-sync-delimited",
			"guest-get-time",
			"guest-sync-delimited",
			"guest-get-time",
			"guest-sync-delimited",
			"guest-shutdown",
		]);
		await letGo(machine);
	});

	test("asks its launcher again when a relay ended with nothing from the guest, as at boot before it listens, but not after any of an answer", async () => {
		let early = helper([started], [], undefined, [], { count: 2 });
		let session = await startVm(early.path, request, new AbortController().signal);
		expect(early.asked.filter(item => item.op === "vsock").map(item => item.port)).toEqual([
			1002,
			1002,
			1002,
		]);
		await session.stop(new AbortController().signal);
		// Half an answer, then the end: something answered, so the start fails, and the machine goes.
		let partly = helper([started], [], undefined, [], { count: 1, partly: true });
		let error = await startVm(partly.path, request, new AbortController().signal).catch(e => e);
		expect(error).toBeInstanceOf(GuestChannelError);
		expect(partly.asked.filter(item => item.op === "vsock")).toHaveLength(1);
		expect(partly.asked.filter(item => item.op === "stop-vm")).toHaveLength(1);
	});

	test("a start whose launcher never answers ends with its caller's deadline, and takes its machine down", async () => {
		let { path, asked } = helper([started], [], undefined, [], { count: 0 }, { launcher: true });
		let at = performance.now();
		let error = await startVm(path, request, AbortSignal.timeout(300)).catch(e => e);
		expect(performance.now() - at).toBeLessThan(2_000);
		expect(error).toBeDefined();
		expect(asked.filter(item => item.op === "stop-vm")).toHaveLength(1);
	});

	test(
		"a launcher that answered hello at once gives each later request its own deadline, not what was left of the start's",
		async () => {
			let machine = helper([started], [], undefined, [], { count: 0 }, { afterHello: true });
			let session = await startVm(machine.path, request, new AbortController().signal);
			let at = performance.now();
			let error = await session.launcher.put("launch-1", "token", new Uint8Array([1])).catch(e =>
				e
			);
			let took = performance.now() - at;
			expect((error as GuestChannelError).code).toBe("timeout");
			// A request's own 10 s, not the 40 s the start had left.
			expect(took).toBeGreaterThan(9_000);
			expect(took).toBeLessThan(15_000);
			await session.stop(AbortSignal.abort());
		},
		30_000,
	);

	test("an ask of the guest's agent ends whole at its deadline or its caller's abort, its connection closed, and a stopped machine's agent isn't asked", async () => {
		let machine = helper([started], [], undefined, [], { count: 0 }, { agent: true });
		let session = await startVm(machine.path, request, new AbortController().signal);
		// The agent never resyncs: the ask ends at its deadline, all of it.
		let at = performance.now();
		let error = await session.agent!("guest-get-time", undefined, { timeoutMs: 300 }).catch(e => e);
		expect(performance.now() - at).toBeLessThan(2_000);
		expect((error as VmRefused).code).toBe("timeout");
		await letGo(machine);
		// Its caller gives up between the connection's opening and the command: it ends then.
		let giving = new AbortController();
		let asking = session.agent!("guest-get-time", undefined, { signal: giving.signal }).catch(e =>
			e
		);
		for (let until = performance.now() + 2_000; machine.agentClients() === 0;) {
			if (performance.now() > until) throw new Error("The agent's connection never opened.");
			await Bun.sleep(5);
		}
		giving.abort(new Error("Given up."));
		expect(((await asking) as Error).message).toBe("Given up.");
		await letGo(machine);
		await session.stop(AbortSignal.abort());
		let opened = machine.asked.filter(item => item.op === "vsock" && item.port === 1001).length;
		let stopped = await session.agent!("guest-get-time").catch(e => e);
		expect((stopped as VmRefused).code).toBe("stopped");
		expect(machine.asked.filter(item => item.op === "vsock" && item.port === 1001)).toHaveLength(
			opened,
		);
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
		// The guest's agent isn't even asked.
		expect(agent).toEqual([]);
		expect(asked.filter(item => item.op === "vsock" && item.port === 1001)).toEqual([]);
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

	test(
		"a cleanup no one confirmed is kept on disk, and the next start of the image runs it first",
		async () => {
			let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
			cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
			let owed = vmCleanups(folder);
			let busy = { ok: false, op: "stop-vm", code: "busy" };
			// A lost start whose stops all fail: the caller gives up, but the disk remembers.
			let first = helper(["lost"], [busy, busy, busy]);
			let error = await createStartVm(owed)(first.path, request, new AbortController().signal)
				.catch(e => e);
			expect((error as VmRefused).code).toBe("cleanup-unconfirmed");
			expect(owed.owed("planner-1")).toBe("launch-1");
			// The next start of that image, under a new launch, can't take the owed machine down yet:
			// nothing starts.
			let still = helper([started], [busy]);
			let pending = await createStartVm(owed)(
				still.path,
				{ ...request, launchId: "launch-2" },
				new AbortController().signal,
			)
				.catch(e => e);
			expect((pending as VmRefused).code).toBe("cleanup-pending");
			expect(still.asked.map(item => item.op)).toEqual(["stop-vm"]);
			expect(still.asked[0]).toEqual({ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" });
			// Once the helper confirms it, the record goes and the start goes on.
			let next = helper([started]);
			let session = await createStartVm(owed)(
				next.path,
				{ ...request, launchId: "launch-2" },
				new AbortController().signal,
			);
			expect(next.asked.map(item => item.op).slice(0, 2)).toEqual(["stop-vm", "start-vm"]);
			expect(owed.owed("planner-1")).toBeUndefined();
			await session.stop(new AbortController().signal);
		},
		20_000,
	);

	test("the connector's start settles every cleanup still owed, and forgets only the confirmed", async () => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		let owed = vmCleanups(folder);
		owed.begin("planner-1", "launch-1");
		// A stop that didn't see its machine down owes the same cleanup.
		owed.begin("builder-2", "launch-9");
		owed.move("builder-2", "launch-9", "stopping");
		// A machine whose session this connector holds is its engine's: settle leaves it alone.
		owed.begin("planner-3", "launch-3");
		owed.move("planner-3", "launch-3", "running");
		owed.hold("planner-3", "launch-3");
		// One running that no session holds, as a connector that stopped left it, is owed too.
		owed.begin("planner-5", "launch-5");
		owed.move("planner-5", "launch-5", "running");
		// What can't be read as a launch is left for someone to look at.
		writeFileSync(join(folder, "planner-4.launch"), "{");
		let { path, asked } = helper([], [{ ok: true, op: "stop-vm" }, busy]);
		await owed.settle(path);
		expect(asked.map(item => `${item.imageId} ${item.launchId}`).sort()).toEqual([
			"builder-2 launch-9",
			"planner-1 launch-1",
			"planner-5 launch-5",
		]);
		// Only the unconfirmed one is still owed (which one depends on the folder's order).
		expect(
			[owed.owed("planner-1"), owed.owed("builder-2"), owed.owed("planner-5")].filter(Boolean),
		).toHaveLength(1);
		expect(owed.find("planner-3")).toEqual({ launchId: "launch-3", state: "running" });
		expect(readFileSync(join(folder, "planner-4.launch"), "utf8")).toBe("{");
	});

	test("a start is written down before the helper is asked, and forgotten only once its machine is down", async () => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		let owed = vmCleanups(folder);
		let file = join(folder, "planner-1.launch");
		let seen: unknown;
		let { path } = helper([started], [], () => {
			seen = JSON.parse(readFileSync(file, "utf8"));
		});
		let session = await createStartVm(owed)(path, request, new AbortController().signal);
		// As the helper was asked, the launch was already on disk.
		expect(seen).toEqual({ launchId: "launch-1", state: "starting" });
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			launchId: "launch-1",
			state: "running",
		});
		await session.stop(new AbortController().signal);
		expect(existsSync(file)).toBe(false);
	});

	test(
		"a machine its connector handed off and then stopped is taken down as the next connector opens its guest machines",
		async () => {
			let folder = recordFolder();
			let first = helper([started]);
			let options = { folder, helper: first.path, cpus: 2, memoryMiB: 2048 };
			let opening = openGuestMachines(options);
			// What the caller's options say once it asked changes nothing.
			options.helper = "/run/another-helper.sock";
			let machines = await opening;
			expect(first.asked).toEqual([]);
			let session = await machines.startVm(first.path, request, new AbortController().signal);
			// Its connector stops here, the machine handed off and still running.
			let next = helper([started]);
			let reopened = await openGuestMachines({
				folder,
				helper: next.path,
				cpus: 2,
				memoryMiB: 2048,
			});
			expect(next.asked).toEqual([{ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" }]);
			expect(readdirSync(folder)).toEqual([]);
			// The next connector's machines start on that disk as usual.
			let again = await reopened.startVm(
				next.path,
				{ ...request, launchId: "launch-2" },
				new AbortController().signal,
			);
			expect(next.asked.filter(item => item.op === "start-vm")).toHaveLength(1);
			// Only through the helper they were opened with: one that never knew these machines is
			// asked nothing.
			let other = helper([started]);
			let error = await reopened.startVm(
				other.path,
				{ ...request, imageId: "builder-2", launchId: "launch-3" },
				new AbortController().signal,
			).catch(e => e);
			expect((error as VmRefused).code).toBe("helper-mismatch");
			expect(other.asked).toEqual([]);
			await again.stop(new AbortController().signal);
			// The stand-in for the stopped connector's own streams.
			await session.stop(AbortSignal.abort());
		},
	);

	test("a late cleanup of an earlier launch never forgets the launch after it", async () => {
		let kept = vmCleanups(recordFolder());
		let first = helper(["lost"], [busy, busy, busy]);
		let error = await createStartVm(kept)(first.path, request, new AbortController().signal)
			.catch(e => e);
		expect((error as VmRefused).code).toBe("cleanup-unconfirmed");
		// The next start confirms launch-1 down first, and launch-2 runs.
		let next = helper([started]);
		let session = await createStartVm(kept)(
			next.path,
			{ ...request, launchId: "launch-2" },
			new AbortController().signal,
		);
		expect(kept.find("planner-1")).toEqual({ launchId: "launch-2", state: "running" });
		// The first caller's cleanup comes late, and the helper confirms launch-1 down again.
		await (error as VmRefused).cleanup!(new AbortController().signal);
		expect(kept.find("planner-1")).toEqual({ launchId: "launch-2", state: "running" });
		await session.stop(new AbortController().signal);
		expect(kept.find("planner-1")).toBeUndefined();
	}, 20_000);

	test("starts of one disk take turns: one while another runs starts nothing", async () => {
		let kept = vmCleanups(recordFolder());
		let { path, asked } = helper([started, started]);
		let start = createStartVm(kept);
		let [one, two] = await Promise.allSettled([
			start(path, request, new AbortController().signal),
			start(path, { ...request, launchId: "launch-2" }, new AbortController().signal),
		]);
		expect(two.status === "rejected" && (two.reason as VmRefused).code).toBe("vm-running");
		// The second never took the first one down as if its start were unfinished.
		expect(asked.filter(item => item.op !== "vsock").map(item => item.op)).toEqual(["start-vm"]);
		expect(kept.find("planner-1")).toEqual({ launchId: "launch-1", state: "running" });
		await (one as PromiseFulfilledResult<VmSession>).value.stop(new AbortController().signal);
	});

	test("a machine whose start can't be written down as running is taken down, not kept", async () => {
		let folder = recordFolder();
		let { path, asked } = helper([started]);
		let error = await createStartVm(failingMove(folder, "running"))(
			path,
			request,
			new AbortController().signal,
		).catch(e => e);
		expect((error as VmRefused).code).toBe("launch-unrecorded");
		expect(asked.map(item => item.op)).toEqual(["start-vm", "vsock", "stop-vm"]);
		expect(readdirSync(folder)).toEqual([]);
	});

	test("a stop that couldn't write down what it owes and failed still leaves its cleanup owed", async () => {
		let folder = recordFolder();
		let kept = failingMove(folder, "stopping");
		let first = helper([started], [busy]);
		let session = await createStartVm(kept)(first.path, request, new AbortController().signal);
		expect(await session.stop(new AbortController().signal).catch(e => e)).toBeInstanceOf(
			VmRefused,
		);
		expect(kept.find("planner-1")).toEqual({ launchId: "launch-1", state: "running" });
		// No session holds it any more: without the old session, the next start of its image takes it
		// down first.
		expect(kept.owed("planner-1")).toBe("launch-1");
		let next = helper([started]);
		let later = await createStartVm(kept)(
			next.path,
			{ ...request, launchId: "launch-2" },
			new AbortController().signal,
		);
		expect(next.asked[0]).toEqual({ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" });
		expect(next.asked[1]?.op).toBe("start-vm");
		expect(kept.find("planner-1")).toEqual({ launchId: "launch-2", state: "running" });
		await later.stop(new AbortController().signal).catch(() => {});
	});

	test("a machine whose connector stopped after its start is taken down by the next connector's settle", async () => {
		let folder = recordFolder();
		let { path } = helper([started]);
		// Started and handed over, then its connector stops: only the record is left.
		let session = await createStartVm(vmCleanups(folder))(
			path,
			request,
			new AbortController().signal,
		);
		let next = vmCleanups(folder);
		expect(next.owed("planner-1")).toBe("launch-1");
		let settled = helper([]);
		await next.settle(settled.path);
		expect(settled.asked).toEqual([{ op: "stop-vm", imageId: "planner-1", launchId: "launch-1" }]);
		expect(readdirSync(folder)).toEqual([]);
		// The stand-in for the stopped connector's own streams.
		await session.stop(AbortSignal.abort());
	});

	test("what can't be read as a launch is never replaced, and no machine starts on that disk", async () => {
		for (
			let [what, make] of [
				["broken", (file: string) => writeFileSync(file, "{")],
				[
					"unknown state",
					(file: string) =>
						writeFileSync(file, JSON.stringify({ launchId: "launch-0", state: "paused" })),
				],
				["not a file", (file: string) => mkdirSync(file)],
			] as const
		) {
			let folder = recordFolder();
			let file = join(folder, "planner-1.launch");
			make(file);
			let before = readdirSync(folder, { recursive: true });
			let { path, asked } = helper([started]);
			let error = await createStartVm(vmCleanups(folder))(
				path,
				request,
				new AbortController().signal,
			).catch(e => e);
			expect((error as VmRefused).code, what).toBe("launch-unreadable");
			expect(asked, what).toEqual([]);
			expect(readdirSync(folder, { recursive: true }), what).toEqual(before);
			if (what !== "not a file") expect(readFileSync(file, "utf8")).not.toContain("launch-1");
		}
	});

	test("a start with an id that isn't plain, or that can't be written down, asks the helper nothing", async () => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		for (
			let [what, given] of [["image", { imageId: "../planner-1" }], ["launch", {
				launchId: "a/b",
			}]] as const
		) {
			let { path, asked } = helper([started]);
			let error = await createStartVm(vmCleanups(folder))(
				path,
				{ ...request, ...given },
				new AbortController().signal,
			)
				.catch(e => e);
			expect((error as VmRefused).code, what).toBe("malformed");
			expect(asked, what).toEqual([]);
		}
		expect(readdirSync(folder)).toEqual([]);
		// A journal folder that is a file can't be written: nothing starts.
		let blocked = join(folder, "blocked");
		writeFileSync(blocked, "");
		let { path, asked } = helper([started]);
		let error = await createStartVm(vmCleanups(blocked))(
			path,
			request,
			new AbortController().signal,
		).catch(e => e);
		expect((error as VmRefused).code).toBe("launch-unrecorded");
		expect(asked).toEqual([]);
	});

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
			let code of [
				"boot-timeout",
				"kvm-unavailable",
				"disk-unverified",
				"busy",
				"not-configured",
				"cancelled",
			]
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

	test(
		"only a start the helper couldn't roll back is taken down; any other refusal leaves nothing owed",
		async () => {
			let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
			cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
			let owed = vmCleanups(folder);
			let unclean = helper([{ ok: false, op: "start-vm", code: "start-unclean" }]);
			let error = await createStartVm(owed)(unclean.path, request, new AbortController().signal)
				.catch(e => e);
			expect((error as VmRefused).code).toBe("start-unclean");
			expect(unclean.asked.map(item => item.op)).toEqual(["start-vm", "stop-vm"]);
			expect(unclean.asked[1]).toEqual({
				op: "stop-vm",
				imageId: "planner-1",
				launchId: "launch-1",
			});
			expect(readdirSync(folder)).toEqual([]);
			for (let code of ["cancelled", "busy", "kvm-unavailable"]) {
				let refused = helper([{ ok: false, op: "start-vm", code }]);
				let error = await createStartVm(owed)(
					refused.path,
					request,
					new AbortController().signal,
				).catch(e => e);
				expect((error as VmRefused).code, code).toBe(code);
				expect(refused.asked.map(item => item.op), code).toEqual(["start-vm"]);
				expect(readdirSync(folder), code).toEqual([]);
			}
		},
	);

	test(
		"no other machine starts on a running one's disk, and one whose stop failed still owes its cleanup",
		async () => {
			let folder = mkdtempSync(join(tmpdir(), "chopin-vm-cleanups-"));
			cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
			let owed = vmCleanups(folder);
			let first = helper([started], [{ ok: false, op: "stop-vm", code: "busy" }]);
			let session = await createStartVm(owed)(first.path, request, new AbortController().signal);
			let second = helper([started]);
			let error = await createStartVm(owed)(
				second.path,
				{ ...request, launchId: "launch-2" },
				new AbortController().signal,
			).catch(e => e);
			expect((error as VmRefused).code).toBe("vm-running");
			expect(second.asked).toEqual([]);
			expect(owed.find("planner-1")).toEqual({ launchId: "launch-1", state: "running" });
			// Its stop isn't confirmed: the machine owes its cleanup, which the connector's start runs.
			expect(await session.stop(new AbortController().signal).catch(e => e)).toBeInstanceOf(
				VmRefused,
			);
			expect(owed.owed("planner-1")).toBe("launch-1");
			let settled = helper([]);
			await owed.settle(settled.path);
			expect(settled.asked).toEqual([{
				op: "stop-vm",
				imageId: "planner-1",
				launchId: "launch-1",
			}]);
			expect(readdirSync(folder)).toEqual([]);
		},
		15_000,
	);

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
				// A refusal without its code may come from a start that left its machine running.
				{ ok: false, op: "start-vm" },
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
			{ op: "console", imageId: "planner-1", launchId: "launch-1" },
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
				{ op: "vsock", imageId: "planner-1", port: 1002, launchId: "launch-1" },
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

/**
 * A helper that runs one launch of image `one-image` at a time, as the real one does, and finds its
 * guest by the image alone: its launcher answers hello with the launch it runs as its boot, or with
 * `sameBoot` for every launch, as guests restored from one checkpoint do. `route` swaps the guest
 * behind the image, `reopen` opens the record again as the next connector would, and `holdHello`
 * keeps the next hello's answer until released.
 */
async function routedHelper(sameBoot?: string, checksLaunch = true) {
	let root = mkdtempSync(join(tmpdir(), "chopin-vm-routed-"));
	let path = join(root, "helper.sock");
	let sockets = new Set<Socket>();
	let running: string | undefined;
	let launcherDials = 0;
	let held: ((answer: () => void) => void) | undefined;
	let server = createServer(socket => {
		sockets.add(socket);
		// An answer to a connector that already hung up goes nowhere.
		socket.on("error", () => {});
		let first = true;
		let next: ((line: string) => void) | undefined;
		let pending = "";
		let send = (answer: unknown, end = false) => {
			if (socket.destroyed) return;
			if (end) socket.end(`${JSON.stringify(answer)}\n`);
			else socket.write(`${JSON.stringify(answer)}\n`);
		};
		socket.on("data", chunk => {
			pending += chunk.toString("latin1");
			let lines = pending.split("\n");
			pending = lines.pop()!;
			for (let line of lines) {
				if (!first) {
					next?.(line);
					continue;
				}
				first = false;
				let request = JSON.parse(line);
				if (request.op === "start-vm") {
					running = request.launchId;
					send({ ok: true, op: "start-vm", slot: 0, proxy: "http://172.29.0.1:3128" }, true);
				} else if (request.op === "stop-vm") {
					if (request.launchId === running) running = undefined;
					send({ ok: true, op: "stop-vm" }, true);
				} else if (request.op !== "vsock" || !running) {
					send({ ok: false, op: request.op, code: "not-running" }, true);
				} else if (checksLaunch && request.launchId !== running) {
					send({ ok: false, op: "vsock", code: "other-launch" }, true);
				} else {
					let boot = sameBoot ?? running;
					send({ ok: true, op: "vsock" });
					if (request.port === 1002) {
						launcherDials++;
						next = text => {
							let hello = JSON.parse(text);
							let answer = () =>
								send({ id: hello.id, ok: true, version: hello.version, boot, reseeds: true });
							let hold = held;
							held = undefined;
							if (hold) hold(answer);
							else answer();
						};
					} else {
						next = text => {
							let command = JSON.parse(text.replace(/^\xff/, ""));
							if (command.execute === "guest-sync-delimited") {
								socket.write(`\xff{"return": ${command.arguments.id}}\n`, "latin1");
							} else socket.end();
						};
					}
				}
			}
		});
	});
	await new Promise<void>(resolve => server.listen(path, resolve));
	cleanups.push(
		() => {
			for (let socket of sockets) socket.destroy();
			return new Promise<void>(resolve => server.close(() => resolve()));
		},
		() => rmSync(root, { recursive: true, force: true }),
	);
	let open = () =>
		openGuestMachines({ folder: join(root, "launches"), helper: path, cpus: 2, memoryMiB: 2048 });
	let machines = await open();
	let startOn = (on: typeof machines, launchId: string) =>
		on.startVm(
			path,
			{ imageId: "one-image", cpus: 2, memoryMiB: 2048, tap: true, launchId },
			new AbortController().signal,
		);
	return {
		start: (launchId: string) => startOn(machines, launchId),
		async reopen(launchId: string) {
			return startOn(await open(), launchId);
		},
		dials: () => launcherDials,
		route(launchId: string) {
			running = launchId;
		},
		holdHello: () => {
			let answer = Promise.withResolvers<() => void>();
			held = answer.resolve;
			return answer.promise;
		},
	};
}

describe.skipIf(!linux)("a launch's own connection to its guest's launcher", () => {
	test("a stopped session reaches no launcher, the next launch's on its disk included", async () => {
		let routed = await routedHelper();
		let old = await routed.start("old");
		await old.stop(AbortSignal.abort());
		let replacement = await routed.start("replacement");
		let dials = routed.dials();
		let error = await old.connectLauncher(new AbortController().signal).catch(e => e);
		expect((error as VmRefused).code).toBe("vm-stopped");
		expect(routed.dials()).toBe(dials);
		await replacement.stop(AbortSignal.abort());
	});

	test("a session whose launch is no longer the disk's reaches nothing, though its guest's boot id is the same", async () => {
		let routed = await routedHelper("restored-boot");
		let old = await routed.start("old");
		// The next connector settles the old launch and starts its own from the same checkpoint.
		let replacement = await routed.reopen("replacement");
		let dials = routed.dials();
		let error = await old.connectLauncher(new AbortController().signal).catch(e => e);
		expect((error as VmRefused).code).toBe("vm-stopped");
		expect(routed.dials()).toBe(dials);
		await replacement.stop(AbortSignal.abort());
		await old.stop(AbortSignal.abort()).catch(() => {});
	});

	test("a relay to another launch's machine on the disk is refused by the helper, and never handed out", async () => {
		let routed = await routedHelper();
		let session = await routed.start("first");
		routed.route("second");
		let error = await session.connectLauncher(new AbortController().signal).catch(e => e);
		expect((error as VmRefused).code).toBe("other-launch");
		routed.route("first");
		let own = await session.connectLauncher(new AbortController().signal);
		own.close();
		await session.stop(AbortSignal.abort());
	});

	test("a launcher that answers for another boot of the disk is closed, even where the helper let it through", async () => {
		let routed = await routedHelper(undefined, false);
		let session = await routed.start("first");
		routed.route("second");
		let error = await session.connectLauncher(new AbortController().signal).catch(e => e);
		expect((error as VmRefused).code).toBe("other-boot");
		routed.route("first");
		let own = await session.connectLauncher(new AbortController().signal);
		own.close();
		await session.stop(AbortSignal.abort());
	});

	test("a caller that gives up, or a stop that begins, before the launcher answers gets no connection", async () => {
		let routed = await routedHelper();
		let session = await routed.start("held");
		let answer = routed.holdHello();
		let controller = new AbortController();
		let given = session.connectLauncher(controller.signal).catch(e => e);
		// The helper relayed, the launcher heard hello; the caller gives up before its answer.
		let reply = await answer;
		controller.abort(new Error("Cancelled."));
		reply();
		expect(((await given) as Error).message).toBe("Cancelled.");
		// The session's stop begins while the launcher hasn't answered yet.
		answer = routed.holdHello();
		let racing = session.connectLauncher(new AbortController().signal).catch(e => e);
		let release = await answer;
		await session.stop(AbortSignal.abort());
		release();
		expect(((await racing) as VmRefused).code).toBe("vm-stopped");
	});
});

/** A port free on `host` now. */
async function freePort(host: string) {
	let server = createServer().listen(0, host);
	await new Promise<void>(resolve => server.once("listening", () => resolve()));
	let { port } = server.address() as { port: number };
	await new Promise<void>(resolve => server.close(() => resolve()));
	return port;
}

/** What connecting to `host:port` and sending `head` gets back, once the far end closes or answers. */
function through(host: string, port: number, head: string) {
	return new Promise<string>(resolve => {
		let socket = connect(port, host);
		let said = "";
		socket.on("connect", () => socket.write(head));
		socket.on("data", chunk => {
			said += chunk.toString("latin1");
			if (said.includes("\r\n\r\n")) socket.destroy();
		});
		socket.on("error", error => resolve((error as NodeJS.ErrnoException).code ?? "error"));
		socket.on("close", () => resolve(said));
	});
}

describe.skipIf(!linux)("a guest machine's own proxy", () => {
	test("serves only requests naming its secret, only on its slot's address, and goes with the machine", async () => {
		let echo = createServer(socket => socket.on("data", data => socket.end(`echo:${data}`)))
			.listen(0, "127.0.0.1");
		cleanups.push(() => new Promise<void>(resolve => echo.close(() => resolve())));
		await new Promise<void>(resolve => echo.once("listening", () => resolve()));
		let echoPort = (echo.address() as { port: number }).port;
		let port = await freePort("127.0.0.2");
		let { path } = helper([{ ...started, proxy: `http://127.0.0.2:${port}` }]);
		let session = await createStartVm(vmCleanups(recordFolder()), {
			hosts: [`127.0.0.1:${echoPort}`],
		})(
			path,
			request,
			new AbortController().signal,
		);
		let secret = session.secrets![0]!;
		expect(session.proxy).toBe(`http://chopin:${secret}@127.0.0.2:${port}`);
		// A save scans for it as clients send it too.
		expect(session.secrets).toEqual([secret, Buffer.from(`chopin:${secret}`).toString("base64")]);
		let connectTo = `CONNECT host.chopin.internal:${echoPort} HTTP/1.1\r\nhost: x\r\n`;
		let auth = `proxy-authorization: Basic ${
			Buffer.from(`chopin:${secret}`).toString("base64")
		}\r\n`;
		expect(await through("127.0.0.2", port, `${connectTo}${auth}\r\n`)).toStartWith(
			"HTTP/1.1 200 Connection Established",
		);
		expect(await through("127.0.0.2", port, `${connectTo}\r\n`)).toStartWith(
			"HTTP/1.1 407 Proxy Authentication Required",
		);
		// Only on its slot's address.
		expect(await through("127.0.0.3", port, `${connectTo}${auth}\r\n`)).toBe("ECONNREFUSED");
		await session.stop(new AbortController().signal);
		expect(await through("127.0.0.2", port, `${connectTo}${auth}\r\n`)).toBe("ECONNREFUSED");
	});

	test("a proxy that can't listen takes the machine down, and a start that fails after it closes it", async () => {
		// Its address is taken: the start goes no further, and its machine is taken down.
		let port = await freePort("127.0.0.2");
		let taken = createServer().listen(port, "127.0.0.2");
		await new Promise<void>(resolve => taken.once("listening", () => resolve()));
		cleanups.push(() => new Promise<void>(resolve => taken.close(() => resolve())));
		let blocked = helper([{ ...started, proxy: `http://127.0.0.2:${port}` }]);
		let error = await createStartVm(vmCleanups(recordFolder()), { hosts: [] })(
			blocked.path,
			request,
			new AbortController().signal,
		).catch(e => e);
		expect((error as VmRefused).code).toBe("proxy-unavailable");
		expect(blocked.asked.map(item => item.op)).toEqual(["start-vm", "stop-vm"]);
		// It can't be written down as running: the proxy it started is closed with the machine.
		let other = await freePort("127.0.0.2");
		let later = helper([{ ...started, proxy: `http://127.0.0.2:${other}` }]);
		let failed = await createStartVm(failingMove(recordFolder(), "running"), { hosts: [] })(
			later.path,
			request,
			new AbortController().signal,
		).catch(e => e);
		expect((failed as VmRefused).code).toBe("launch-unrecorded");
		expect(later.asked.at(-1)?.op).toBe("stop-vm");
		expect(await through("127.0.0.2", other, "CONNECT x:1 HTTP/1.1\r\n\r\n")).toBe("ECONNREFUSED");
	});
});

describe.skipIf(!linux)("a relay into a guest machine", () => {
	/** A helper that answers each relay request as `answer` says for its try (each connection made), or never. */
	function relays(answer: (tries: number) => Record<string, unknown> | undefined) {
		let folder = mkdtempSync(join(tmpdir(), "chopin-relay-"));
		let path = join(folder, "helper.sock");
		let tries = { count: 0 };
		let sockets = new Set<Socket>();
		let server = createServer(socket => {
			sockets.add(socket);
			// A try is a connection made, whether or not its request came.
			let count = ++tries.count;
			socket.once("data", () => {
				let said = answer(count);
				if (said) socket.end(`${JSON.stringify(said)}\n`);
			});
		}).listen(path);
		cleanups.push(
			() => {
				for (let socket of sockets) socket.destroy();
				return new Promise<void>(resolve => server.close(() => resolve()));
			},
			() => rmSync(folder, { recursive: true, force: true }),
		);
		return { path, tries };
	}
	const relay = { op: "vsock", imageId: "image-1", port: 1002, launchId: "launch-1" } as const;
	const busy = { ok: false, op: "vsock", code: "busy" };

	test("ends within its whole wait, a last try that never answers included", async () => {
		// Busy twice, then no answer: the third try has only what the wait has left, not a try's own 10 s.
		let { path, tries } = relays(count => count <= 2 ? busy : undefined);
		let at = performance.now();
		let error = await relayStream(path, relay, new AbortController().signal, 1_500).catch(e => e);
		let took = performance.now() - at;
		expect((error as VmRefused).code).toBe("timeout");
		expect(tries.count).toBe(3);
		expect(took).toBeGreaterThan(1_400);
		expect(took).toBeLessThan(2_500);
	});

	test("asks no more once a wait between tries ended past its whole wait", async () => {
		let { path, tries } = relays(() => busy);
		let asking = relayStream(path, relay, new AbortController().signal, 600).catch(e => e);
		// Asked once and refused; its next try is due at 250 ms. Nothing runs until past 600 ms.
		await Bun.sleep(50);
		let held = performance.now();
		while (performance.now() - held < 700) {
			// The connector's process busy elsewhere, as a wait can end late.
		}
		let error = await asking;
		expect((error as VmRefused).code).toBe("timeout");
		expect(tries.count).toBe(1);
	});

	test("stops waiting to ask again as soon as its caller gives up", async () => {
		let { path, tries } = relays(() => busy);
		let gives = new AbortController();
		let asking = relayStream(path, relay, gives.signal).catch(e => e);
		// Asked at once and after 250 ms; the next try would be 500 ms after that.
		await Bun.sleep(400);
		let at = performance.now();
		gives.abort(new Error("Given up."));
		let error = await asking;
		expect((error as Error).message).toBe("Given up.");
		expect(performance.now() - at).toBeLessThan(100);
		expect(tries.count).toBe(2);
	});

	test("is asked for again while the helper can't open one yet, and not for anything else", async () => {
		let busy = { ok: false, op: "vsock", code: "busy" };
		let refused = { ok: false, op: "vsock", code: "guest-refused" };
		let { path, asked } = helper([started], [], undefined, [refused, busy]);
		let session = await startVm(path, request, new AbortController().signal);
		// The launcher's relay, asked three times.
		expect(asked.filter(item => item.op === "vsock").map(item => item.port)).toEqual([
			1002,
			1002,
			1002,
		]);
		await session.stop(new AbortController().signal);
		// A refusal of another kind ends the start at once.
		let other = helper([started], [], undefined, [{
			ok: false,
			op: "vsock",
			code: "other-launch",
		}]);
		let error = await startVm(other.path, request, new AbortController().signal).catch(e => e);
		expect((error as VmRefused).code).toBe("other-launch");
		expect(other.asked.filter(item => item.op === "vsock")).toHaveLength(1);
	});
});

describe.skipIf(!linux)("a guest machine's proxy address", () => {
	test("is served at the port the helper named, port 80 included, and never on every address", async () => {
		// Every address, or every host's: refused as an answer it can't use, and the machine taken down.
		for (let address of ["http://0.0.0.0:3128", "http://255.255.255.255:3128"]) {
			let { path, asked } = helper([{ ...started, proxy: address }]);
			let error = await createStartVm(vmCleanups(recordFolder()), { hosts: [] })(
				path,
				request,
				new AbortController().signal,
			).catch(e => e);
			expect((error as VmRefused).code, address).toBe("malformed");
			expect(asked.map(item => item.op), address).toEqual(["start-vm", "stop-vm"]);
		}
		// Port 80, which a URL keeps as no port: listened on as 80, or refused trying, never elsewhere.
		let { path } = helper([{ ...started, proxy: "http://127.0.0.2:80" }]);
		let answer = await createStartVm(vmCleanups(recordFolder()), { hosts: [] })(
			path,
			request,
			new AbortController().signal,
		).catch(e => e);
		if (answer instanceof Error) {
			expect((answer as VmRefused).code).toBe("proxy-unavailable");
			let code = ((answer as Error).cause as NodeJS.ErrnoException).code ?? "";
			expect(["EACCES", "EADDRINUSE"]).toContain(code);
		} else {
			expect((answer as VmSession).proxy).toEndWith("@127.0.0.2:80");
			await (answer as VmSession).stop(new AbortController().signal);
		}
	});
});
