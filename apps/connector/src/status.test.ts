import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONNECTOR_UPDATE_REQUIRED, type SandboxReport } from "@chopin/protocol/connector";
import { PAIR_AGAIN, SELF } from "./machine";
import type { ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { processStart } from "./workspace";

let scratch = await mkdtemp(join(tmpdir(), "chopin-status-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const TOKEN = `chopin_m_${"S".repeat(43)}`;

/** A fake Chopin that answers the machine check with `answer`, recording the bearer it got. */
function chopin(answer: () => Response) {
	let bearers: string[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname !== "/api/connector/machine") {
				return new Response(null, { status: 404 });
			}
			bearers.push(request.headers.get("authorization") ?? "");
			return answer();
		},
	});
	return {
		bearers,
		url: `http://127.0.0.1:${server.port}`,
		[Symbol.dispose]: () => void server.stop(true),
	};
}

/** A state directory, paired with `url` unless it is undefined, and a Linux host without a unit. */
async function machine(url?: string) {
	let home = await mkdtemp(join(scratch, "home-"));
	let directory = join(home, "state");
	await mkdir(directory, { recursive: true });
	if (url) {
		await writeFile(
			join(directory, "machine.json"),
			JSON.stringify({ servers: { [url]: { token: TOKEN, label: "build-box" } } }),
		);
	}
	let host: ServiceHost = {
		platform: "linux",
		home,
		user: "ada",
		env: {},
		run: async () => {
			throw new Error("status ran a service manager command without a unit");
		},
	};
	return { directory, host };
}

test("status names the machine as Chopin does, after its owner renamed it there", async () => {
	using server = chopin(() => Response.json({ id: "m1", label: "Build box", login: "ada" }));
	let { directory, host } = await machine(server.url);
	let report = await collectStatus({ directory, server: server.url, source: "CHOPIN_URL", host });
	expect(report.machine).toEqual({
		paired: true,
		label: "Build box",
		check: "accepted",
		accepted: true,
		login: "ada",
	});
});

test("status reports a paired machine Chopin accepts, its connectors, a stale lock and the service", async () => {
	using server = chopin(() => Response.json({ id: "m1", label: "build-box", login: "ada" }));
	let { directory, host } = await machine(server.url);
	let started = Date.UTC(2026, 9, 13, 9, 30);
	await writeFile(
		join(directory, `${"a".repeat(64)}.lock`),
		JSON.stringify({
			pid: process.pid,
			processStart: (await processStart()(process.pid))!.id,
			root: "/work/score",
			version: "0.0.1",
			started,
			service: true,
			plannerCommand: true,
			pool: true,
		}),
	);
	let gone = Bun.spawn(["true"]);
	await gone.exited;
	await writeFile(
		join(directory, `${"b".repeat(64)}.lock`),
		JSON.stringify({ pid: gone.pid, root: "/work/old" }),
	);
	// A connector whose pid another process holds now, one that started at another time.
	await writeFile(
		join(directory, `${"c".repeat(64)}.lock`),
		JSON.stringify({ pid: process.pid, processStart: "1", root: "/work/reused" }),
	);
	let report = await collectStatus({ directory, server: server.url, source: "CHOPIN_URL", host });
	expect(server.bearers).toEqual([`Bearer ${TOKEN}`]);
	expect(report).toEqual({
		version: VERSION,
		protocol: CONNECTOR_PROTOCOL,
		server: { origin: server.url, source: "CHOPIN_URL" },
		machine: { paired: true, label: "build-box", check: "accepted", accepted: true, login: "ada" },
		connectors: [
			{
				pid: process.pid,
				running: true,
				service: true,
				version: "0.0.1",
				started: "2026-10-13T09:30:00.000Z",
				canRunPlanners: true,
				pool: true,
			},
			{ pid: gone.pid, running: false, service: false },
			{ pid: process.pid, running: false, service: false },
		],
		pool: true,
		// Its OS and architecture, as chopin names them, where nothing else was given.
		capabilities: [
			`os:${process.platform === "win32" ? "windows" : "linux"}`,
			`arch:${process.arch}`,
		],
		service: {
			state: "not-installed",
			manager: "systemd",
			definition: join(host.home, ".config", "systemd", "user", "chopin.service"),
			log: join(directory, "chopin.log"),
			notes: [],
		},
		log: join(directory, "chopin.log"),
		baseDir: directory,
		serviceRuns: null,
		lastConnect: null,
	});
	expect(JSON.stringify(report)).not.toContain(TOKEN);
	let text = formatStatus(report);
	expect(text).toEqual([
		`chopin ${VERSION} (connector protocol ${CONNECTOR_PROTOCOL})`,
		`Server:     ${server.url} (from CHOPIN_URL)`,
		"Machine:    paired as build-box (ada); Chopin accepts it",
		`Connector:  running (pid ${process.pid}, chopin 0.0.1, the service)`,
		"              A pool machine: it runs the work Chopin places here, for anyone it lets in",
		"              Can run the Planners Chopin asks for",
		`            stale lock: its connector (pid ${gone.pid}) has exited; the next connect replaces it`,
		`            stale lock: its connector (pid ${process.pid}) has exited; the next connect replaces it`,
		"Service:    not-installed (systemd)",
		`Log:        ${join(directory, "chopin.log")}`,
		`Base dir:   ${directory}`,
	]);
	expect(text.join("\n")).not.toContain(TOKEN);
});

