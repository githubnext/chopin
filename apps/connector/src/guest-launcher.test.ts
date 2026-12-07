import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GuestAgent, GuestChannelError, GuestLauncher, openVsock } from "./guest-channel";
import { serveLauncher, sshServer } from "./guest-launcher";
import { type Ended, MAX_LINE, type Offsets, type Stream, TAIL_BYTES } from "./guest-protocol";

const TMPFS_MAGIC = 0x01021994;
const linux = process.platform === "linux" && existsSync("/dev/shm")
	&& statfsSync("/dev/shm").type === TMPFS_MAGIC;

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/**
 * A launcher of its own on a unix socket, keeping credentials in a fresh root-only tmpfs folder, and
 * the launch ids it accepts in `accepted` (a fresh folder unless given, as one of a later boot is).
 */
function launcher(accepted = mkdtempSync(join(tmpdir(), "chopin-accepted-"))) {
	let root = mkdtempSync("/dev/shm/chopin-launcher-");
	let socket = join(root, "launcher.sock");
	let served = serveLauncher({ socket, root, accepted });
	cleanups.push(
		() => served.close(),
		() => rmSync(root, { recursive: true, force: true }),
		() => rmSync(accepted, { recursive: true, force: true }),
	);
	return { root, socket, accepted, close: () => served.close() };
}

async function channel(socketPath: string, options?: { timeoutMs?: number }) {
	let socket = connect(socketPath);
	await new Promise<void>((resolve, reject) =>
		socket.once("connect", resolve).once("error", reject)
	);
	let client = new GuestLauncher(socket, options);
	cleanups.push(() => client.close());
	return client;
}

/** Everything `launch` prints from `from` on, until its end, over `client`. */
function hear(client: GuestLauncher, launch: string, from: Offsets = { stdout: 0, stderr: 0 }) {
	let out: Record<Stream, Buffer[]> = { stdout: [], stderr: [] };
	let skips: Array<[Stream, number, number]> = [];
	let ended = new Promise<Ended>(resolve => {
		void client.attach(launch, from, {
			output: (stream, data) => out[stream].push(Buffer.from(data)),
			skipped: (stream, start, to) => skips.push([stream, start, to]),
			exit: resolve,
		});
	});
	return {
		ended,
		skips,
		text: (stream: Stream) => Buffer.concat(out[stream]).toString(),
		bytes: (stream: Stream) => Buffer.concat(out[stream]),
	};
}

const sh = (script: string) => ({
	argv: ["/bin/sh", "-c", script],
	env: { PATH: "/usr/bin:/bin" },
	cwd: "/",
});

