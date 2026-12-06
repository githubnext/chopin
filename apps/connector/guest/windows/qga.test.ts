import type { Socket } from "bun";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** qga.py, the host side of the QEMU guest agent in a Windows guest, run against a fake agent on a Unix socket. */
let scratch = await mkdtemp(join(tmpdir(), "chopin-qga-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

let script = join(import.meta.dir, "qga.py");
let python = Bun.which("python3");
let sockets = 0;

type Request = { execute: string; arguments?: Record<string, unknown>; id?: number };

/**
 * A fake agent on a fresh socket. `connected` writes what the guest left buffered before the client asked anything;
 * `answer` returns the bytes to write for each request (null for none). It records every byte it received.
 */
function agent(options: {
	connected?: () => string;
	answer: (request: Request) => string | null;
	closeAfter?: (request: Request) => number | undefined;
}) {
	let path = join(scratch, `agent-${sockets++}.sock`);
	let received: number[] = [];
	let requests: Request[] = [];
	let closedAt = 0;
	let server = Bun.listen<{ pending: string; out: Buffer }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { pending: "", out: Buffer.alloc(0) };
				if (options.connected) send(socket, options.connected());
			},
			drain(socket) {
				send(socket, "");
			},
			data(socket, chunk) {
				received.push(...chunk);
				socket.data.pending += Buffer.from(chunk).toString("latin1");
				let lines = socket.data.pending.split("\n");
				socket.data.pending = lines.pop() ?? "";
				for (let line of lines) {
					let request = JSON.parse(line.replace(/^\xff/, "")) as Request;
					requests.push(request);
					let reply = options.answer(request);
					if (reply !== null) send(socket, reply);
					let delay = options.closeAfter?.(request);
					if (delay !== undefined) {
						setTimeout(() => {
							closedAt = Date.now();
							socket.end();
						}, delay);
					}
				}
			},
		},
	});
	return { path, received, requests, closedAt: () => closedAt, stop: () => server.stop(true) };
}

/** Writes text (latin1) to the socket, keeping what the socket doesn't take yet for its next drain. */
function send(socket: Socket<{ pending: string; out: Buffer }>, text: string) {
	let out = Buffer.concat([socket.data.out, Buffer.from(text, "latin1")]);
	let written = out.length > 0 ? socket.write(out) : 0;
	socket.data.out = out.subarray(Math.max(written, 0));
}

/** The agent's answer to a resync: 0xFF, then the reply that carries the request's id. */
function synced(request: Request) {
	return `\xff${JSON.stringify({ return: request.arguments?.id })}\n`;
}

async function qga(...args: string[]) {
	let child = Bun.spawn([python!, script, ...args], { stdout: "pipe", stderr: "pipe" });
	let [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code, exitedAt: Date.now() };
}

