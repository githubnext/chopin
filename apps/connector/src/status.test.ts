import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONNECTOR_UPDATE_REQUIRED, type SandboxReport } from "@chopin/protocol/connector";
import { SELF } from "./machine";
import type { ServiceHost } from "./service";
import { collectStatus, formatStatus } from "./status";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { processStart, tokenFolder } from "./workspace";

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
		uid: 501,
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
			planners: ["https://chopin.example/d/one", "https://chopin.example/d/two"],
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
				checkout: "/work/score",
				running: true,
				service: true,
				version: "0.0.1",
				started: "2026-10-13T09:30:00.000Z",
				planners: ["https://chopin.example/d/one", "https://chopin.example/d/two"],
			},
			{ pid: gone.pid, checkout: "/work/old", running: false, service: false },
			{ pid: process.pid, checkout: "/work/reused", running: false, service: false },
		],
		pool: false,
		draining: false,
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
		runs: { kept: 0, running: 0, bytes: 0 },
		plannerDisks: [],
		checkouts: {},
		clones: [],
		github: {},
	});
	expect(JSON.stringify(report)).not.toContain(TOKEN);
	let text = formatStatus(report);
	expect(text).toEqual([
		`chopin ${VERSION} (connector protocol ${CONNECTOR_PROTOCOL})`,
		`Server:     ${server.url} (from CHOPIN_URL)`,
		"Machine:    paired as build-box (ada); Chopin accepts it",
		`Connector:  running for /work/score (pid ${process.pid}, chopin 0.0.1, the service)`,
		"              Planner for https://chopin.example/d/one",
		"              Planner for https://chopin.example/d/two",
		`            stale lock for /work/old: its connector (pid ${gone.pid}) has exited; the next `
		+ "connect replaces it",
		`            stale lock for /work/reused: its connector (pid ${process.pid}) has exited; `
		+ "the next connect replaces it",
		"Service:    not-installed (systemd)",
		"Checkouts:  none registered; chopin connect --checkout <path> adds one",
		"Clones:     none yet; other repositories are cloned when work needs them",
		`Log:        ${join(directory, "chopin.log")}`,
		`Base dir:   ${directory}`,
	]);
	expect(text.join("\n")).not.toContain(TOKEN);
});

test("status says a pool machine's connector drains, and what it still runs, and the capabilities it reports", async () => {
	let { directory, host } = await machine();
	let lock = `${"e".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, checkouts: {}, pool: true }),
	);
	let since = Date.now() - 2 * 60_000;
	await writeFile(
		join(directory, `${lock}.draining.json`),
		JSON.stringify({ since, runs: 1, planners: 2 }),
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
				capabilities: ["tool:verus"],
			},
		}),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.pool).toBe(true);
	expect(report.draining).toBe(true);
	expect(report.capabilities).toEqual([
		`os:${process.platform === "win32" ? "windows" : "linux"}`,
		`arch:${process.arch}`,
		"tool:verus",
	]);
	expect(report.connectors[0]).toMatchObject({
		pool: true,
		draining: { since: new Date(since).toISOString(), runs: 1, planners: 2 },
	});
	let text = formatStatus(report);
	expect(text).toContain(
		"              A pool machine: it runs the work Chopin places here, for anyone it lets in",
	);
	expect(text).toContain(
		"              Draining since 2 min ago: it starts nothing new; 1 run and 2 Planners still running",
	);
});

test("status shows each repository's spare Planner under its connector, and a spare's slot under the document it became the worktree of", async () => {
	let { directory, host } = await machine();
	let lock = `${"f".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, checkouts: { "octo-org/score": "/work/score" } }),
	);
	let since = Date.now() - 5 * 60_000;
	await writeFile(
		join(directory, `${lock}.spares.json`),
		JSON.stringify([
			{ repository: "octo-org/score", state: "ready", since, command: "pdd" },
			{ repository: "octo-org/other", state: "unsupported", since },
			{ repository: "octo-org/third", state: "memory", since },
		]),
	);
	let folder = join(directory, "planners", "octo-org", "score");
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, "spare-0123456789ab.disk"), "");
	await writeFile(join(folder, "D_1.worktree"), "spare-0123456789ab\n");
	// A spare still waiting for a document is no document's Planner.
	await writeFile(join(folder, "spare-ba9876543210.disk"), "");
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.connectors[0]?.spares).toEqual([
		{
			repository: "octo-org/score",
			state: "ready",
			since: new Date(since).toISOString(),
			command: "pdd",
		},
		{ repository: "octo-org/other", state: "unsupported", since: new Date(since).toISOString() },
		{ repository: "octo-org/third", state: "memory", since: new Date(since).toISOString() },
	]);
	expect(report.plannerDisks).toEqual([
		{
			path: join(folder, "spare-0123456789ab.disk"),
			repository: "octo-org/score",
			document: "D_1",
		},
	]);
	let text = formatStatus(report);
	expect(text).toContain(
		"              Spare Planner for octo-org/score: ready (since 5 min ago, pdd)",
	);
	expect(text).toContainEqual(
		expect.stringMatching(
			/Spare Planner for octo-org\/other: not taken: the Planner command didn't start as a spare/,
		),
	);
	expect(text).toContain(
		"              Spare Planner for octo-org/third: waiting for memory (a spare takes about 300 MB, "
			+ "with 1 GB of the machine's memory limit left free beside it, and none starts while "
			+ "another agent waits for room; since 5 min ago)",
	);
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
	// Anything else in the file is read as saying nothing.
	await writeFile(join(directory, `${lock}.builds.json`), JSON.stringify({ count: "3" }));
	let unread = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(unread.connectors[0]?.builds).toBeUndefined();
});