test("status says a pool machine's connector runs, and the capabilities it reports", async () => {
	let { directory, host } = await machine();
	let lock = `${"e".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, checkouts: {}, pool: true }),
	);
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: {
				server: "https://x",
				command: ["agent"],
				planners: [],
				plannerCommand: [],
				pool: true,
				capabilities: ["tool:cuda"],
			},
		}),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.pool).toBe(true);
	expect(report.capabilities).toEqual([
		`os:${process.platform === "win32" ? "windows" : "linux"}`,
		`arch:${process.arch}`,
		"tool:cuda",
	]);
	expect(report.connectors[0]).toMatchObject({ pool: true });
	expect(report.connectors[0]).not.toHaveProperty("draining");
	expect(report).not.toHaveProperty("draining");
	expect(formatStatus(report)).toContain(
		"              A pool machine: it runs the work Chopin places here, for anyone it lets in",
	);
	// Where its server came from: what init or connect saved.
	expect(formatStatus(report)).toContain("Server:     https://x (saved by chopin init or connect)");
});

test("status shows the launches waiting for room in the machine's memory limit under its connector", async () => {
	let { directory, host } = await machine();
	let lock = `${"e".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, checkouts: { "octo-org/score": "/work/score" } }),
	);
	let since = Date.now() - 3 * 60_000;
	await writeFile(
		join(directory, `${lock}.waiting.json`),
		JSON.stringify([
			{ what: "the Planner of https://chopin.example/d/D_1", since },
			{ what: "the build 7f3a", since },
		]),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.connectors[0]?.waiting).toEqual([
		{ what: "the Planner of https://chopin.example/d/D_1", since: new Date(since).toISOString() },
		{ what: "the build 7f3a", since: new Date(since).toISOString() },
	]);
	let text = formatStatus(report);
	expect(text).toContain(
		"              Waiting for room in the machine's memory limit: the Planner of "
			+ "https://chopin.example/d/D_1 (since 3 min ago)",
	);
	expect(text).toContain(
		"              Waiting for room in the machine's memory limit: the build 7f3a (since 3 min ago)",
	);
});

