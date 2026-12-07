import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuestLauncher } from "./guest-channel";
import { startForwarder } from "./guest-forwarder";
import { serveLauncher } from "./guest-launcher";
import { windowsBootId, windowsPlatform } from "./guest-launcher-windows";
import type { Ended, Offsets, Stream } from "./guest-protocol";
import { LAUNCH_LINE } from "./sandbox-proxy";
import { signalProcessGroup } from "./processes";
import { HelperRefused, type SessionHelper } from "./windows-helper";
import { PipeSquatted } from "./windows-credential-pipe";
import type { FolderAccess } from "./windows-sandbox";
import {
	type AgentUser,
	appIdFor,
	sandboxIdOf,
	type Session,
	type WindowsSessions,
} from "./windows-session";

type Log = string[];

type Failing = { step?: "provision" | "start"; stops?: number };

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/**
 * Stand-in MXC sessions that log each step. A session's program runs here, in a process group of its
 * own, which its session's stop ends. `fail` names a step that fails once, and how many stops fail.
 */
function fakeSessions(log: Log, fail: Failing = {}, slow?: { until: Promise<void> }) {
	let made = 0;
	let running = new Map<string, ChildProcess>();
	return {
		appId: "chopin-0123abcd",
		async provision() {
			await slow?.until;
			if (fail.step === "provision") {
				fail.step = undefined;
				throw new Error("Windows couldn't create the agent's session.");
			}
			made++;
			let session: Session = {
				id: String(made),
				sandboxId: `iso:${made}`,
				agentUserName: `A${made}`,
				agentUserSid: `S-1-5-21-1-2-3-${1000 + made}`,
			};
			log.push(`provision ${session.agentUserName}`);
			return session;
		},
		async start(session: Session) {
			log.push(`start ${session.agentUserName}`);
			if (fail.step === "start") {
				fail.step = undefined;
				throw new Error("Windows couldn't start the agent's session.");
			}
		},
		exec(
			session: Session,
			launch: {
				command: string[];
				cwd: string;
				env: Record<string, string | undefined>;
				stdin: "pipe" | "ignore";
			},
		) {
			log.push(`exec ${session.agentUserName} in ${launch.cwd}: ${launch.command.join(" ")}`);
			let child = spawn(launch.command[0]!, launch.command.slice(1), {
				cwd: "/",
				env: launch.env as Record<string, string>,
				stdio: [launch.stdin, "pipe", "pipe"],
				detached: true,
			});
			running.set(session.agentUserName, child);
			return child;
		},
		async end(session: Session, stopped?: () => Promise<void>) {
			log.push(`stop ${session.agentUserName}`);
			if (fail.stops) {
				fail.stops--;
				throw new Error("Windows couldn't stop the agent's session.");
			}
			let child = running.get(session.agentUserName);
			try {
				signalProcessGroup(child?.pid, "SIGKILL");
			} catch { /* It ended already. */ }
			await stopped?.();
			// Windows takes a moment to delete the account.
			await new Promise(resolve => setTimeout(resolve, 20));
			log.push(`deprovision ${session.agentUserName}`);
		},
	} as unknown as WindowsSessions;
}

/** A stand-in session helper that logs, and keeps each relay secret it is given by account. */
/** What the stand-in helper says of ending launches with their launcher. */
type Watch = { status: boolean; echo: boolean; session?: number };

function fakeHelper(
	log: Log,
	secrets: Map<string, string>,
	watch: Watch = { status: false, echo: false },
): SessionHelper {
	return {
		async endsWithOwner() {
			return watch.status;
		},
		async join(request) {
			log.push(`join ${request.agentUserName} ${request.group}`);
			// As the helper does: only a Planner group of the same Chopin.
			let app = request.appId.match(/^chopin-([0-9a-f]{8})$/)?.[1];
			if (!app || !new RegExp(`^chopin-${app}-[0-9a-f]{16}$`).test(request.group)) {
				throw new HelperRefused("malformed", "group isn't one of this Chopin's Planner groups.");
			}
			return "S-1-5-21-1-2-3-9000";
		},
		async attach(request) {
			// A helper from before `endWithOwner` refuses the field, as it refuses any it doesn't know.
			if (request.endWithOwner && !watch.status) {
				throw new HelperRefused("malformed", "endWithOwner isn't a field of attach.");
			}
			log.push(
				`attach ${request.agentUserName} to ${request.proxyPort}${
					request.endWithOwner ? " ending with its owner" : ""
				}`,
			);
			secrets.set(request.agentUserName, request.secret);
			return {
				compartment: 2,
				...request.endWithOwner && watch.echo ? { endsWithOwner: true } : {},
				...watch.session === undefined ? {} : { sessionId: watch.session },
			};
		},
		async detach(agentUserName) {
			log.push(`detach ${agentUserName}`);
		},
		async sweep() {
			log.push("sweep networks");
			return [];
		},
		async ended() {
			return new Map();
		},
		async pool() {
			return { memoryUsed: 0, launches: 0, sharedBudget: false };
		},
		async drop() {},
		async status() {
			return "test";
		},
		async probe() {},
	};
}