describe.skipIf(process.platform === "win32" || !python)("qga.py", () => {
	test("a reply the guest wrote for an earlier client is never taken as this client's", async () => {
		let fake = agent({
			// What a client that died mid-save left behind: its freeze's answer and an answer to another id.
			connected: () => `{"return": 2}\n{"return": {"version": "stale"}, "id": 1}\n`,
			answer: (request) => {
				if (request.execute === "guest-sync-delimited") return `{"return": 7}\n${synced(request)}`;
				return `{"return": {"version": "stale"}, "id": 1}\n${
					JSON.stringify({ return: { version: "10.1" }, id: request.id })
				}\n`;
			},
		});
		let result = await qga(fake.path, "call", "guest-info");
		fake.stop();
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ version: "10.1" });
	});

	test("every connection starts with 0xFF and a resync under a new id", async () => {
		let fake = agent({
			answer: (request) =>
				request.execute === "guest-sync-delimited"
					? synced(request)
					: `${JSON.stringify({ return: {}, id: request.id })}\n`,
		});
		await qga(fake.path, "call", "guest-ping");
		await qga(fake.path, "call", "guest-ping");
		fake.stop();
		expect(fake.received[0]).toBe(0xff);
		let syncs = fake.requests.filter((request) => request.execute === "guest-sync-delimited");
		expect(syncs).toHaveLength(2);
		expect(syncs[0]?.arguments?.id).not.toBe(syncs[1]?.arguments?.id);
	});

	test("a request over 2 KiB is refused before it is sent", async () => {
		let fake = agent({
			answer: (request) => (request.execute === "guest-sync-delimited" ? synced(request) : null),
		});
		let result = await qga(
			fake.path,
			"call",
			"guest-exec",
			JSON.stringify({ path: "cmd.exe", arg: ["x".repeat(3000)] }),
		);
		fake.stop();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("send at most 2048");
		expect(fake.requests.map((request) => request.execute)).toEqual(["guest-sync-delimited"]);
	});

	test("an error from the agent exits 1 with the agent's description", async () => {
		let fake = agent({
			answer: (request) =>
				request.execute === "guest-sync-delimited"
					? synced(request)
					: `${
						JSON.stringify({
							error: {
								class: "GenericError",
								desc: "The command guest-file-open has been disabled",
							},
							id: request.id,
						})
					}\n`,
		});
		let result = await qga(
			fake.path,
			"call",
			"guest-file-open",
			'{"path":"C:\\\\Windows\\\\win.ini"}',
		);
		fake.stop();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("guest-file-open has been disabled");
	});

	test("shutdown stays connected until the virtual machine closes the socket", async () => {
		let fake = agent({
			answer: (request) => (request.execute === "guest-sync-delimited" ? synced(request) : null),
			closeAfter: (request) => (request.execute === "guest-shutdown" ? 300 : undefined),
		});
		let result = await qga(fake.path, "shutdown");
		fake.stop();
		expect(result.code).toBe(0);
		expect(fake.requests.map((request) => request.execute)).toEqual([
			"guest-sync-delimited",
			"guest-shutdown",
		]);
		expect(fake.closedAt()).toBeGreaterThan(0);
		expect(result.exitedAt).toBeGreaterThanOrEqual(fake.closedAt());
	});

	test("a program the agent runs that exits other than 0 makes exec exit 1 and name the code", async () => {
		let fake = agent({
			answer: (request) => {
				if (request.execute === "guest-sync-delimited") return synced(request);
				if (request.execute === "guest-exec") {
					return `${JSON.stringify({ return: { pid: 42 }, id: request.id })}\n`;
				}
				let status = {
					exited: true,
					exitcode: 2,
					"out-data": Buffer.from("refused\n").toString("base64"),
				};
				return `${JSON.stringify({ return: status, id: request.id })}\n`;
			},
		});
		let result = await qga(fake.path, "exec", "powershell.exe", "-File", "identity.ps1");
		fake.stop();
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("refused\n");
		expect(result.stderr).toContain("powershell.exe exited 2");
	});

	test("text from the guest reaches the host's terminal with its control characters escaped", async () => {
		let fake = agent({
			answer: (request) => {
				if (request.execute === "guest-sync-delimited") return synced(request);
				if (request.execute === "guest-exec") {
					return `${JSON.stringify({ return: { pid: 7 }, id: request.id })}\n`;
				}
				let output = Buffer.from("line one\r\n\x1b[2Jcleared\x07\n").toString("base64");
				return `${
					JSON.stringify({
						return: { exited: true, exitcode: 0, "out-data": output },
						id: request.id,
					})
				}\n`;
			},
		});
		let result = await qga(fake.path, "exec", "cmd.exe");
		fake.stop();
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("line one\n\\x1b[2Jcleared\\x07\n");
	});

	test("an agent error's text is escaped too", async () => {
		let fake = agent({
			answer: (request) =>
				request.execute === "guest-sync-delimited"
					? synced(request)
					: `${
						JSON.stringify({
							error: { class: "GenericError", desc: "bad\x1b]0;title\x07" },
							id: request.id,
						})
					}\n`,
		});
		let result = await qga(fake.path, "call", "guest-ping");
		fake.stop();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("bad\\x1b]0;title\\x07");
		expect(result.stderr).not.toContain("\x1b");
	});

	test("a reply line over 1 MiB is refused even when its newline arrives with it", async () => {
		let fake = agent({
			answer: (request) =>
				request.execute === "guest-sync-delimited"
					? synced(request)
					: `${JSON.stringify({ return: "x".repeat(2 * 1024 * 1024), id: request.id })}\n`,
		});
		let result = await qga(fake.path, "call", "guest-ping");
		fake.stop();
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("longer than 1 MiB");
	});

	test("waiting for an agent that never answers exits 2", async () => {
		let fake = agent({ answer: () => null });
		let result = await qga(fake.path, "wait", "3");
		fake.stop();
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("didn't answer within 3");
	});
});