test("status says how many builds the running connector runs at once, and whether that was saved", async () => {
	let { directory, host } = await machine();
	let lock = `${"c".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, checkouts: { "octo-org/score": "/work/score" } }),
	);
	await writeFile(
		join(directory, `${lock}.builds.json`),
		JSON.stringify({ count: 10, saved: false }),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.connectors[0]?.builds).toEqual({ count: 10, saved: false });
	expect(formatStatus(report)).toContain("              Runs up to 10 builds at once (Auto)");
	await writeFile(
		join(directory, `${lock}.builds.json`),
		JSON.stringify({ count: 1, saved: true }),
	);
	let saved = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(formatStatus(saved)).toContain(
		"              Runs one build at a time (as saved in Chopin)",
	);
	// Where the machine gives each launch a share of its own of the pool, it says whether each has.
	await writeFile(
		join(directory, `${lock}.builds.json`),
		JSON.stringify({ count: 1, saved: false, shares: { own: true } }),
	);
	let shared = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(shared.connectors[0]?.builds).toEqual({ count: 1, saved: false, shares: { own: true } });
	expect(formatStatus(shared, Date.now(), "linux")).toContain(
		"              Each launch has its own share of the machine's memory: a Planner's is reclaimed last, and a build is stopped first if it runs out, unless the build lowers its own out-of-memory score",
	);
	expect(formatStatus(shared, Date.now(), "win32")).toContain(
		"              Each launch has its own share of the machine's memory: builds leave room for a Planner's floor, and a build is stopped first if it runs out",
	);
	// Where the pool image's helper pins each build's score, no build can lower it.
	await writeFile(
		join(directory, `${lock}.builds.json`),
		JSON.stringify({ count: 1, saved: false, shares: { own: true, pinned: true } }),
	);
	let pinned = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(pinned.connectors[0]?.builds?.shares).toEqual({ own: true, pinned: true });
	expect(formatStatus(pinned, Date.now(), "linux")).toContain(
		"              Each launch has its own share of the machine's memory: a Planner's is reclaimed last, and a build is stopped first if it runs out",
	);
	expect(formatStatus(pinned, Date.now(), "linux")).not.toContain(
		"unless the build lowers its own out-of-memory score",
	);
	await writeFile(
		join(directory, `${lock}.builds.json`),
		JSON.stringify({ count: 1, saved: false, shares: { own: false, why: "its cgroup is busy" } }),
	);
	expect(
		formatStatus(await collectStatus({ directory, server: "https://x", source: "config", host })),
	).toContain(
		"              Launches have no share of their own in the machine's memory now, so a build isn't stopped before its Planner if it runs out: its cgroup is busy",
	);
	// Anything else in the file is read as saying nothing.
	await writeFile(join(directory, `${lock}.builds.json`), JSON.stringify({ count: "3" }));
	let unread = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(unread.connectors[0]?.builds).toBeUndefined();
});

test("status shows what the service runs, and the last connect when it differs", async () => {
	let { directory, host } = await machine();
	let runs = {
		server: "https://chopin.example",
		command: ["/usr/bin/agent", "--acp"],
		plannerCommand: ["planner"],
		pool: true as const,
	};
	let last = { ...runs, command: ["/usr/bin/other-agent", "--acp"] };
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: last,
			service: {
				executable: "/opt/chopin",
				directory,
				version: VERSION,
				installedAt: 1,
				settings: runs,
			},
		}),
	);
	let report = await collectStatus({ directory, server: runs.server, source: "config", host });
	expect(report).toMatchObject({ serviceRuns: runs, lastConnect: last });
	let installed = {
		...report,
		service: {
			state: "running" as const,
			manager: "systemd" as const,
			definition: "/u",
			log: "/l",
			notes: [],
		},
	};
	expect(formatStatus(installed)).toContain(
		"            runs /usr/bin/agent --acp and the Planners Chopin asks for, on https://chopin.example",
	);
	expect(formatStatus(installed)).toContain(
		"            chopin connect last ran /usr/bin/other-agent --acp and the Planners Chopin asks for, "
			+ "on https://chopin.example, which the service doesn't run",
	);
	let same = formatStatus({ ...installed, lastConnect: runs }).join("\n");
	expect(same).not.toContain("last ran");
});

test("status shows an agent that failed to start under its connector, by its launcher's own words where it has some, else the last line it printed", async () => {
	let { directory, host } = await machine();
	let lock = `${"e".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, root: "/work/score", service: true }),
	);
	let at = Date.UTC(2026, 9, 13, 9, 30);
	await writeFile(
		join(directory, `${lock}.failures.json`),
		JSON.stringify([{
			kind: "agent",
			how: "exit 127",
			lines: [
				{ source: "backend", text: "starting" },
				{ source: "backend", text: "agent: no credentials" },
			],
			at,
		}]),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.connectors[0]?.failures).toEqual([
		{
			kind: "agent",
			how: "exit 127",
			lines: [
				{ source: "backend", text: "starting" },
				{ source: "backend", text: "agent: no credentials" },
			],
			at: "2026-10-13T09:30:00.000Z",
		},
	]);
	expect(formatStatus(report)).toContain(
		"              Agent: failing (exit 127: agent: no credentials)",
	);
	await writeFile(
		join(directory, `${lock}.failures.json`),
		JSON.stringify([{
			kind: "agent",
			how: "exit 1",
			lines: [
				{
					source: "launcher",
					text: "bwrap: Can't chdir to /work/score: No such file or directory",
				},
				{ source: "backend", text: "agent: exiting" },
			],
			at,
		}]),
	);
	expect(
		formatStatus(
			await collectStatus({ directory, server: "https://x", source: "config", host }),
		),
	).toContain(
		"              Agent: failing (exit 1: bwrap: Can't chdir to /work/score: No such file or directory)",
	);
	// Of the runs whose agents failed to start, the latest is shown.
	await writeFile(
		join(directory, `${lock}.failures.json`),
		JSON.stringify([
			{ kind: "agent", run: "r1", how: "exit 127", at },
			{ kind: "agent", run: "r2", how: "exit 2", at: at + 60_000 },
		]),
	);
	let later = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(later.connectors[0]?.failures?.map(failure => failure.run)).toEqual(["r1", "r2"]);
	expect(formatStatus(later)).toContain("              Agent: failing (exit 2)");
});