/** Stand-in credential pipes that log what is done to them, without the value. */
/**
 * Pipes made, changed and closed as the launcher's thread does, each logged once made; `slow`
 * holds each making or change until the test lets it go, as a busy thread would.
 */
function fakePipes(
	log: Log,
	squatted?: () => boolean,
	slow?: { until: Promise<void> },
	stuck: Array<() => void> = [],
) {
	let made = async (line: string) => {
		await slow?.until;
		log.push(line);
	};
	return {
		async serve(pipe: { name: string; reader: string; value: Buffer; stuck?: () => void }) {
			if (pipe.stuck) stuck.push(pipe.stuck);
			if (squatted?.()) throw new PipeSquatted(`The pipe ${pipe.name} was already there (5).`);
			let short = pipe.name.slice(0, 13);
			await made(`pipe for ${pipe.reader} holds ${pipe.value.length} bytes`);
			return {
				path: `\\\\.\\pipe\\${pipe.name}`,
				set: (value: Buffer) => made(`pipe ${short} holds ${value.length} bytes`),
				session: (session: number) => made(`pipe ${short} serves session ${session}`),
				close: () => made(`pipe ${short} closed`),
			};
		},
	};
}

/** `text`'s bytes, as a credential's. */
const data = (text: string) => new TextEncoder().encode(text);

function fakeFolders(log: Log): FolderAccess {
	return {
		async own() {},
		async lend(folder, sid, mode) {
			log.push(`lend ${folder} to ${sid} to ${mode}`);
		},
		async take() {},
		async show() {
			return true;
		},
	};
}

/** A stand-in for the host's proxy for a slot: it records what each connection brings. */
async function hostProxy() {
	let received: Buffer[] = [];
	let sockets: Socket[] = [];
	let server: Server = createServer(socket => {
		sockets.push(socket);
		socket.on("data", (chunk: Buffer) => received.push(chunk));
		socket.on("error", () => {});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		for (let socket of sockets) socket.destroy();
		return new Promise(resolve => server.close(resolve));
	});
	return {
		address: { host: "127.0.0.1", port: (server.address() as { port: number }).port },
		text: () => Buffer.concat(received).toString("latin1"),
	};
}

/**
 * A Windows guest's launcher on a unix socket, every Windows part of it a stand-in that logs, its
 * accepted launch ids in `accepted`, and a channel to it.
 */