describe.skipIf(!linux)("the guest launcher", () => {
	test("a launch's output reaches the host in order on each stream, and its end after every byte", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		expect(await client.hello()).toEqual({
			boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
			reseeds: expect.any(Boolean),
		});
		await client.start("one", sh("for i in 1 2 3; do echo out$i; echo err$i >&2; done; exit 3"));
		let heard = hear(client, "one");
		expect(await heard.ended).toEqual({ code: 3, signal: null });
		expect(heard.text("stdout")).toBe("out1\nout2\nout3\n");
		expect(heard.text("stderr")).toBe("err1\nerr2\nerr3\n");
	});

	test("a host that attaches again from the offsets it reached hears every byte once, and the process never noticed", async () => {
		let { socket } = launcher();
		let first = await channel(socket);
		let started = await first.start(
			"steady",
			sh("for i in $(seq 1 40); do echo line$i; sleep 0.01; done"),
		);
		let parts: Buffer[] = [];
		await first.attach("steady", { stdout: 0, stderr: 0 }, {
			output: (_stream, data) => parts.push(Buffer.from(data)),
			exit: () => {},
		});
		await Bun.sleep(120);
		let reached = first.offsets("steady")!;
		first.close();
		await Bun.sleep(100);
		let second = await channel(socket);
		let rest = hear(second, "steady", reached);
		expect(await rest.ended).toEqual({ code: 0, signal: null });
		let all = Buffer.concat([...parts, rest.bytes("stdout")]).toString();
		expect(all).toBe(Array.from({ length: 40 }, (_, i) => `line${i + 1}\n`).join(""));
		expect((await second.list()).map(launch => launch.pid)).toEqual([started.pid]);
	});

	test("starting a launch id again, on any channel, answers the launch already running", async () => {
		let { socket } = launcher();
		let one = await channel(socket);
		let two = await channel(socket);
		let spec = sh("echo started; sleep 30");
		let [a, b] = await Promise.all([one.start("same", spec), two.start("same", spec)]);
		let c = await (await channel(socket)).start("same", spec);
		expect(new Set([a.pid, b.pid, c.pid]).size).toBe(1);
		expect((await one.list()).length).toBe(1);
		await one.signal("same", "SIGKILL");
	});

	test("a launch id an earlier launcher of this boot accepted is never started again, even by a launcher that never ran it", async () => {
		let first = launcher();
		let one = await channel(first.socket);
		await one.start("once", sh("echo started; sleep 30"));
		await one.signal("once", "SIGKILL");
		// The launcher ends with its launch, as one systemd restarts; the next one has none of its memory.
		one.close();
		await first.close();
		let second = launcher(first.accepted);
		let two = await channel(second.socket);
		let again = await two.start("once", sh("echo again")).catch(error => error);
		expect(again.refusal).toBe("ended");
		expect(await two.list()).toEqual([]);
		// Another id starts as ever, and a program that couldn't start leaves its id free to try again,
		// in this launcher or the next.
		let other = await two.start("other", sh("true"));
		expect(other.pid).toBeGreaterThan(0);
		let missing = { argv: ["/no/such/program"], env: {}, cwd: "/" };
		expect((await two.start("retry", missing).catch(error => error)).refusal).toBe("spawn-failed");
		// So does one refused before any process existed: a cwd the system can't take.
		let unspawnable = { argv: ["/bin/true"], env: {}, cwd: "/\u0000" };
		expect((await two.start("refused", unspawnable).catch(error => error)).refusal).toBe(
			"spawn-failed",
		);
		expect((await two.start("refused", sh("true"))).pid).toBeGreaterThan(0);
		two.close();
		await second.close();
		let third = await channel(launcher(first.accepted).socket);
		expect((await third.start("retry", sh("true"))).pid).toBeGreaterThan(0);
		expect((await third.start("other", sh("true")).catch(error => error)).refusal).toBe("ended");
	});

	test("a launcher whose folder of accepted launch ids, or the boot's in it, isn't its own and closed to other accounts doesn't serve", () => {
		let folder = mkdtempSync("/dev/shm/chopin-launcher-");
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		let socket = join(folder, "launcher.sock");
		let real = mkdtempSync(join(tmpdir(), "chopin-accepted-"));
		cleanups.push(() => rmSync(real, { recursive: true, force: true }));
		let boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		// A link to a folder of its own, at the ledger or at its boot's folder.
		let link = join(folder, "accepted");
		symlinkSync(real, link);
		expect(() => serveLauncher({ socket, root: folder, accepted: link })).toThrow("isn't a folder");
		let ledger = join(folder, "ledger");
		mkdirSync(ledger, { mode: 0o700 });
		symlinkSync(real, join(ledger, boot));
		expect(() => serveLauncher({ socket, root: folder, accepted: ledger })).toThrow(
			"isn't a folder",
		);
		// One another account may change, at either.
		let open = join(folder, "open");
		mkdirSync(open);
		chmodSync(open, 0o777);
		expect(() => serveLauncher({ socket, root: folder, accepted: open })).toThrow("isn't a folder");
		let inner = join(folder, "inner");
		mkdirSync(join(inner, boot), { recursive: true, mode: 0o700 });
		chmodSync(inner, 0o700);
		chmodSync(join(inner, boot), 0o770);
		expect(() => serveLauncher({ socket, root: folder, accepted: inner })).toThrow(
			"isn't a folder",
		);
		expect(existsSync(socket)).toBe(false);
	});

	test("output the launcher no longer holds is reported lost, then the rest arrives", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let total = TAIL_BYTES + 100_000;
		await client.start("loud", sh(`head -c ${total} /dev/zero; sleep 0.2`));
		await Bun.sleep(150);
		let heard = hear(client, "loud");
		await heard.ended;
		expect(heard.skips).toEqual([["stdout", 0, total - TAIL_BYTES]]);
		expect(heard.bytes("stdout").length).toBe(TAIL_BYTES);
	});

	test("a launch's stdin gets every byte once and in order, whatever the host sends again", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let started = await client.start("cat", { ...sh("cat"), stdin: "pipe" });
		expect(started.input).toEqual({ written: 0, closed: false });
		let heard = hear(client, "cat");
		let bytes = (text: string) => new TextEncoder().encode(text);
		expect(await client.input("cat", 0, bytes("hello "))).toEqual({ written: 6, closed: false });
		// Sent again from an earlier offset: only what is new is written.
		expect(await client.input("cat", 3, bytes("lo wor"))).toEqual({ written: 9, closed: false });
		// Past what was written: nothing is written, and the answer says where to go on from.
		expect(await client.input("cat", 12, bytes("!"))).toEqual({ written: 9, closed: false });
		expect(await client.closeInput("cat", 12)).toEqual({ written: 9, closed: false });
		expect(await client.input("cat", 9, bytes("ld"))).toEqual({ written: 11, closed: false });
		expect(await client.closeInput("cat", 11)).toEqual({ written: 11, closed: true });
		expect(await client.closeInput("cat", 11)).toEqual({ written: 11, closed: true });
		expect(await heard.ended).toEqual({ code: 0, signal: null });
		expect(heard.text("stdout")).toBe("hello world");
		let late = await client.input("cat", 11, bytes("x")).catch(error => error);
		expect(late.refusal).toBe("no-input");
	});

	test("a launch started without stdin refuses input", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let started = await client.start("quiet", sh("sleep 0.2"));
		expect(started.input).toBeNull();
		let refused = await client.input("quiet", 0, new TextEncoder().encode("x")).catch(error =>
			error
		);
		expect(refused.refusal).toBe("no-input");
		await hear(client, "quiet").ended;
	});

	test("a write its process's stdin refuses closes the stdin, and none of its bytes count as written", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		await client.start("shut", { ...sh("exec 0<&-; echo shut; sleep 5"), stdin: "pipe" });
		let heard = hear(client, "shut");
		while (!heard.text("stdout")) await Bun.sleep(10);
		let refused = await client.input("shut", 0, new Uint8Array(64 * 1024)).catch(error => error);
		expect(refused.refusal).toBe("no-input");
		expect((await client.list())[0]!.input).toEqual({ written: 0, closed: true });
		expect(await client.closeInput("shut", 0)).toEqual({ written: 0, closed: true });
		await client.signal("shut", "SIGKILL");
		await heard.ended;
	});

	test("a write sent again is answered only after the one before it reached the pipe", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		await client.start("slow", { ...sh("sleep 0.5; wc -c"), stdin: "pipe" });
		let heard = hear(client, "slow");
		let piece = new Uint8Array(64 * 1024);
		let answered: string[] = [];
		let writes = [0, 1, 2, 3, 4].map(i =>
			client.input("slow", i * piece.length, piece).then(input => {
				answered.push(`write ${i}`);
				return input;
			})
		);
		let again = client.input("slow", 4 * piece.length, piece).then(input => {
			answered.push("again");
			return input;
		});
		expect(await again).toEqual({ written: 5 * piece.length, closed: false });
		await Promise.all(writes);
		expect(answered).toEqual(["write 0", "write 1", "write 2", "write 3", "write 4", "again"]);
		await client.closeInput("slow", 5 * piece.length);
		await heard.ended;
		expect(heard.text("stdout").trim()).toBe(String(5 * piece.length));
	});

	test("a signal reaches the launch's process group, and its end names the signal", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		await client.start("sleeper", sh("sleep 30 & wait"));
		let heard = hear(client, "sleeper");
		await client.signal("sleeper", "SIGTERM");
		expect(await heard.ended).toEqual({ code: null, signal: "SIGTERM" });
		await client.signal("sleeper", "SIGTERM");
	});

	test("a program that can't start is refused, and starting it again tries again", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let missing = { argv: ["/no/such/program"], env: {}, cwd: "/" };
		for (let attempt = 0; attempt < 2; attempt++) {
			let error = await client.start("missing", missing).catch(error => error);
			expect(error).toBeInstanceOf(GuestChannelError);
			expect(error.refusal).toBe("spawn-failed");
		}
		expect(await client.list()).toEqual([]);
	});

	test("a forget that comes while its launch is starting waits for the start, and refuses the launch it started", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let starting = client.start("raced", sh("exec sleep 30"));
		let forgot = client.forget("raced").catch(error => error);
		let started = await starting;
		expect((await forgot).refusal).toBe("running");
		expect((await client.list()).map(launch => launch.pid)).toEqual([started.pid]);
		await client.signal("raced", "SIGKILL");
		await hear(client, "raced").ended;
	});

	test("a forget refuses a start retried after a start that failed, so it never leaves a process behind", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		let failing = client.start("retried", { ...sh(""), argv: ["/no/such/program"] }).catch(error =>
			error
		);
		let retried = client.start("retried", sh("exec sleep 30")).catch(error => error);
		let forgot = await client.forget("retried").catch(error => error);
		let second = await retried;
		if (second.pid && second.pid > 1) process.kill(second.pid, "SIGKILL");
		expect(forgot).toBeUndefined();
		expect(second.refusal).toBe("ended");
		expect((await failing).refusal).toBe("spawn-failed");
		expect(await client.list()).toEqual([]);
	});

	test("a forget whose credential folder can't be read is refused, and goes through once it can", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		mkdirSync(join(root, "launches"), { mode: 0o700 });
		writeFileSync(join(root, "launches", "odd"), "not a folder");
		let refused = await client.forget("odd").catch(error => error);
		expect(refused.refusal).toBe("failed");
		expect(refused.message).toContain("Couldn't remove launch odd's credential folder: ENOTDIR");
		rmSync(join(root, "launches", "odd"));
		await client.forget("odd");
	});

	test("a running launch is not forgotten; an ended one is, with its output, and its id never starts or gets credentials again", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		await client.start("brief", sh("sleep 0.3"));
		expect((await client.forget("brief").catch(error => error)).refusal).toBe("running");
		await hear(client, "brief").ended;
		await client.forget("brief");
		expect(await client.list()).toEqual([]);
		let again = await client.attach("brief", { stdout: 0, stderr: 0 }, { output() {}, exit() {} })
			.catch(error => error);
		expect(again.refusal).toBe("unknown-launch");
		let late = await client.put("brief", "planner", new TextEncoder().encode("token")).catch(
			error => error,
		);
		expect(late.refusal).toBe("ended");
		let restarted = await client.start("brief", sh("sleep 0.3")).catch(error => error);
		expect(restarted.refusal).toBe("ended");
		expect(await client.list()).toEqual([]);
		expect(existsSync(join(root, "launches", "brief"))).toBe(false);
	});

	test("credentials are written whole into root-only folders on the tmpfs, and removed when the launch ends", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		await client.put("tokened", "planner", new TextEncoder().encode("first"));
		let file = join(root, "launches", "tokened", "planner");
		await client.start("tokened", sh(`cat ${file}; sleep 0.3; cat ${file}`));
		let heard = hear(client, "tokened");
		await Bun.sleep(100);
		await client.put("tokened", "planner", new TextEncoder().encode("second"));
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, "launches", "tokened")).mode & 0o777).toBe(0o700);
		expect(readFileSync(file, "utf8")).toBe("second");
		await heard.ended;
		expect(heard.text("stdout")).toBe("firstsecond");
		expect(existsSync(join(root, "launches", "tokened"))).toBe(false);
		let late = await client.put("tokened", "planner", new TextEncoder().encode("third")).catch(
			error => error,
		);
		expect(late.refusal).toBe("ended");
	});

	test("a credential file is overwritten with zeros before it is removed", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		await client.put("held", "planner", new TextEncoder().encode("secret-token"));
		let file = join(root, "launches", "held", "planner");
		// A reader that holds the file open sees what the launcher left in its pages.
		let held = await open(file, "r");
		cleanups.push(() => held.close());
		await client.start("held", sh("true"));
		await hear(client, "held").ended;
		let left = Buffer.alloc(12);
		await held.read(left, 0, 12, 0);
		expect([existsSync(file), left.equals(Buffer.alloc(12))]).toEqual([false, true]);
	});

	test("a running launch's credential file is removed at once, overwritten with zeros, and a second remove answers false", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		let folder = join(root, "launches", "revoked");
		let file = join(folder, "github");
		await client.put("revoked", "github", new TextEncoder().encode("secret-token"));
		await client.put("revoked", "kept", new TextEncoder().encode("other"));
		await client.start("revoked", sh("sleep 30"));
		let held = await open(file, "r");
		cleanups.push(() => held.close());
		expect(await client.remove("revoked", "github")).toBe(true);
		expect(readdirSync(folder)).toEqual(["kept"]);
		let left = Buffer.alloc(12);
		await held.read(left, 0, 12, 0);
		expect(left.equals(Buffer.alloc(12))).toBe(true);
		expect(await client.remove("revoked", "github")).toBe(false);
		expect(await client.remove("never-put", "github")).toBe(false);
		let outside = await client.remove("revoked", "../revoked").catch(error => error);
		expect(outside.refusal).toBe("bad-request");
		await client.signal("revoked", "SIGKILL");
		await hear(client, "revoked").ended;
	});

	test.skipIf(process.getuid?.() === 0)(
		"a remove that can't overwrite the file is refused, and the next remove finishes it",
		async () => {
			let { root, socket } = launcher();
			let client = await channel(socket);
			let folder = join(root, "launches", "stuck");
			await client.put("stuck", "github", new TextEncoder().encode("secret-token"));
			let held = await open(join(folder, "github"), "r");
			cleanups.push(() => held.close());
			chmodSync(join(folder, "github"), 0o400);
			let refused = await client.remove("stuck", "github").catch(error => error);
			expect(refused.refusal).toBe("failed");
			expect(refused.message).toContain(
				"Couldn't remove launch stuck's credential file github: EACCES",
			);
			chmodSync(join(folder, ".github.removed"), 0o600);
			expect(await client.remove("stuck", "github")).toBe(true);
			expect(readdirSync(folder)).toEqual([]);
			let left = Buffer.alloc(12);
			await held.read(left, 0, 12, 0);
			expect(left.equals(Buffer.alloc(12))).toBe(true);
		},
	);

	test("a remove finishes one an earlier remove left under the hidden name", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		let folder = join(root, "launches", "left");
		await client.put("left", "kept", new TextEncoder().encode("other"));
		writeFileSync(join(folder, ".github.removed"), "secret-token", { mode: 0o600 });
		let held = await open(join(folder, ".github.removed"), "r");
		cleanups.push(() => held.close());
		expect(await client.remove("left", "github")).toBe(true);
		expect(readdirSync(folder)).toEqual(["kept"]);
		let left = Buffer.alloc(12);
		await held.read(left, 0, 12, 0);
		expect(left.equals(Buffer.alloc(12))).toBe(true);
		expect(await client.remove("left", "github")).toBe(false);
	});

	test("a credential file put again is replaced whole: a reader of the old one reads it to its end, and the next open reads the new one", async () => {
		let { root, socket } = launcher();
		let client = await channel(socket);
		let file = join(root, "launches", "renewed", "github");
		await client.put("renewed", "github", new TextEncoder().encode("old-token"));
		await client.start("renewed", sh("sleep 30"));
		let held = await open(file, "r");
		cleanups.push(() => held.close());
		await client.put("renewed", "github", new TextEncoder().encode("new-token-longer"));
		let left = Buffer.alloc(32);
		let { bytesRead } = await held.read(left, 0, 32, 0);
		expect(left.subarray(0, bytesRead).toString()).toBe("old-token");
		expect(readFileSync(file, "utf8")).toBe("new-token-longer");
		await client.signal("renewed", "SIGKILL");
		await hear(client, "renewed").ended;
	});

	test("a credential is never written outside a tmpfs", async () => {
		let disk = process.cwd();
		if (statfsSync(disk).type === TMPFS_MAGIC) return;
		let socketFolder = mkdtempSync("/dev/shm/chopin-launcher-");
		cleanups.push(() => rmSync(socketFolder, { recursive: true, force: true }));
		let served = serveLauncher({
			socket: join(socketFolder, "launcher.sock"),
			root: disk,
			accepted: socketFolder,
		});
		cleanups.push(() => served.close());
		let client = await channel(join(socketFolder, "launcher.sock"));
		let error = await client.put("x", "planner", new TextEncoder().encode("secret")).catch(error =>
			error
		);
		expect(error.refusal).toBe("not-tmpfs");
		expect(existsSync(join(disk, "launches"))).toBe(false);
	});

	test("an identity whose hostname isn't one RFC 1123 label, or whose chain isn't an id, is refused", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		for (
			let [chain, hostname] of [["doc-1", "Planner_1"], ["doc-1", "-planner"], [
				"doc-1",
				"a".repeat(64),
			], ["../x", "planner"]]
		) {
			let error = await client.identity(chain!, hostname!).catch(error => error);
			expect([chain, hostname, error.refusal]).toEqual([chain, hostname, "bad-request"]);
		}
	});

	test("a host of another protocol version, or a malformed request, is refused and the channel stays open", async () => {
		let { socket } = launcher();
		let raw = connect(socket);
		let lines: string[] = [];
		raw.on("data", chunk => lines.push(...chunk.toString().split("\n").filter(Boolean)));
		raw.write(`${JSON.stringify({ id: 1, op: "hello", version: 2 })}\n`);
		raw.write(`${JSON.stringify({ id: 2, op: "put", launch: "../x", name: "a", data: "" })}\n`);
		raw.write(`${JSON.stringify({ id: 3, op: "hello", version: 1 })}\n`);
		await Bun.sleep(100);
		raw.destroy();
		let replies = lines.map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
		expect(replies.map(reply => [reply.id, reply.ok, reply.code])).toEqual([
			[1, false, "version"],
			[2, false, "bad-request"],
			[3, true, undefined],
		]);
	});
});