test("status names a built-in agent by its --agent id, with the command it runs", async () => {
	let { directory, host } = await machine();
	let runs = {
		server: "https://chopin.example",
		agent: "atomic",
		command: ["/usr/bin/atomic-acp", "--", "--package", "/x"],
		plannerCommand: [],
		env: { ATOMIC_ACP_HEADLESS: "1" },
	};
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: runs,
			service: {
				executable: "/opt/chopin",
				directory,
				version: VERSION,
				installedAt: 1,
				settings: runs,
			},
		}),
	);
	let report = await collectStatus({ directory, server: runs.server, source: "config", host });
	let service = { state: "running" as const, manager: "systemd" as const, definition: "/u" };
	expect(formatStatus({ ...report, service: { ...service, log: "/l", notes: [] } })).toContain(
		"            runs --agent atomic (/usr/bin/atomic-acp -- --package /x), on https://chopin.example",
	);
});

test("status of an unpaired machine asks Chopin nothing", async () => {
	using server = chopin(() => Response.json({}));
	let { directory, host } = await machine();
	let report = await collectStatus({ directory, server: server.url, source: "default", host });
	expect(server.bearers).toEqual([]);
	expect(report.machine).toEqual({
		paired: false,
		label: null,
		check: "not-paired",
		accepted: null,
	});
	expect(report.connectors).toEqual([]);
	let text = formatStatus(report).join("\n");
	expect(text).toContain(`Machine:    not paired with ${server.url}; \`${SELF} connect\` pairs it`);
	expect(text).toContain("Connector:  not running");
});