async function windowsLauncher(
	log: Log,
	options: {
		accepted?: string;
		fail?: Failing;
		/** Windows' record of the launcher's accounts, which the sweep reads; none unless said. */
		agentUsers?: () => Promise<AgentUser[]>;
		/** Whether `wxc-exec` refuses to deprovision a session, as the sweep asks it to. */
		refuseDeprovision?: () => boolean;
		/** The launcher's state folder, where a session an earlier launcher left is recorded. */
		state?: string;
		retryEndMs?: number;
		/** The launches' group, where not the guest's own. */
		group?: string;
		watch?: Watch;
		/** A pipe name that is already taken, as a squatter's would be. */
		squatted?: () => boolean;
		/** Holds each pipe's making or change until it settles (see `fakePipes`). */
		slow?: { until: Promise<void> };
		/** Holds each session's making until it settles. */
		slowProvision?: { until: Promise<void> };
	} = {},
) {
	let folder = mkdtempSync(join(tmpdir(), "chopin-windows-launcher-"));
	let accepted = options.accepted ?? join(folder, "accepted");
	let forwarder = await startForwarder();
	let secrets = new Map<string, string>();
	/** What each credential pipe made says to its maker should it get stuck. */
	let stuck: Array<() => void> = [];
	let socket = join(folder, "launcher.sock");
	let served = serveLauncher({
		socket,
		accepted,
		log: line => log.push(`log: ${line}`),
		platform: windowsPlatform({
			state: options.state ?? join(folder, "state"),
			wxcExec: "wxc-exec.exe",
			helper: fakeHelper(log, secrets, options.watch),
			pipes: fakePipes(log, options.squatted, options.slow, stuck),
			launcherSid: "S-1-5-21-1-2-3-500",
			forwarder,
			folders: fakeFolders(log),
			sessions: fakeSessions(log, options.fail, options.slowProvision),
			agentUsers: options.agentUsers ?? (async () => (log.push("sweep sessions"), [])),
			run: async args => {
				let operation = args[args.indexOf("--operation") + 1]!;
				log.push(`wxc ${operation}`);
				return operation === "deprovision" && options.refuseDeprovision?.()
					? {
						code: 1,
						stdout: JSON.stringify({ error: { code: "backend_error", message: "busy" } }),
						stderr: "",
					}
					: { code: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
			},
			...options.retryEndMs ? { retryEndMs: options.retryEndMs } : {},
			...options.group ? { group: options.group } : {},
			boot: () => "7",
			ledger: path => mkdirSync(path, { recursive: true, mode: 0o700 }),
		}),
	});
	cleanups.push(
		() => rmSync(folder, { recursive: true, force: true }),
		() => forwarder.close(),
		() => served.close(),
	);
	let client = await channel(socket);
	return { client, forwarder, secrets, folder, accepted, stuck, close: () => served.close() };
}

async function channel(path: string) {
	let socket = connect(path);
	await new Promise<void>((resolve, reject) =>
		socket.once("connect", resolve).once("error", reject)
	);
	let client = new GuestLauncher(socket);
	cleanups.push(() => client.close());
	return client;
}

/** Everything `launch` prints, until its end, over `client`. */
function hear(client: GuestLauncher, launch: string, from: Offsets = { stdout: 0, stderr: 0 }) {
	let out: Record<Stream, Buffer[]> = { stdout: [], stderr: [] };
	let ended = new Promise<Ended>(resolve => {
		void client.attach(launch, from, {
			output: (stream, data) => out[stream].push(Buffer.from(data)),
			exit: resolve,
		});
	});
	return { ended, text: (stream: Stream) => Buffer.concat(out[stream]).toString() };
}

/** A connection the session helper's relay opens for a launch, opening with `line`. */
async function relayed(port: number, line: string, then = "") {
	let socket = connect({ host: "127.0.0.1", port });
	socket.on("error", () => {});
	cleanups.push(() => socket.destroy());
	let closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
	await new Promise<void>(resolve => socket.once("connect", () => resolve()));
	socket.write(`${line}${then}`);
	return { socket, closed };
}

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));

const sh = (script: string, extra: Record<string, unknown> = {}) => ({
	argv: ["/bin/sh", "-c", script],
	env: { PATH: "/usr/bin:/bin" },
	cwd: "C:\\chopin-work\\shop",
	...extra,
});