const base64 = (text: string) => Buffer.from(text).toString("base64");

test("identity restarts an SSH server in every state but stopped, even when its unit file is gone", () => {
	let cases: Array<[string, ReturnType<typeof sshServer>]> = [
		["LoadState=loaded\nActiveState=active\n", "restart"],
		["LoadState=loaded\nActiveState=activating\n", "restart"],
		["LoadState=loaded\nActiveState=deactivating\n", "restart"],
		["LoadState=loaded\nActiveState=reloading\n", "restart"],
		["LoadState=not-found\nActiveState=active\n", "restart"],
		["ActiveState=active\nLoadState=not-found\n", "restart"],
		["LoadState=loaded\nActiveState=inactive\n", "leave"],
		["LoadState=loaded\nActiveState=failed\n", "leave"],
		["LoadState=not-found\nActiveState=inactive\n", "leave"],
		["", "unknown"],
		["LoadState=loaded\n", "unknown"],
	];
	expect(cases.map(([shown]) => sshServer(shown))).toEqual(cases.map(([, what]) => what));
});

/** A stand-in guest on a unix socket that answers each connection with `serve`. */
function fakeGuest(serve: (socket: Socket) => void) {
	let folder = mkdtempSync(join(tmpdir(), "chopin-fake-guest-"));
	let path = join(folder, "guest.sock");
	let sockets = new Set<Socket>();
	let server: Server = createServer(socket => {
		sockets.add(socket);
		serve(socket);
	});
	server.listen(path);
	cleanups.push(
		() => {
			for (let socket of sockets) socket.destroy();
			return new Promise<void>(resolve => server.close(() => resolve()));
		},
		() => rmSync(folder, { recursive: true, force: true }),
	);
	return path;
}