test("status lists the checkouts the running connector registered and the repositories it cloned", async () => {
	let { directory, host } = await machine();
	await writeFile(
		join(directory, `${"d".repeat(64)}.lock`),
		JSON.stringify({
			pid: process.pid,
			processStart: (await processStart()(process.pid))!.id,
			checkouts: { "octo-org/score": "/work/score", "octo-org/notes": "/work/notes" },
			version: "0.0.1",
		}),
	);
	let clone = join(directory, "repos", "octo-org", "site");
	await mkdir(join(clone, ".git"), { recursive: true });
	// A clone still being made is not one yet.
	await mkdir(join(directory, "repos", "octo-org", "docs.1.2.tmp", ".git"), { recursive: true });
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.checkouts).toEqual({
		"octo-org/score": "/work/score",
		"octo-org/notes": "/work/notes",
	});
	expect(report.clones).toEqual([{ repository: "octo-org/site", path: clone }]);
	expect(report.connectors[0]).toMatchObject({
		running: true,
		checkouts: { "octo-org/score": "/work/score", "octo-org/notes": "/work/notes" },
	});
	expect(report.connectors[0]).not.toHaveProperty("checkout");
	let text = formatStatus(report);
	expect(text).toContain(`Connector:  running (pid ${process.pid}, chopin 0.0.1)`);
	expect(text).toContain("Checkouts:  octo-org/score at /work/score");
	expect(text).toContain("            octo-org/notes at /work/notes");
	expect(text).toContain(`Clones:     octo-org/site at ${clone}`);
});

test("status shows what the service runs, and the last connect when it differs", async () => {
	let { directory, host } = await machine();
	let runs = {
		server: "https://chopin.example",
		checkouts: { "octo-org/score": "/work/score" },
		command: ["/usr/bin/agent", "--acp"],
		planners: [],
		plannerCommand: [],
	};
	// What an older chopin saved: its one checkout.
	let { checkouts: _checkouts, ...older } = runs;
	let last = { ...older, checkout: "/work/other" };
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
		"            runs /usr/bin/agent --acp with checkouts /work/score, on https://chopin.example",
	);
	expect(formatStatus(installed)).toContain(
		"            chopin connect last ran /usr/bin/agent --acp with checkouts /work/other, on "
			+ "https://chopin.example; run chopin service install to use it",
	);
	expect(formatStatus(installed)).toContain("Checkouts:  octo-org/score at /work/score");
	let same = formatStatus({ ...installed, lastConnect: runs }).join("\n");
	expect(same).not.toContain("last ran");
});