describe.skipIf(process.platform === "win32")("a Windows guest's launcher", () => {
	test("a launch runs in a session of its own that joins the work group before it signs in, reaches only its host's proxy, and goes once it ends and is forgotten", async () => {
		let log: Log = [];
		let host = await hostProxy();
		// A session helper that ends launches with their launcher, as one from #1721 on does.
		let { client, forwarder, secrets } = await windowsLauncher(log, {
			watch: { status: true, echo: true },
		});
		await client.start(
			"planner-1",
			sh("echo hello; read line; echo got $line", {
				stdin: "pipe",
				proxy: host.address,
			}),
		);
		let heard = hear(client, "planner-1");
		// What the helper's relay opens the launch's connections with reaches its proxy, line dropped.
		let secret = secrets.get("A1")!;
		await relayed(forwarder.port, `${LAUNCH_LINE}${secret}\n`, "CONNECT a:443 HTTP/1.1\r\n\r\n");
		await settle();
		expect(host.text()).toBe("CONNECT a:443 HTTP/1.1\r\n\r\n");
		await client.input("planner-1", 0, new TextEncoder().encode("yes\n"));
		expect(await heard.ended).toEqual({ code: 0, signal: null });
		expect(heard.text("stdout")).toBe("hello\ngot yes\n");
		await client.forget("planner-1");
		expect(log.filter(line => !line.startsWith("log: "))).toEqual([
			"sweep sessions",
			"sweep networks",
			"provision A1",
			"join A1 chopin-0123abcd-0000000000000000",
			"lend C:\\chopin-work to S-1-5-21-1-2-3-9000 to change",
			"start A1",
			`attach A1 to ${forwarder.port} ending with its owner`,
			"exec A1 in C:\\chopin-work\\shop: /bin/sh -c echo hello; read line; echo got $line",
			"stop A1",
			"detach A1",
			"deprovision A1",
		]);
		// Its relay secret ended with it.
		let late = await relayed(forwarder.port, `${LAUNCH_LINE}${secret}\n`, "GET");
		await late.closed;
		expect(host.text()).toBe("CONNECT a:443 HTTP/1.1\r\n\r\n");
		// The next launch joins the group too; the work folder was given to it once.
		log.length = 0;
		await client.start("build-2", sh("true"));
		await hear(client, "build-2").ended;
		expect(log.filter(line => line.startsWith("join ") || line.startsWith("lend "))).toEqual([
			"join A2 chopin-0123abcd-0000000000000000",
		]);
	});

	test("a launch's account joins a Planner group of the launcher's Chopin, the only kind the session helper takes, and a refusal is logged in its words", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log);
		await client.start("planner-1", sh("true"));
		await hear(client, "planner-1").ended;
		expect(log.filter(line => line.startsWith("join "))).toEqual([
			"join A1 chopin-0123abcd-0000000000000000",
		]);
		// A group the helper doesn't take: the start fails, and the launcher's log says why.
		let refusing = await windowsLauncher(log, { group: "guest-work" });
		let refused = await refusing.client.start("planner-2", sh("true")).catch(error => error);
		expect(refused.refusal).toBe("spawn-failed");
		expect(log).toContain(
			"log: launch planner-2 couldn't start: HelperRefused: group isn't one of this Chopin's Planner groups.",
		);
	});

	test("a launch whose session couldn't be readied leaves nothing behind, and its id starts again", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, { fail: { step: "start" } });
		let refused = await client.start("planner-1", sh("echo hi")).catch(error => error);
		expect(refused.refusal).toBe("spawn-failed");
		await settle();
		expect(log.filter(line => !line.startsWith("log: ") && !line.startsWith("sweep "))).toEqual([
			"provision A1",
			"join A1 chopin-0123abcd-0000000000000000",
			"lend C:\\chopin-work to S-1-5-21-1-2-3-9000 to change",
			"start A1",
			"stop A1",
			"detach A1",
			"deprovision A1",
		]);
		await client.start("planner-1", sh("echo hi"));
		let heard = hear(client, "planner-1");
		expect(await heard.ended).toEqual({ code: 0, signal: null });
		expect(heard.text("stdout")).toBe("hi\n");
	});

	test("a session a failed start couldn't end stays held: its id's next start ends it first, and its forget does too", async () => {
		let log: Log = [];
		let fail: Failing = { step: "start", stops: 1 };
		let { client } = await windowsLauncher(log, { fail });
		expect((await client.start("planner-1", sh("true")).catch(error => error)).refusal).toBe(
			"spawn-failed",
		);
		expect(log).not.toContain("deprovision A1");
		await client.start("planner-1", sh("true"));
		let steps = log.filter(line => /^(stop|deprovision|provision) /.test(line));
		expect(steps.slice(0, 5)).toEqual([
			"provision A1",
			"stop A1",
			"stop A1",
			"deprovision A1",
			"provision A2",
		]);
		await hear(client, "planner-1").ended;
		await client.forget("planner-1");
		// And a forget, when no start comes again.
		log.length = 0;
		fail.step = "start";
		fail.stops = 2;
		await client.start("build-2", sh("true")).catch(() => {});
		expect((await client.forget("build-2").catch(error => error)).refusal).toBe("failed");
		await client.forget("build-2");
		expect(log.filter(line => /^(stop|deprovision) /.test(line))).toEqual([
			"stop A3",
			"stop A3",
			"stop A3",
			"deprovision A3",
		]);
	});

	test("a session Windows didn't end is tried again until it ends, with no request asking", async () => {
		let log: Log = [];
		// A signal whose stop Windows refused twice: the launch runs on meanwhile, then ends.
		let { client } = await windowsLauncher(log, { fail: { stops: 2 }, retryEndMs: 100 });
		await client.start("planner-1", sh("sleep 30"));
		let heard = hear(client, "planner-1");
		await client.signal("planner-1", "SIGTERM");
		await settle(50);
		expect((await client.list())[0]!.ended).toBe(null);
		expect((await heard.ended).signal).toBe("SIGKILL");
		expect(log.filter(line => line === "stop A1").length).toBe(3);
		// A failed start whose session Windows wouldn't end at once, and whose id no one asks for again.
		let failing = await windowsLauncher(log, {
			fail: { step: "start", stops: 1 },
			retryEndMs: 100,
		});
		await failing.client.start("build-2", sh("true")).catch(() => {});
		await settle(300);
		expect(log.filter(line => line.endsWith(" A1") && line.startsWith("deprovision")).length)
			.toBe(2);
	});

	test("no launch starts while a session an earlier launcher left stays", async () => {
		let log: Log = [];
		let state = mkdtempSync(join(tmpdir(), "chopin-windows-state-"));
		cleanups.push(() => rmSync(state, { recursive: true, force: true }));
		// What a launcher that died left: its owner is long gone, its account still there.
		let records = join(state, "windows", "sessions");
		mkdirSync(records, { recursive: true });
		let account = { name: "Z9-T5", sid: "S-1-5-21-9-1033", registrationId: appIdFor(state) };
		writeFileSync(
			join(records, "0123456789abcdef.json"),
			JSON.stringify({
				id: "0123456789abcdef",
				owner: 2_147_483_646,
				appId: appIdFor(state),
				at: 1,
				sandboxId: sandboxIdOf(account.name, appIdFor(state)),
				agentUserName: account.name,
				agentUserSid: account.sid,
			}),
		);
		let refusing = true;
		let { client } = await windowsLauncher(log, {
			state,
			agentUsers: async () => [account],
			refuseDeprovision: () => refusing,
		});
		let refused = await client.start("planner-1", sh("true")).catch(error => error);
		expect(refused.refusal).toBe("spawn-failed");
		expect(log).toContain("wxc deprovision");
		expect(log.some(line => line.startsWith("provision"))).toBe(false);
		// Once a sweep ends it, launches start.
		refusing = false;
		await client.start("planner-1", sh("true"));
		expect(log).toContain("provision A1");
	});

	test("a signal ends a launch's session and every process of it", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log);
		await client.start("planner-1", sh("sleep 30 & sleep 30"));
		let heard = hear(client, "planner-1");
		await client.signal("planner-1", "SIGTERM");
		expect((await heard.ended).signal).toBe("SIGKILL");
		await client.forget("planner-1");
		expect(log).toContain("deprovision A1");
		expect(await client.list()).toEqual([]);
	});

	test("no launch starts before what an earlier launcher left is ended, and a later launcher of the boot never starts an id this one accepted", async () => {
		let log: Log = [];
		let sweeps = 0;
		let listed = Promise.withResolvers<void>();
		let first = await windowsLauncher(log, {
			agentUsers: async () => {
				sweeps++;
				log.push(`sweep sessions ${sweeps}`);
				if (sweeps === 1) {
					await listed.promise;
					throw new Error("Windows couldn't list the agent accounts.");
				}
				return [];
			},
		});
		let starting = first.client.start("planner-1", sh("true")).catch(error => error);
		await settle();
		expect(log.some(line => line.startsWith("provision"))).toBe(false);
		listed.resolve();
		expect((await starting).refusal).toBe("spawn-failed");
		expect(log.some(line => line.startsWith("provision"))).toBe(false);
		await first.client.start("planner-1", sh("true"));
		expect(log.indexOf("sweep sessions 2")).toBeLessThan(log.indexOf("provision A1"));
		await hear(first.client, "planner-1").ended;
		first.client.close();
		await first.close();
		let second = await windowsLauncher(log, { accepted: first.accepted });
		let again = await second.client.start("planner-1", sh("true")).catch(error => error);
		expect(again.refusal).toBe("ended");
	});

	test("it starts launches only in a folder on a drive, keeps no credentials, and leaves the guest's identity alone", async () => {
		let { client } = await windowsLauncher([]);
		let linux = await client.start("planner-1", { ...sh("true"), cwd: "/work" }).catch(error =>
			error
		);
		expect(linux.refusal).toBe("bad-request");
		let put = await client.put("planner-1", "planner", new TextEncoder().encode("token")).catch(
			error => error,
		);
		expect(put.refusal).toBe("not-tmpfs");
		expect(await client.remove("planner-1", "planner")).toBe(false);
		let identity = await client.identity("doc-1", "planner-doc-1").catch(error => error);
		expect(identity.refusal).toBe("bad-request");
	});

	test("a launch's relay secret goes to the session helper alone: no log line, output, environment or file of the launcher's holds it", async () => {
		let log: Log = [];
		let host = await hostProxy();
		let { client, secrets, folder } = await windowsLauncher(log);
		await client.start("planner-1", sh("env; echo $0 $@", { proxy: host.address }));
		let heard = hear(client, "planner-1");
		await heard.ended;
		let secret = secrets.get("A1")!;
		expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(log.join("\n")).not.toContain(secret);
		expect(heard.text("stdout")).not.toContain(secret);
		let files = (at: string): string[] =>
			readdirSync(at).flatMap(name => {
				let path = join(at, name);
				return statSync(path).isDirectory() ? files(path) : [path];
			});
		for (let file of files(folder).filter(path => !path.endsWith(".sock"))) {
			expect(readFileSync(file, "latin1"), file).not.toContain(secret);
		}
	});

	test("a launch started without a proxy reaches nothing", async () => {
		let log: Log = [];
		let host = await hostProxy();
		let { client, forwarder, secrets } = await windowsLauncher(log);
		await client.start("build-1", sh("sleep 30"));
		let connection = await relayed(forwarder.port, `${LAUNCH_LINE}${secrets.get("A1")}\n`, "GET");
		await connection.closed;
		expect(host.text()).toBe("");
		await client.signal("build-1", "SIGKILL");
	});

	test("a launch's credentials are pipes made for its account before it starts, and its start signs in that same session", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
		});
		let path = await client.put("planner-1", "planner", new TextEncoder().encode("token-one"));
		expect(path).toMatch(/^\\\\\.\\pipe\\chopin-[0-9a-f]{32}$/);
		// Its session is made and joined to the work group, not signed in.
		expect(log.filter(line => !line.startsWith("log: ") && !line.startsWith("sweep "))).toEqual([
			"provision A1",
			"join A1 chopin-0123abcd-0000000000000000",
			"lend C:\\chopin-work to S-1-5-21-1-2-3-9000 to change",
			"pipe for S-1-5-21-1-2-3-1001 holds 9 bytes",
		]);
		// Renewed, it is the same pipe; another credential is another.
		expect(await client.put("planner-1", "planner", new TextEncoder().encode("token-two!"))).toBe(
			path,
		);
		let mcp = await client.put("planner-1", "mcp", new TextEncoder().encode("m"));
		expect(mcp).not.toBe(path);
		// No reader is served before the launch's session is known.
		expect(log.some(line => line.includes(" serves session "))).toBe(false);
		log.length = 0;
		await client.start("planner-1", sh("sleep 30"));
		expect(log.filter(line => /^(provision|start|attach) /.test(line))).toEqual([
			"start A1",
			expect.stringMatching(/^attach A1 to \d+ ending with its owner$/),
		]);
		// Its pipes serve the session the helper signed it into, and one put after its start too.
		expect(log.filter(line => line.endsWith(" serves session 3")).length).toBe(2);
		await client.put("planner-1", "github", new TextEncoder().encode("g"));
		expect(log.filter(line => line.endsWith(" serves session 3")).length).toBe(3);
		await client.signal("planner-1", "SIGKILL");
	});

	test("a launch holding credentials doesn't start when the session helper doesn't say which Windows session it runs in", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, { watch: { status: true, echo: true } });
		await client.put("planner-1", "planner", new TextEncoder().encode("token"));
		let refused = await client.start("planner-1", sh("true")).catch(error => error);
		expect(refused.refusal).toBe("not-watched");
		expect(refused.message).toContain("which Windows session");
		expect(log.some(line => line.includes(" serves session "))).toBe(false);
		expect(log).toContain("deprovision A1");
	});

	test("a launch holding credentials doesn't start unless the session helper will end it with this launcher", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: false, session: 3 },
		});
		await client.put("planner-1", "planner", new TextEncoder().encode("token"));
		let refused = await client.start("planner-1", sh("true")).catch(error => error);
		expect(refused.refusal).toBe("not-watched");
		expect(refused.message).toContain("won't end launch");
		expect(log).toContain("deprovision A1");
		// A launch without credentials starts as ever.
		await client.start("build-2", sh("true"));
		expect(log.some(line => line.startsWith("attach A2"))).toBe(true);
	});

	test("a launcher whose session helper doesn't end launches with it keeps no credentials", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, { watch: { status: false, echo: false } });
		let refused = await client.put("planner-1", "planner", new TextEncoder().encode("t")).catch(
			error => error,
		);
		expect(refused.refusal).toBe("not-tmpfs");
		expect(refused.message).toContain("doesn't end a launch when its launcher exits");
		expect(log.some(line => line.startsWith("provision"))).toBe(false);
		// A launch without credentials starts all the same, its attach not asking what the helper can't do.
		await client.start("build-1", sh("true"));
		await hear(client, "build-1").ended;
		expect(log.filter(line => line.startsWith("attach "))).toEqual([
			expect.stringMatching(/^attach A1 to \d+$/),
		]);
	});

	test("a removed credential serves nothing under the same name, and the names go only once the launch is forgotten", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
		});
		await client.put("planner-1", "planner", new TextEncoder().encode("token"));
		await client.start("planner-1", sh("sleep 30"));
		let heard = hear(client, "planner-1");
		expect(await client.remove("planner-1", "planner")).toBe(true);
		expect(await client.remove("planner-1", "absent")).toBe(false);
		expect(log.filter(line => line.endsWith(" holds 0 bytes")).length).toBe(1);
		expect(log.some(line => line.endsWith(" closed"))).toBe(false);
		await client.signal("planner-1", "SIGKILL");
		await heard.ended;
		await client.forget("planner-1");
		let closed = log.findIndex(line => line.endsWith(" closed"));
		expect(closed).toBeGreaterThan(log.indexOf("deprovision A1"));
	});

	test("a launch's start and credential changes take turns: two first puts of a name make one pipe, a forget waits for a put's pipe and closes it, and a remove answers once its pipe serves nothing", async () => {
		let log: Log = [];
		let slow = Promise.withResolvers<void>();
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
			slow: { until: slow.promise },
		});
		let first = client.put("planner-1", "planner", data("one"));
		let second = client.put("planner-1", "planner", data("two!"));
		// Both are making the pipe by now; the forget comes meanwhile.
		await Bun.sleep(50);
		let forgotten = client.forget("planner-1");
		await Bun.sleep(50);
		// Nothing answered while the pipe is still being made.
		expect(log.filter(line => line.startsWith("pipe "))).toEqual([]);
		slow.resolve();
		let [one, two] = await Promise.all([first, second]);
		await forgotten;
		// One pipe, its value replaced by the second put, then closed by the forget.
		expect(one).toBe(two);
		expect(
			log.filter(line => line.startsWith("pipe ")).map(line =>
				line.replace(/^pipe chopin-\w+/, "pipe")
			),
		).toEqual([
			"pipe for S-1-5-21-1-2-3-1001 holds 3 bytes",
			"pipe holds 4 bytes",
			"pipe closed",
		]);
		// A remove answers only once its pipe serves nothing.
		let busy = { until: Promise.resolve() };
		let removing = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
			slow: busy,
		});
		await removing.client.put("planner-2", "planner", data("token"));
		let emptied = Promise.withResolvers<void>();
		busy.until = emptied.promise;
		let answered = false;
		let removed = removing.client.remove("planner-2", "planner").then(value => {
			answered = true;
			return value;
		});
		await Bun.sleep(50);
		expect(answered).toBe(false);
		emptied.resolve();
		expect(await removed).toBe(true);
		expect(log.filter(line => line.endsWith(" holds 0 bytes"))).toHaveLength(1);
	});

	test("a start waits for a put under way, and a launch whose helper won't end it with the launcher then starts with no credentials", async () => {
		let log: Log = [];
		let slow = Promise.withResolvers<void>();
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: false, session: 3 },
			slow: { until: slow.promise },
		});
		let putting = client.put("planner-1", "planner", new TextEncoder().encode("token"));
		let starting = client.start("planner-1", sh("true")).catch(error => error);
		await Bun.sleep(50);
		expect(log.some(line => line.startsWith("start "))).toBe(false);
		slow.resolve();
		await putting;
		expect((await starting).refusal).toBe("not-watched");
	});

	test("a forget ends the session of a launch whose put was still making it", async () => {
		let log: Log = [];
		let provisioning = Promise.withResolvers<void>();
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
			slowProvision: { until: provisioning.promise },
		});
		let putting = client.put("planner-1", "planner", data("token")).catch(error => error);
		await Bun.sleep(50);
		let forgetting = client.forget("planner-1");
		await Bun.sleep(50);
		provisioning.resolve();
		await putting;
		await forgetting;
		// The session the put made is ended with the launch, and its pipe closed.
		expect(log).toContain("provision A1");
		expect(log).toContain("deprovision A1");
		expect(log.some(line => line.endsWith(" closed"))).toBe(true);
	});

	test("a launch whose credential pipe can't listen again ends, and its pipe's name stays until it is forgotten", async () => {
		let log: Log = [];
		let { client, stuck } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
		});
		await client.put("planner-1", "planner", data("token"));
		await client.start("planner-1", sh("sleep 30"));
		let heard = hear(client, "planner-1");
		expect(stuck).toHaveLength(1);
		stuck[0]!();
		await heard.ended;
		// Its session ended, the reader waiting on the pipe with it.
		expect(log).toContain("stop A1");
		expect(log.some(line => line.endsWith(" closed"))).toBe(false);
		await client.forget("planner-1");
		expect(log.some(line => line.endsWith(" closed"))).toBe(true);
	});

	test("a launch whose start failed, letting its account go, gets no credentials for the account its next start makes", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
			fail: { step: "start" },
		});
		await client.put("planner-1", "planner", data("token"));
		expect((await client.start("planner-1", sh("true")).catch(error => error)).refusal).toBe(
			"spawn-failed",
		);
		// Its pipes were made for the account that start let go: neither a start nor a put of it
		// goes on with another account.
		let started = await client.start("planner-1", sh("true")).catch(error => error);
		expect(started.refusal).toBe("ended");
		expect(started.message).toContain("forget it and launch it anew");
		let put = await client.put("planner-1", "github", data("g")).catch(error => error);
		expect(put.refusal).toBe("ended");
		expect(log.some(line => line.startsWith("exec "))).toBe(false);
		// Forgotten, its id is done; a new launch gets credentials of its own.
		await client.forget("planner-1");
		await client.put("planner-2", "planner", data("token"));
	});

	test("a launch's credentials serve its session before its process runs", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, {
			watch: { status: true, echo: true, session: 3 },
		});
		await client.put("planner-1", "planner", new TextEncoder().encode("token"));
		await client.start("planner-1", sh("true"));
		await hear(client, "planner-1").ended;
		let pinned = log.findIndex(line => line.endsWith(" serves session 3"));
		let ran = log.findIndex(line => line.startsWith("exec A1"));
		expect(pinned).toBeGreaterThanOrEqual(0);
		expect(pinned).toBeLessThan(ran);
	});

	test("a put and then a forget, with no start, leave no session, account or pipe name", async () => {
		let log: Log = [];
		let { client } = await windowsLauncher(log, { watch: { status: true, echo: true } });
		await client.put("planner-1", "planner", new TextEncoder().encode("token"));
		await client.forget("planner-1");
		expect(log).toContain("deprovision A1");
		expect(log.some(line => line.endsWith(" closed"))).toBe(true);
		expect(log.some(line => line.startsWith("start "))).toBe(false);
		// And its id never starts or gets credentials again.
		let late = await client.put("planner-1", "planner", new TextEncoder().encode("t")).catch(
			error => error,
		);
		expect(late.refusal).toBe("ended");
	});

	test("a pipe name another account took first refuses the put as squatted", async () => {
		let { client } = await windowsLauncher([], {
			watch: { status: true, echo: true },
			squatted: () => true,
		});
		let refused = await client.put("planner-1", "planner", new TextEncoder().encode("t")).catch(
			error => error,
		);
		expect(refused.refusal).toBe("pipe-squatted");
	});
});

test("a Windows guest's boot id is the boot count Windows keeps, and none when it can't be read", () => {
	let shown =
		"\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\...\\PrefetchParameters\r\n    BootId    REG_DWORD    0x1a\r\n\r\n";
	expect(windowsBootId(() => shown)).toBe("26");
	expect(windowsBootId(() => "")).toBe("");
	expect(windowsBootId(() => {
		throw new Error("reg.exe isn't there");
	})).toBe("");
});

test("the Windows guest's launcher takes no arguments: any argument exits 2 and serves nothing", () => {
	let entry = join(import.meta.dir, "guest-launcher-windows.ts");
	for (let args of [["--help"], ["--self-check"], [""], ["serve", "now"]]) {
		let ran = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 20_000 });
		expect([ran.status, ran.stdout, ran.stderr], args.join(" ")).toEqual([
			2,
			"",
			"chopin-guest-launcher takes no arguments.\n",
		]);
	}
	// With none it goes on to serve, which here stops at the missing pinned wxc-exec.exe.
	let served = spawnSync(process.execPath, [entry], { encoding: "utf8", timeout: 20_000 });
	expect(served.status).toBe(1);
	expect(served.stderr).toContain("wxc-exec.exe");
});