describe.skipIf(!linux)("the guest launcher's attach", () => {
	test("answers the attach before the output it starts", async () => {
		let { socket } = launcher();
		let client = await channel(socket);
		await client.start("said", sh("echo hello"));
		await hear(client, "said").ended;
		let raw = connect(socket);
		cleanups.push(() => raw.destroy());
		let lines: string[] = [];
		raw.on("data", chunk => lines.push(...chunk.toString().split("\n").filter(Boolean)));
		raw.write(
			`${
				JSON.stringify({ id: 1, op: "attach", launch: "said", from: { stdout: 0, stderr: 0 } })
			}\n`,
		);
		await Bun.sleep(100);
		expect(
			lines.map(line => JSON.parse(line)).map(message => message.event ?? `reply ${message.id}`),
		).toEqual([
			"reply 1",
			"output",
			"exit",
		]);
	});
});

describe.skipIf(process.platform === "win32")("the host's channel to a guest", () => {
	test("a vsock CONNECT answered OK gives a stream that starts with the guest's first byte", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				expect(chunk.toString()).toBe("CONNECT 1002\n");
				socket.write("OK 1073741824\nhello");
			});
		});
		let stream = await openVsock(path, 1002);
		let first = await new Promise<string>(resolve =>
			stream.once("data", chunk => resolve(chunk.toString())).resume()
		);
		stream.destroy();
		expect(first).toBe("hello");
	});

	test("a vsock port nothing listens on, or a wrong answer, fails with a code to branch on", async () => {
		let closing = fakeGuest(socket => socket.once("data", () => socket.end()));
		expect((await openVsock(closing, 1002).catch(error => error)).code).toBe("unreachable");
		let wrong = fakeGuest(socket => socket.once("data", () => socket.write("NO\n")));
		expect((await openVsock(wrong, 1002).catch(error => error)).code).toBe("protocol");
		let silent = fakeGuest(() => {});
		expect((await openVsock(silent, 1002, { timeoutMs: 50 }).catch(error => error)).code).toBe(
			"timeout",
		);
	});

	async function hostile(reply: (socket: Socket) => void, options?: { timeoutMs?: number }) {
		let path = fakeGuest(socket => socket.once("data", () => reply(socket)));
		let socket = connect(path);
		await new Promise(resolve => socket.once("connect", resolve));
		let client = new GuestLauncher(socket, options);
		cleanups.push(() => client.close());
		let error = await client.list().catch(error => error);
		return { error, closed: await client.closed };
	}

	test("a guest that sends a line past the limit, or one that isn't JSON, ends the channel without a crash", async () => {
		let long = await hostile(socket => socket.write(Buffer.alloc(MAX_LINE + 2, 0x61)));
		expect([long.error.code, long.closed.code]).toEqual(["protocol", "protocol"]);
		let garbage = await hostile(socket => socket.write("{not json\n"));
		expect([garbage.error.code, garbage.closed.code]).toEqual(["protocol", "protocol"]);
	});

	test("a guest that never answers fails the request at its deadline and ends the channel", async () => {
		let { error, closed } = await hostile(() => {}, { timeoutMs: 50 });
		expect([error.code, closed.code]).toEqual(["timeout", "timeout"]);
	});

	test("output that repeats bytes is cut to what is new; output that jumps ahead ends the channel", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				let { id } = JSON.parse(chunk.toString());
				let send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
				send({
					id,
					ok: true,
					launch: { launch: "x", pid: 7, ended: null, written: { stdout: 6, stderr: 0 } },
				});
				send({ event: "output", launch: "x", stream: "stdout", offset: 0, data: base64("abc") });
				send({ event: "output", launch: "x", stream: "stdout", offset: 1, data: base64("bcd") });
				send({ event: "output", launch: "x", stream: "stdout", offset: 9, data: base64("z") });
			});
		});
		let socket = connect(path);
		await new Promise(resolve => socket.once("connect", resolve));
		let client = new GuestLauncher(socket);
		cleanups.push(() => client.close());
		let heard: string[] = [];
		await client.attach("x", { stdout: 0, stderr: 0 }, {
			output: (_s, data) => heard.push(data.toString()),
			exit() {},
		});
		expect((await client.closed).code).toBe("protocol");
		expect(heard).toEqual(["abc", "d"]);
	});

	test("a reply that doesn't answer the request it carries the id of ends the channel", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				let { id } = JSON.parse(chunk.toString());
				socket.write(`${JSON.stringify({ id, ok: true })}\n`);
			});
		});
		let socket = connect(path);
		await new Promise(resolve => socket.once("connect", resolve));
		let client = new GuestLauncher(socket);
		cleanups.push(() => client.close());
		let error = await client.start("x", sh("true")).catch(error => error);
		expect([error.code, (await client.closed).code]).toEqual(["protocol", "protocol"]);
	});

	test("a refused attach leaves a later attach to the same launch hearing its output", async () => {
		let path = fakeGuest(socket => {
			let held = "";
			let ids: number[] = [];
			socket.on("data", chunk => {
				held += chunk.toString();
				let lines = held.split("\n");
				held = lines.pop()!;
				for (let line of lines) ids.push(JSON.parse(line).id);
				if (ids.length < 2) return;
				let send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
				let [first, second] = ids;
				send({
					id: second,
					ok: true,
					launch: { launch: "x", pid: 7, ended: null, written: { stdout: 2, stderr: 0 } },
				});
				send({ event: "output", launch: "x", stream: "stdout", offset: 0, data: base64("ab") });
				send({ id: first, ok: false, code: "unknown-launch", message: "gone" });
				setTimeout(
					() =>
						send({ event: "output", launch: "x", stream: "stdout", offset: 2, data: base64("cd") }),
					20,
				);
			});
		});
		let socket = connect(path);
		await new Promise(resolve => socket.once("connect", resolve));
		let client = new GuestLauncher(socket);
		cleanups.push(() => client.close());
		let first: string[] = [];
		let second: string[] = [];
		let older = client.attach("x", { stdout: 0, stderr: 0 }, {
			output: (_s, data) => first.push(data.toString()),
			exit() {},
		});
		await client.attach("x", { stdout: 0, stderr: 0 }, {
			output: (_s, data) => second.push(data.toString()),
			exit() {},
		});
		expect((await older.catch(error => error)).refusal).toBe("unknown-launch");
		await Bun.sleep(50);
		expect([first, second]).toEqual([[], ["ab", "cd"]]);
	});

	test("the resync's answer is taken after a frame an earlier client left half written", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				let { arguments: { id } } = JSON.parse(chunk.toString("latin1").replace(/^\xff/, ""));
				let half = Buffer.concat([Buffer.from([0xff]), Buffer.from('{"return": 17, "pa')]);
				let answer = Buffer.concat([Buffer.from([0xff]), Buffer.from(`{"return": ${id}}\n`)]);
				socket.write(Buffer.concat([half, answer]));
				socket.on("data", () => socket.write('{"return": {}}\n'));
			});
		});
		let agent = await GuestAgent.open(await openRaw(path), { timeoutMs: 500 });
		cleanups.push(() => agent.close());
		expect(await agent.execute("guest-ping")).toEqual({});
	});

	test("two attaches to one launch each hear the output their own answer starts", async () => {
		let path = fakeGuest(socket => {
			let held = "";
			let ids: number[] = [];
			socket.on("data", chunk => {
				held += chunk.toString();
				let lines = held.split("\n");
				held = lines.pop()!;
				for (let line of lines) ids.push(JSON.parse(line).id);
				if (ids.length < 2) return;
				let send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
				let state = { launch: "x", pid: 7, ended: null, written: { stdout: 10, stderr: 0 } };
				let output = (offset: number, text: string) =>
					send({ event: "output", launch: "x", stream: "stdout", offset, data: base64(text) });
				send({ id: ids[0], ok: true, launch: state });
				output(5, "fghij");
				send({ id: ids[1], ok: true, launch: state });
				output(0, "abcdefghij");
			});
		});
		let socket = connect(path);
		await new Promise(resolve => socket.once("connect", resolve));
		let client = new GuestLauncher(socket);
		cleanups.push(() => client.close());
		let first: string[] = [];
		let second: string[] = [];
		await Promise.all([
			client.attach("x", { stdout: 5, stderr: 0 }, {
				output: (_s, data) => first.push(data.toString()),
				exit() {},
			}),
			client.attach("x", { stdout: 0, stderr: 0 }, {
				output: (_s, data) => second.push(data.toString()),
				exit() {},
			}),
		]);
		await Bun.sleep(50);
		expect([first, second, client.offsets("x")]).toEqual([["fghij"], ["abcdefghij"], {
			stdout: 10,
			stderr: 0,
		}]);
	});

	test("an answer to the resync longer than any agent line is not taken", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				let { arguments: { id } } = JSON.parse(chunk.toString("latin1").replace(/^\xff/, ""));
				let padded = JSON.stringify({ return: id, pad: "x".repeat(70 * 1024) });
				socket.write(Buffer.concat([Buffer.from([0xff]), Buffer.from(`${padded}\n`)]));
			});
		});
		let error = await GuestAgent.open(await openRaw(path), { timeoutMs: 200 }).catch(error =>
			error
		);
		expect(error.code).toBe("timeout");
	});

	test("the guest agent is resynchronised past what an earlier client left, then runs commands in order", async () => {
		let path = fakeGuest(socket => {
			let held = "";
			socket.on("data", chunk => {
				held += chunk.toString("latin1");
				let lines = held.split("\n");
				held = lines.pop()!;
				for (let line of lines) {
					let command = JSON.parse(line.replace(/^\xff/, ""));
					if (command.execute === "guest-sync-delimited") {
						socket.write('{"return": 1}\n{"error": {"desc": "old"}}\n');
						socket.write(
							Buffer.concat([
								Buffer.from([0xff]),
								Buffer.from(`{"return": ${command.arguments.id}}\n`),
							]),
						);
					} else if (command.execute === "guest-ping") {
						socket.write('{"return": {}}\n');
					} else {
						socket.write('{"error": {"class": "CommandNotFound", "desc": "not allowed"}}\n');
					}
				}
			});
		});
		let agent = await GuestAgent.open(await openRaw(path));
		cleanups.push(() => agent.close());
		expect(await agent.execute("guest-ping")).toEqual({});
		let refused = await agent.execute("guest-exec", { path: "/bin/true" }).then(
			() => undefined,
			(error: GuestChannelError) => error,
		);
		expect([refused?.code, refused?.message]).toEqual([
			"refused",
			"The guest agent refused guest-exec: not allowed",
		]);
		expect(await agent.execute("guest-ping")).toEqual({});
	});

	test("the guest agent is found past a burst of console output larger than any answer", async () => {
		let path = fakeGuest(socket => {
			socket.once("data", chunk => {
				let { arguments: { id } } = JSON.parse(chunk.toString("latin1").replace(/^\xff/, ""));
				let console = Buffer.alloc(200 * 1024, "boot log line\n");
				let stale = Buffer.concat([Buffer.from([0xff]), Buffer.from('{"return": 1}\n')]);
				socket.write(Buffer.concat([console, stale, console]));
				setTimeout(() => {
					socket.write(Buffer.concat([Buffer.from([0xff]), Buffer.from(`{"return": ${id}}\n`)]));
					socket.on("data", () => socket.write('{"return": {}}\n'));
				}, 20);
			});
		});
		let agent = await GuestAgent.open(await openRaw(path));
		cleanups.push(() => agent.close());
		expect(await agent.execute("guest-ping")).toEqual({});
	});

	test("a guest agent that never answers fails at the deadline", async () => {
		let path = fakeGuest(() => {});
		let error = await GuestAgent.open(await openRaw(path), { timeoutMs: 50 }).catch(error => error);
		expect(error.code).toBe("timeout");
	});
});

async function openRaw(path: string) {
	let socket = connect(path);
	await new Promise(resolve => socket.once("connect", resolve));
	return socket;
}