test("status shows an agent that failed to start under its connector", async () => {
	let { directory, host } = await machine();
	let lock = `${"e".repeat(64)}`;
	await writeFile(
		join(directory, `${lock}.lock`),
		JSON.stringify({ pid: process.pid, root: "/work/score", service: true }),
	);
	let at = Date.UTC(2026, 9, 13, 9, 30);
	await writeFile(
		join(directory, `${lock}.failures.json`),
		JSON.stringify([{ kind: "agent", how: "exit 127", stderr: "agent: no credentials", at }]),
	);
	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.connectors[0]?.failures).toEqual([
		{
			kind: "agent",
			how: "exit 127",
			stderr: "agent: no credentials",
			at: "2026-10-13T09:30:00.000Z",
		},
	]);
	expect(formatStatus(report)).toContain(
		"              Agent: failing (exit 127: agent: no credentials)",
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

test("status asks Chopin, without a token being made, whether each registered checkout's repository can have one, and says why not", async () => {
	let asked: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let { pathname } = new URL(request.url);
			if (pathname === "/api/connector/machine") return Response.json({ login: "ada" });
			if (pathname !== "/api/connector/github-token") return new Response(null, { status: 404 });
			let body = await request.json() as { repository: string };
			asked.push(body);
			if (body.repository === "octo-org/score") return Response.json({ ok: true });
			if (body.repository === "octo-org/old") {
				// A Chopin from before the check refuses what it doesn't know.
				return Response.json({ error: "invalid-request" }, { status: 400 });
			}
			return Response.json({ error: "app-cannot-push" }, { status: 403 });
		},
	});
	try {
		let url = `http://127.0.0.1:${server.port}`;
		let { directory, host } = await machine(url);
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({
				connect: {
					server: url,
					command: ["agent"],
					planners: [],
					plannerCommand: [],
					checkouts: {
						"octo-org/score": "/work/score",
						"octo-org/site": "/work/site",
						"octo-org/old": "/work/old",
					},
				},
			}),
		);
		let report = await collectStatus({ directory, server: url, source: "config", host });
		expect(asked).toEqual(expect.arrayContaining([
			{ repository: "octo-org/score", purpose: "check" },
			{ repository: "octo-org/site", purpose: "check" },
		]));
		expect(report.github).toEqual({
			"octo-org/score": "ok",
			"octo-org/site": "app-cannot-push",
			"octo-org/old": "unknown",
		});
		let text = formatStatus(report).join("\n");
		expect(text).toContain(
			"octo-org/site at /work/site; Chopin's GitHub App can't write to octo-org/site",
		);
		expect(text).not.toContain("own GitHub login for it");
		// Unpaired, nothing is asked.
		let unpaired = await machine();
		let none = await collectStatus({
			directory: unpaired.directory,
			server: url,
			source: "config",
			host: unpaired.host,
		});
		expect(none.github).toEqual({});
	} finally {
		server.stop(true);
	}
});

test("status names a built-in agent by its --agent id, with the command it runs", async () => {
	let { directory, host } = await machine();
	let runs = {
		server: "https://chopin.example",
		checkouts: { "octo-org/score": "/work/score" },
		agent: "atomic",
		command: ["/usr/bin/atomic-acp", "--", "--package", "/x"],
		planners: [],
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
		"            runs --agent atomic (/usr/bin/atomic-acp -- --package /x) with checkouts "
			+ "/work/score, on https://chopin.example",
	);
});