test("status still reports when Chopin is down, and says when it refuses the machine", async () => {
	let closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	let url = `http://127.0.0.1:${closed.port}`;
	await closed.stop(true);
	let down = await machine(url);
	let report = await collectStatus({ ...down, server: url, source: "config" });
	expect(report.machine).toMatchObject({ paired: true, check: "unreachable", accepted: null });
	expect(report.service.state).toBe("not-installed");
	expect(formatStatus(report).join("\n")).toContain(
		"Machine:    paired as build-box; can't reach Chopin to check it (",
	);

	using revoked = chopin(() =>
		Response.json({ error: "machine-revoked", message: "machine-revoked" }, { status: 401 })
	);
	let paired = await machine(revoked.url);
	let refused = await collectStatus({ ...paired, server: revoked.url, source: "config" });
	expect(refused.machine).toMatchObject({ check: "revoked", accepted: false });
	expect(formatStatus(refused).join("\n")).toContain(
		"Machine:    paired as build-box; Chopin no longer accepts it (machine-revoked). "
			+ PAIR_AGAIN,
	);

	using outdated = chopin(() =>
		Response.json({
			error: CONNECTOR_UPDATE_REQUIRED,
			message: "Make this pool machine's image again with chopin 0.2.0.",
		}, {
			status: 409,
		})
	);
	let old = await machine(outdated.url);
	expect((await collectStatus({ ...old, server: outdated.url, source: "config" })).machine)
		.toMatchObject({
			check: "update-required",
			accepted: false,
			detail: "Make this pool machine's image again with chopin 0.2.0.",
		});

	// A server that never answers is given up on after the timeout.
	let hung = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise(() => {}) });
	let slow = await machine(`http://127.0.0.1:${hung.port}`);
	let timed = await collectStatus({
		...slow,
		server: `http://127.0.0.1:${hung.port}`,
		source: "config",
		timeoutMs: 100,
	});
	expect(timed.machine).toMatchObject({ check: "unreachable" });
	await hung.stop(true);
});

test("status reports the HTTP status of a gateway that answers with an empty body", async () => {
	// A proxy such as Caddy answers for a Chopin that went away with 502 and Content-Length 0.
	using gateway = chopin(() => new Response(null, { status: 502 }));
	let paired = await machine(gateway.url);
	let report = await collectStatus({ ...paired, server: gateway.url, source: "config" });
	expect(report.machine).toMatchObject({ check: "error", accepted: null, detail: "http-502" });
	expect(formatStatus(report).join("\n")).toContain(
		"Machine:    paired as build-box; Chopin's answer was http-502",
	);
});

// Under a temporary HOME; and chopin-on-host refuses this machine's service manager, so the service
// is unknown, saying why, and nothing is read or run.
test.skipIf(process.platform === "win32")(
	"chopin status --json reads the state directory CHOPIN_HOME names and prints the report",
	async () => {
		using server = chopin(() => Response.json({ id: "m1", label: "build-box", login: "ada" }));
		let { directory, host } = await machine(server.url);
		let child = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"status",
			"--json",
		], {
			env: {
				PATH: process.env.PATH,
				HOME: host.home,
				CHOPIN_URL: server.url,
				CHOPIN_HOME: directory,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		let [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(stderr).toBe("");
		expect(code).toBe(0);
		let report = JSON.parse(stdout);
		expect(report).toMatchObject({
			server: { origin: server.url, source: "CHOPIN_URL" },
			machine: { paired: true, label: "build-box", check: "accepted" },
			service: {
				state: "unknown",
				detail: "chopin doesn't run this machine's service manager under bun test "
					+ "(CHOPIN_TEST_NO_REAL_SERVICE is set). A test gives chopin a stand-in for it, as "
					+ "Injected.host or the host it passes to installService and the rest: "
					+ "recordingHost() in apps/connector/src/testing/service-host.ts.",
			},
			baseDir: directory,
		});
		expect(stdout).not.toContain(TOKEN);
	},
);

test.skipIf(process.platform === "win32")(
	"with CHOPIN_URL unset, chopin status checks and shows the server chopin connect saved",
	async () => {
		using server = chopin(() => Response.json({ id: "m1", label: "build-box", login: "ada" }));
		let { directory, host } = await machine(server.url);
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({
				connect: { server: server.url, checkout: host.home, command: ["agent"], planners: [] },
			}),
		);
		let child = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"status",
		], {
			env: { PATH: process.env.PATH, HOME: host.home, CHOPIN_HOME: directory },
			stdout: "pipe",
			stderr: "pipe",
		});
		let [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		expect(code).toBe(0);
		expect(stdout).toContain(`Server:     ${server.url} (saved by chopin init or connect)\n`);
		expect(stdout).toContain("Machine:    paired as build-box (ada); Chopin accepts it\n");
	},
);