test("status lists the Planners' disks and the finished runs kept, with their size", async () => {
	let { directory, host } = await machine();
	let runs = join(directory, "runs");
	await mkdir(runs, { recursive: true });
	// One run's agent's state, and the worktree an earlier release made for another.
	for (let [id, kept] of [["a", "a.agent"], ["b", "b"]]) {
		await mkdir(join(runs, kept!));
		await writeFile(join(runs, kept!, "file.txt"), "x".repeat(64 * 1024));
		await writeFile(
			join(runs, `${id}.json`),
			JSON.stringify({ id, state: "finished", finished: 1 }),
		);
	}
	// A run this process has going, and one whose worktree retention already removed.
	await mkdir(join(runs, "going"));
	await writeFile(
		join(runs, "going.json"),
		JSON.stringify({
			id: "going",
			state: "accepted",
			pid: process.pid,
			processStart: (await processStart()(process.pid))!.id,
		}),
	);
	await writeFile(join(runs, "spike.json"), JSON.stringify({ id: "spike", state: "finished" }));
	let planner = join(directory, "planners", "octo-org", "score", "D_1");
	await mkdir(dirname(planner), { recursive: true });
	await writeFile(`${planner}.disk`, "");
	// Its token folder, beside it, is no Planner of its own.
	await mkdir(tokenFolder(planner), { recursive: true });
	// A worktree an earlier release made for a Planner, which nothing uses now.
	let earlier = join(directory, "planners", "octo-org", "score", "D_0");
	await mkdir(earlier, { recursive: true });
	// The folder for a Planner that has yet to make its disk.
	await mkdir(join(directory, "planners", "octo-org", "other"), { recursive: true });

	let report = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(report.plannerDisks).toEqual([
		{ path: earlier, repository: "octo-org/score", document: "D_0", earlier: true },
		{ path: `${planner}.disk`, repository: "octo-org/score", document: "D_1" },
	]);
	expect(report.runs).toEqual({ kept: 2, running: 1, bytes: expect.any(Number) });
	expect(report.runs.bytes).toBeGreaterThanOrEqual(2 * 64 * 1024);
	let text = formatStatus(report);
	expect(text).toContainEqual(
		expect.stringMatching(/^Runs: {7}2 finished runs kept \(\d+(\.\d)? (kB|MB)\), 1 running$/),
	);
	expect(text).toContain(
		`Planners:   ${earlier} (octo-org/score, document D_0; an earlier chopin's worktree, which `
			+ "nothing uses now)",
	);
	expect(text).toContain(`            ${planner}.disk (octo-org/score, document D_1)`);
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
	expect(text).toContain(`Machine:    not paired with ${server.url}; run \`${SELF} pair\``);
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
			+ `Run \`${SELF} pair\`.`,
	);

	using outdated = chopin(() =>
		Response.json({ error: CONNECTOR_UPDATE_REQUIRED, message: "Run `chopin update 0.2.0`." }, {
			status: 409,
		})
	);
	let old = await machine(outdated.url);
	expect((await collectStatus({ ...old, server: outdated.url, source: "config" })).machine)
		.toMatchObject({
			check: "update-required",
			accepted: false,
			detail: "Run `chopin update 0.2.0`.",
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
	"chopin status --json reads the base dir it is given and prints the report",
	async () => {
		using server = chopin(() => Response.json({ id: "m1", label: "build-box", login: "ada" }));
		let { directory, host } = await machine(server.url);
		let child = Bun.spawn([
			process.execPath,
			"--no-env-file",
			join(import.meta.dir, "testing", "chopin-on-host.ts"),
			"status",
			"--json",
			"--base-dir",
			directory,
		], {
			env: { PATH: process.env.PATH, HOME: host.home, CHOPIN_URL: server.url },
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
			"--base-dir",
			directory,
		], { env: { PATH: process.env.PATH, HOME: host.home }, stdout: "pipe", stderr: "pipe" });
		let [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		expect(code).toBe(0);
		expect(stdout).toContain(`Server:     ${server.url} (saved by chopin connect)\n`);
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
	let running = await status({ engine: "nvx", hypervisor: "kvm" });
	// And that its images are built on a disk of their own, which tools with large installs look for.
	expect(running.report.sandbox).toEqual({ engine: "nvx", hypervisor: "kvm", imageBuild: "disk" });
	expect(running.text).toContain("Agents:     Each agent in its own microVM (NVX on KVM)");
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
		reason: "Your user can't read and write /dev/kvm.",
		fix: "sudo usermod -aG kvm $USER",
	};
	let refused = await status(none);
	expect(refused.report.sandbox).toEqual(none);
	expect(refused.text).toContain(
		"Agents:     Can't run here: Your user can't read and write /dev/kvm.",
	);
	expect(refused.text).toContain("            Fix: sudo usermod -aG kvm $USER");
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
			smbNtlm: { state: "blocked", exceptions: ["nas.example.com"], changedByChopin: true },
		}),
	});
	let text = formatStatus(report).join("\n");
	expect(text).toContain("Session helper: running (0.1.0)");
	expect(text).toContain("Checkout projection: installed");
	expect(text).toContain(
		"Projected File System: off, so a Planner can't read your checkout. Run `chopin windows setup`.",
	);
	expect(text).toContain(
		"NTLM sign-ins to file shares: refused, except to nas.example.com; chopin windows setup --block-ntlm did this, and `chopin windows allow-ntlm` puts back what was there before",
	);
	expect(text).toContain("Teammates' launches: not taken here.");
	// Nothing of it anywhere but Windows.
	let elsewhere = await collectStatus({ directory, server: "https://x", source: "config", host });
	expect(formatStatus(elsewhere).join("\n")).not.toContain("Session helper");
});

/** What the Windows setup says of a machine whose chopin Windows signs no one in for at boot. */
const NO_AUTO_LOGON = async () => ({
	helper: { running: true as const, version: "0.1.0" },
	projection: true,
	projectedFileSystem: true,
	smbNtlm: { state: "blocked" as const, exceptions: [], changedByChopin: false },
	signIn: { account: "VM1\\chopin", computer: "VM1", session: 1 },
});

test("a Windows pool machine's status says when chopin's sign-in isn't Windows' own at boot", async () => {
	let { directory, host } = await machine();
	let windows = NO_AUTO_LOGON;
	let text = async () =>
		formatStatus(
			await collectStatus({ directory, server: "https://x", source: "config", host, windows }),
		).join("\n");
	// A person's own machine: they sign in themselves.
	expect(await text()).not.toContain("Sign-in:");
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			connect: { server: "https://x", command: ["agent"], planners: [], pool: true },
		}),
	);
	expect(await text()).toContain(
		"Sign-in: Windows signs no one in by itself when it starts, so after a restart this pool machine runs nothing until someone signs in as VM1\\chopin.",
	);
});