test("status says where agents run, and for a machine that can't run them why and the one fix", async () => {
	using server = chopin(() => Response.json({ id: "m1", label: "build-box", login: "ada" }));
	let { directory, host } = await machine(server.url);
	let status = async (value: SandboxReport) => {
		let report = await collectStatus({
			directory,
			server: server.url,
			source: "CHOPIN_URL",
			host,
			sandbox: value,
		});
		return { report, text: formatStatus(report).join("\n") };
	};
	let running = await status({ engine: "mxc" });
	expect(running.report.sandbox).toEqual({ engine: "mxc" });
	expect(running.text).toContain(
		"Agents:     Each agent in its own MXC sandbox, with its own folders and network",
	);
	// A Windows machine's say the OS they run, which tools hand their Windows installs by.
	let windows = await status({ engine: "windows" });
	expect(windows.report.sandbox).toEqual({
		engine: "windows",
		imageBuild: "disk",
		guest: "windows",
	});
	expect(windows.text).toContain(
		"Agents:     Each agent in its own Windows session, with its own desktop and network",
	);
	let none: SandboxReport = {
		engine: "none",
		reason: "MXC finds no bubblewrap here that can hold a launch to the proxy.",
		fix: "apt-get install -y bubblewrap",
	};
	let refused = await status(none);
	expect(refused.report.sandbox).toEqual(none);
	expect(refused.text).toContain(
		"Agents:     Can't run here: MXC finds no bubblewrap here that can hold a launch to the proxy.",
	);
	expect(refused.text).toContain("            Fix: apt-get install -y bubblewrap");
	// A status that wasn't asked where agents run says nothing of it.
	let silent = await collectStatus({ directory, server: server.url, source: "CHOPIN_URL", host });
	expect(silent).not.toHaveProperty("sandbox");
	expect(formatStatus(silent).join("\n")).not.toContain("Agents:");
});

test("status says, on Windows, what chopin windows setup did", async () => {
	let { directory, host } = await machine();
	let report = await collectStatus({
		directory,
		server: "https://x",
		source: "config",
		host,
		windows: async () => ({
			helper: { running: true, version: "0.1.0" },
			projection: true,
			projectedFileSystem: false,
			smbNtlm: { state: "blocked", exceptions: ["nas.example.com"] },
		}),
	});
	let text = formatStatus(report).join("\n");
	expect(text).toContain("Session helper: running (0.1.0)");
	expect(text).toContain("Checkout projection: installed");
	expect(text).toContain(
		"Projected File System: off, so a launch can't read its repository's source. Run `chopin windows setup --for <user>` as an administrator.",
	);
	expect(text).toContain(
		"NTLM sign-ins to file shares: refused, except to nas.example.com",
	);
	expect(text).toContain("Teammates' launches: taken here, each in a Windows session of its own");
	// Nothing of it anywhere but Windows.
	let elsewhere = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(formatStatus(elsewhere).join("\n")).not.toContain("Session helper");
});

/** What the Windows setup says of a machine whose chopin Windows signs no one in for at boot. */
const NO_AUTO_LOGON = async () => ({
	helper: { running: true as const, version: "0.1.0" },
	projection: true,
	projectedFileSystem: true,
	smbNtlm: { state: "blocked" as const, exceptions: [] },
	signIn: { account: "VM1\\chopin", computer: "VM1", session: 1 },
});

test("a Windows machine's status says when chopin's sign-in isn't Windows' own at boot", async () => {
	let { directory, host } = await machine();
	let windows = NO_AUTO_LOGON;
	let text = async () =>
		formatStatus(
			await collectStatus({ directory, server: "https://x", source: "config", host, windows }),
		).join("\n");
	expect(await text()).toContain(
		"Sign-in: Windows signs no one in by itself when it starts, so after a restart this pool machine runs nothing until someone signs in as VM1\\chopin.",
	);
});
