import { afterEach, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createServer } from "node:net";
import type { Server as NetServer } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ConnectorStopped, failureCause, failureKind, serveWork } from "./connection";
import { PAIR_AGAIN, register } from "./machine";
import { ConnectorError, refusalCode, remote, reportOnRequests } from "./mcp";
import { delay } from "./reconnect";
import { createOutput } from "./output";
import { redacted } from "./terminal-text";

type Tool = (args: Record<string, unknown>) => unknown | Promise<unknown>;

/**
 * A fake Chopin connector endpoint; a tool that throws answers as an MCP tool error. With `token`,
 * any other bearer is refused as a restarted server refuses a connection it forgot.
 */
function chopin(tools: Record<string, Tool>, port = 0, token?: string) {
	let calls: string[] = [];
	/** What each request reported of the machine's resources. */
	let reported: Array<string | null> = [];
	/** The ids of requests the connector cancelled. */
	let cancelled: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		async fetch(request) {
			let message = await request.clone().json().catch(() => undefined) as
				| { method?: string; params?: { requestId?: unknown } }
				| undefined;
			if (message?.method === "notifications/cancelled") cancelled.push(message.params?.requestId);
			reported.push(request.headers.get("chopin-connector-resources"));
			if (token && request.headers.get("authorization") !== `Bearer ${token}`) {
				return Response.json({ error: "connection-unavailable" }, { status: 409 });
			}
			let mcp = new Server({ name: "fake-chopin", version: "1" }, { capabilities: { tools: {} } });
			mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
			mcp.setRequestHandler(CallToolRequestSchema, async request => {
				let name = request.params.name;
				calls.push(name);
				try {
					let value = await (tools[name] ?? (() => ({})))(request.params.arguments ?? {});
					return { content: [{ type: "text", text: JSON.stringify(value) }] };
				} catch (error) {
					return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
				}
			});
			let transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await mcp.connect(transport);
			return transport.handleRequest(request);
		},
	});
	servers.push(server);
	return { server, calls, cancelled, reported, url: `http://127.0.0.1:${server.port}` };
}
let servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
	await Promise.all(servers.map(server => server.stop(true)));
	servers = [];
});

function terminal() {
	let text = "";
	let stream = { isTTY: false, write: (value: string) => text += value };
	return { output: createOutput(stream, stream, {}), text: () => text };
}

function listening(server: NetServer) {
	return (server.address() as { port: number }).port;
}

test("a server restart mid-wait reconnects after a backoff and receives the next work", async () => {
	let waiting = Promise.withResolvers<void>();
	let first = chopin({
		wait_for_work: () => {
			waiting.resolve();
			return new Promise(() => {});
		},
	});
	let port = first.server.port;
	let second: ReturnType<typeof chopin> | undefined;
	let abort = new AbortController();
	let delays: number[] = [];
	let ran: unknown[] = [];
	let { output, text } = terminal();
	let serving = serveWork({
		connect: () => remote(first.url, "token"),
		signal: abort.signal,
		output,
		random: () => 0.5,
		async sleep(ms) {
			delays.push(ms);
			// The server is back once the connector starts backing off.
			second ??= chopin({
				wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
				claim_experiment: args => ({ claimed: args.id }),
			}, port);
		},
		async run(_api, kind, claim) {
			ran.push([kind, claim]);
			abort.abort();
		},
	});
	await waiting.promise;
	await first.server.stop(true);
	await serving;
	expect(ran).toEqual([["experiment", { claimed: "work-1" }]]);
	// No answer had come on the connection that dropped, so it backed off before trying again.
	expect(delays).toEqual([500]);
	expect(second!.calls).toEqual(["wait_for_work", "claim_experiment", "disconnect_workspace"]);
	expect(text()).toContain("Lost the connection to Chopin");
	expect(text()).toContain("Reconnecting in 1s");
	expect(text()).toContain("✓ Reconnected.");
});

test("a connector that takes a base build sends heartbeats without taking document work", async () => {
	let heartbeat = Promise.withResolvers<void>();
	let fake = chopin({
		wait_for_work: args => {
			expect(args.planners).toBeUndefined();
			heartbeat.resolve();
			return { id: "a-build", kind: "implementation" };
		},
	});
	let claims = 0;
	let builds = 0;
	let { output } = terminal();
	await serveWork({
		connect: () => remote(fake.url, "token"),
		signal: AbortSignal.timeout(3000),
		output,
		async claimBuilder() {
			claims++;
			return async () => {
				await heartbeat.promise;
				builds++;
			};
		},
		planners: {
			running: () => [],
			assign: () => {
				throw new Error("A builder started a Planner.");
			},
		},
		run: async () => {
			throw new Error("A builder started document work.");
		},
	});
	expect(claims).toBe(1);
	expect(builds).toBe(1);
	expect(fake.calls).toEqual(["wait_for_work", "disconnect_workspace"]);
});

test("a base build claimed after work polling starts leaves both document polls", async () => {
	let ordinary = Promise.withResolvers<void>();
	let hold = Promise.withResolvers<void>();
	let fake = chopin({
		wait_for_work: args => {
			if (Array.isArray(args.planners)) return hold.promise;
			if (claims === 1) return hold.promise;
			ordinary.resolve();
			return { waiting: true };
		},
	});
	let abort = AbortSignal.timeout(3000);
	let claims = 0;
	let builds = 0;
	let { output } = terminal();
	try {
		await serveWork({
			connect: () => remote(fake.url, "token"),
			signal: abort,
			output,
			sleep: () => Bun.sleep(5),
			async claimBuilder() {
				if (++claims === 1) return;
				return async () => {
					await ordinary.promise;
					builds++;
				};
			},
			planners: {
				running: () => [],
				assign: () => {
					throw new Error("A builder started a Planner.");
				},
			},
			run: async () => {
				throw new Error("A builder started document work.");
			},
		});
		expect(claims).toBe(2);
		expect(builds).toBe(1);
	} finally {
		hold.resolve();
	}
});

test("revocation, an upgrade and lost access stop at once with a message for the terminal", async () => {
	let refusals: Array<[Tool, string]> = [
		[() => {
			throw new Error("machine-revoked: revoked");
		}, `Chopin no longer accepts this machine, so it stays stopped. ${PAIR_AGAIN}`],
		[
			() => {
				throw new Error("machine-reauthorize: rejected");
			},
			`GitHub no longer accepts this machine's authorization, so it stays stopped. ${PAIR_AGAIN}`,
		],
		[() => {
			throw new Error("connector-update-required: protocol 1 is too old");
		}, "This Chopin server needs a newer connector. Update it, then connect again."],
		[() => {
			throw new Error("repository-forbidden: repository-forbidden");
		}, "Chopin refused the connection: you no longer have push access to this repository."],
	];
	for (let [refuse, message] of refusals) {
		let fake = chopin({ wait_for_work: refuse });
		let slept = 0;
		let { output } = terminal();
		await expect(serveWork({
			connect: () => remote(fake.url, "token"),
			signal: new AbortController().signal,
			output,
			sleep: async () => void slept++,
			run: async () => {},
		})).rejects.toThrow(message);
		expect(slept).toBe(0);
		expect(fake.calls).toEqual(["wait_for_work"]);
	}
});

test("a refused HTTP call for a revoked machine stops without retrying", async () => {
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ error: "machine-revoked" }, { status: 401 }),
	});
	servers.push(server);
	let { output } = terminal();
	await expect(serveWork({
		connect: () => remote(`http://127.0.0.1:${server.port}`, "token"),
		signal: new AbortController().signal,
		output,
		sleep: () => Promise.reject(new Error("retried")),
		run: async () => {},
	})).rejects.toThrow(`Chopin no longer accepts this machine, so it stays stopped. ${PAIR_AGAIN}`);
});

test("Ctrl-C while backing off exits at once", async () => {
	let abort = new AbortController();
	let { output, text } = terminal();
	let serving = serveWork({
		// Nothing listens on port 1, so every attempt is refused.
		connect: () => remote("http://127.0.0.1:1", "token"),
		signal: abort.signal,
		output,
		// A backoff of a day, which only Ctrl-C can cut short.
		sleep: (_ms, signal) => delay(86_400_000, signal),
		run: async () => {},
	});
	while (!text().includes("Reconnecting in")) await Bun.sleep(5);
	abort.abort();
	await serving;
});

test("an unreachable Chopin is named by its HTTP status or network error, never an empty cause", async () => {
	// A gateway in front of a restarting server answers with no body.
	let gateway = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response(null, { status: 502 }),
	});
	servers.push(gateway);
	let reset = createServer(socket => socket.on("data", () => socket.resetAndDestroy()));
	await new Promise<void>(resolve => reset.listen(0, "127.0.0.1", resolve));
	let lines = [];
	for (let url of [`http://127.0.0.1:${gateway.port}`, `http://127.0.0.1:${listening(reset)}`]) {
		let abort = new AbortController();
		let { output, text } = terminal();
		await serveWork({
			connect: signal => remote(url, "token", signal),
			signal: abort.signal,
			output,
			sleep: async () => abort.abort(),
			run: async () => {},
		});
		lines.push(text().split("\n")[0]);
	}
	reset.close();
	expect(lines).toEqual([
		"… Can't reach Chopin (HTTP 502).",
		"… Can't reach Chopin (ECONNRESET: The socket connection was closed unexpectedly).",
	]);
});

test("a Chopin that never answers times out each attempt so the backoff advances", async () => {
	// It accepts the connection and then says nothing, as a host lost mid-handshake does.
	let sockets: Array<{ destroy(): void }> = [];
	let silent = createServer(socket => sockets.push(socket));
	await new Promise<void>(resolve => silent.listen(0, "127.0.0.1", resolve));
	let abort = new AbortController();
	let { output, text } = terminal();
	let waits: number[] = [];
	await serveWork({
		connect: signal => remote(`http://127.0.0.1:${listening(silent)}`, "token", signal),
		signal: abort.signal,
		output,
		connectTimeoutMs: 50,
		random: () => 0.5,
		sleep: async ms => {
			waits.push(ms);
			if (waits.length === 3) abort.abort();
		},
		run: async () => {},
	});
	for (let socket of sockets) socket.destroy();
	silent.close();
	expect(waits).toEqual([500, 1000, 2000]);
	expect(text()).toContain("… Can't reach Chopin (no answer within 0.05s).");
	expect(text()).toContain("Reconnecting in 1s.");
	expect(text()).toContain("Reconnecting in 2s.");
});

test("Ctrl-C while Chopin withholds its handshake exits at once", async () => {
	let entered = Promise.withResolvers<void>();
	let dropped = false;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			entered.resolve();
			await new Promise(resolve => request.signal.addEventListener("abort", resolve));
			dropped = true;
			return new Response(null, { status: 503 });
		},
	});
	servers.push(server);
	let abort = new AbortController();
	let serving = serveWork({
		connect: signal => remote(`http://127.0.0.1:${server.port}`, "token", signal),
		signal: abort.signal,
		output: terminal().output,
		run: async () => {},
	});
	await entered.promise;
	abort.abort();
	// Chopin never answers, so the connector is done only once Ctrl-C has dropped the request.
	await serving;
	await until(() => dropped);
});

test("Ctrl-C while a claim is withheld exits at once and gives the work back", async () => {
	let entered = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let fake = chopin({
		wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
		claim_experiment: async () => {
			entered.resolve();
			await release.promise;
			return { claimed: "work-1" };
		},
	});
	let abort = new AbortController();
	let ran = 0;
	let serving = serveWork({
		connect: signal => remote(fake.url, "token", signal),
		signal: abort.signal,
		output: terminal().output,
		run: async () => void ran++,
	});
	await entered.promise;
	abort.abort();
	// The claim is still withheld: the connector is done without waiting for it.
	await serving;
	release.resolve();
	await Bun.sleep(50);
	expect(ran).toBe(0);
	// Leaving interrupts whatever the server handed this connection meanwhile.
	expect(fake.calls).toEqual(["wait_for_work", "claim_experiment", "disconnect_workspace"]);
});

test("hours of long polls on one signal leave no listeners on it, and Ctrl-C cancels only the last", async () => {
	let polls = 0;
	let holding = Promise.withResolvers<void>();
	let fake = chopin({
		wait_for_work: () => {
			if (++polls <= 200) return {};
			holding.resolve();
			return new Promise(() => {});
		},
	});
	let abort = new AbortController();
	let serving = serveWork({
		connect: signal => remote(fake.url, "token", signal),
		signal: abort.signal,
		output: terminal().output,
		run: async () => {},
	});
	await holding.promise;
	// Only the poll in flight listens; the 200 that were answered have let go.
	expect(getEventListeners(abort.signal, "abort")).toHaveLength(1);
	abort.abort();
	await serving;
	await Bun.sleep(100);
	expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
	// At most the poll in flight is cancelled; leaving may close the connection before it lands.
	expect(fake.cancelled.length).toBeLessThanOrEqual(1);
});

test("each answer to the work poll brings the limits and sizes saved for the machine, none meaning the defaults, the Planner poll's are left, and each request says what it applies now", async () => {
	let planners = 0;
	let work = 0;
	let fake = chopin({
		wait_for_work: args => {
			if (Array.isArray(args.planners)) {
				planners++;
				if (planners === 1) return { kind: "planners", planners: [], resources: { cpus: 2 } };
				if (planners === 2) {
					return {
						waiting: true,
						resources: { cpus: 2, memoryMib: 4096, planner: { processors: 2, memoryMib: 2048 } },
					};
				}
			} else {
				work++;
				if (work === 1) return { waiting: true, resources: { memoryMib: 8192 } };
				// A Chopin from before, or one whose owner saved nothing.
				if (work === 2) return { waiting: true };
			}
			return new Promise(() => {});
		},
	});
	let heard: string[] = [];
	let all = Promise.withResolvers<void>();
	let abort = new AbortController();
	let applied = 0;
	reportOnRequests(() => ({ "chopin-connector-resources": `${++applied},1024,0,1,1024` }));
	try {
		let serving = serveWork({
			connect: signal => remote(fake.url, "token", signal),
			signal: abort.signal,
			output: terminal().output,
			run: async () => {},
			planners: { running: () => [], assign() {} },
			limits(saved) {
				heard.push(JSON.stringify(saved));
				if (heard.length === 2) all.resolve();
				return false;
			},
		});
		await all.promise;
		// Both of the Planner poll's answers have come once it asks a third time.
		await until(() => planners === 3);
		abort.abort();
		await serving;
	} finally {
		reportOnRequests();
	}
	// The Planner poll's answers bring them too, but only the work poll's, in order, are taken.
	expect(heard).toEqual(['{"memoryMib":8192}', "{}"]);
	// Read again for each request, so a change since is on the next.
	let values = fake.reported.map(value => value?.split(",")[0]);
	expect(values.length).toBeGreaterThan(4);
	expect(new Set(values).size).toBe(values.length);
});

test("a claim answered after Ctrl-C is given back, not run", async () => {
	let abort = new AbortController();
	let calls: string[] = [];
	let ran = 0;
	await serveWork({
		// A link that answers even after its signal aborted, as a reply already on the wire does.
		connect: async () =>
			({
				close: async () => {},
				tools: async () => ({ tools: [] }),
				invoke: async () => ({ content: [] }),
				async call(name: string) {
					calls.push(name);
					if (name === "wait_for_work") return { id: "work-1", kind: "experiment" };
					if (name === "claim_experiment") abort.abort();
					return {};
				},
			}) as unknown as Awaited<ReturnType<typeof remote>>,
		signal: abort.signal,
		output: terminal().output,
		run: async () => void ran++,
	});
	expect(ran).toBe(0);
	expect(calls).toEqual(["wait_for_work", "claim_experiment", "disconnect_workspace"]);
});

test("retries back off, are announced only at first, and start over after a minute up", async () => {
	let abort = new AbortController();
	let clock = 0;
	let delays: number[] = [];
	// How long each successful connection stays up before its long poll fails.
	let uptimes = [3_600_000, 1000];
	let fake = chopin({
		wait_for_work: async () => {
			let uptime = uptimes.shift();
			if (uptime === undefined) abort.abort();
			else clock += uptime;
			throw new Error("unavailable: restarting");
		},
	});
	// Attempts in order: refused (x) or let through (o).
	let script = [..."xxxo", ..."xxo", ..."xxxxxo"];
	let { output, text } = terminal();
	await serveWork({
		async connect() {
			if (script.shift() === "x") {
				throw Object.assign(new TypeError("Unable to connect."), { code: "ConnectionRefused" });
			}
			return remote(fake.url, "token");
		},
		signal: abort.signal,
		output,
		random: () => 0.999_999,
		now: () => clock,
		async sleep(ms) {
			delays.push(ms);
			clock += ms;
		},
		run: async () => {},
	});
	expect(delays).toEqual([
		// Unreachable at start: the ladder climbs.
		999,
		1_999,
		3_999,
		// Up for an hour, then dropped: once at once, then the ladder from its start.
		999,
		1_999,
		// Up for a second only: the ladder keeps climbing.
		3_999,
		7_999,
		15_999,
		31_999,
		63_999,
		127_999,
	]);
	let lines = text().split("\n");
	expect(lines.filter(line => line.includes("Can't reach Chopin"))).toHaveLength(1);
	expect(lines.filter(line => line.includes("Lost the connection"))).toHaveLength(2);
	// Three announcements per outage, then one line saying it keeps trying.
	expect(lines.filter(line => line.includes("Reconnecting"))).toHaveLength(9);
	expect(lines.filter(line => line.includes("Still reconnecting"))).toHaveLength(1);
	expect(lines.filter(line => line.includes("Reconnected"))).toHaveLength(3);
});

test("a run's reports reach a restarted server through a fresh connection", async () => {
	let first = chopin({
		wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
		claim_experiment: () => ({}),
	});
	let port = first.server.port;
	let abort = new AbortController();
	let connects = 0;
	let second: ReturnType<typeof chopin> | undefined;
	let attempts: string[] = [];
	await serveWork({
		// Each connection registers anew and gets its own token, as after a server restart.
		connect: () => remote(first.url, `token-${++connects}`),
		signal: abort.signal,
		output: terminal().output,
		// The work poll the restart broke waits out its whole backoff, so the run ends first: with a
		// short one, it could ask the new connection for work before the run's last report, which is
		// right, but not what this looks at.
		random: () => 0.999,
		async run(api) {
			await first.server.stop(true);
			second = chopin({ renew_experiment: () => ({ accepted: true }) }, port, "token-2");
			// The first renewal still goes to the connection the server forgot.
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					await api.call("renew_experiment", { id: "work-1" });
					attempts.push("ok");
				} catch {
					attempts.push("failed");
				}
			}
			abort.abort();
		},
	});
	expect(attempts).toEqual(["failed", "ok"]);
	expect(connects).toBe(2);
	expect(second!.calls).toEqual(["renew_experiment", "disconnect_workspace"]);
});

test("a connection dropped during a run is said in the terminal, and so is registering again", async () => {
	let flaky = true;
	let fake = chopin({
		wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
		claim_experiment: () => ({}),
		renew_experiment() {
			if (!flaky) return { accepted: true };
			flaky = false;
			throw new Error("unavailable: Chopin is busy");
		},
	});
	let abort = new AbortController();
	let connects = 0;
	let { output, text } = terminal();
	let renewed: string[] = [];
	await serveWork({
		connect: () => remote(fake.url, `token-${++connects}`),
		signal: abort.signal,
		output,
		async run(api) {
			for (let attempt = 0; attempt < 2; attempt++) {
				renewed.push(
					await api.call("renew_experiment", { id: "work-1" }).then(
						() => "ok",
						() => "failed",
					),
				);
			}
			abort.abort();
		},
	});
	expect(renewed).toEqual(["failed", "ok"]);
	expect(connects).toBe(2);
	let lines = text().split("\n");
	expect(lines).toContain(
		"  … Lost the connection to Chopin during a run (unavailable). Registering this machine "
			+ "again; the agent keeps working.",
	);
	expect(lines).toContain("  ✓ Registered this machine with Chopin again; the run goes on.");
});

test("a run's call that waits for a new connection gives up when its signal aborts", async () => {
	let first = chopin({
		wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
		claim_experiment: () => ({}),
		renew_experiment: () => {
			throw new Error("unavailable: restarting");
		},
	});
	let connects = 0;
	let abort = new AbortController();
	let failure: unknown;
	await serveWork({
		// The server accepts the reconnect but never answers it.
		connect: () => ++connects === 1 ? remote(first.url, "token") : new Promise(() => {}),
		signal: abort.signal,
		output: terminal().output,
		async run(api) {
			// A transient failure drops the connection, so the next call connects again.
			await api.call("renew_experiment", { id: "work-1" }).catch(() => {});
			// The reconnect never answers, so only the call's own time limit can end it.
			failure = await api.call("renew_experiment", { id: "work-1" }, AbortSignal.timeout(100))
				.catch(error => error);
			abort.abort();
		},
	});
	expect(connects).toBe(2);
	expect((failure as Error).name).toBe("TimeoutError");
});

/** A server that answers every request with one HTTP refusal. */
function refusing(status: number, error: string) {
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ error }, { status }),
	});
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

test("a restarted server that no longer knows the connection stops it within two minutes", async () => {
	let url = refusing(409, "connection-unavailable");
	let clock = 0;
	let { output } = terminal();
	await expect(serveWork({
		connect: () => remote(url, "token"),
		signal: new AbortController().signal,
		output,
		random: () => 0.999_999,
		now: () => clock,
		async sleep(ms) {
			clock += ms;
		},
		run: async () => {},
	})).rejects.toThrow("Chopin no longer recognizes this connection (it may have restarted).");
	expect(clock).toBe(120_000);
});

test("a server answering 503 keeps the connector retrying past two minutes", async () => {
	let url = refusing(503, "unavailable");
	let abort = new AbortController();
	let clock = 0;
	await serveWork({
		connect: () => remote(url, "token"),
		signal: abort.signal,
		output: terminal().output,
		random: () => 0.999_999,
		now: () => clock,
		async sleep(ms) {
			clock += ms;
			if (clock > 600_000) abort.abort();
		},
		run: async () => {},
	});
	expect(clock).toBeGreaterThan(600_000);
});

test("a connection failure's cause never shows credentials from the error", () => {
	let reset = Object.assign(
		new Error("connect via https://alice:supersecret@proxy.example.test:8080/ failed. More detail"),
		{ code: "ECONNRESET" },
	);
	expect(failureCause(reset)).toBe(
		"ECONNRESET: connect via https://[redacted]@proxy.example.test:8080/ failed",
	);
	let wrapped = new TypeError("fetch failed", {
		cause: new Error(
			"token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 and Bearer abcdef0123456789xyz rejected",
		),
	});
	let text = failureCause(wrapped);
	expect(text).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
	expect(text).not.toContain("abcdef0123456789xyz");
});

test("a failure's kind is its HTTP status, server code or network code, however it is wrapped", () => {
	let kinds = [
		new ConnectorError("http-502", "Chopin refused the request (http-502).", 502),
		new ConnectorError("unavailable", "Chopin refused the request (unavailable).", 503),
		new StreamableHTTPError(502, "Error POSTing to endpoint: <html>Bad Gateway</html>"),
		Object.assign(new TypeError("Unable to connect."), { code: "ConnectionRefused" }),
	].map(error => failureKind(new Error("Re-registering failed", { cause: error })));
	expect(kinds).toEqual(["HTTP 502", "HTTP 503 unavailable", "HTTP 502", "ConnectionRefused"]);
	// Never the message, whatever it holds.
	expect(failureKind(new Error("Bad gateway for Bearer chopin_r_secretsecretsecret"))).toBe(
		"no answer",
	);
});

test("a VM's attested identity, a JSON web token, is masked wherever chopin prints text", () => {
	let jwt = `eyJhbGciOiJSUzI1NiIsImtpZCI6IngifQ.${"eyJ0aWQiOiJ0In0".repeat(3)}.${
		"Zx9_-".repeat(9)
	}`;
	expect(redacted(`pairing with ${jwt} failed`)).toBe("pairing with [redacted] failed");
});

test("machine, Planner, pairing key and build run tokens are masked wherever chopin prints text", () => {
	for (
		let prefix of [
			"chopin_m_",
			"chopin_p_",
			"chopin_k_",
			"chopin_r_",
			// A pool pairing key, a pool status or scaler token, a token for Chopin's tools in either
			// version, one for its git or models, and an AI launch's own credential.
			"chopin_pk_",
			"chopin_ps_",
			"chopin_sc_",
			"chopin_mcp_",
			"chopin_mcp2_",
			"chopin_git_",
			"chopin_ai2_",
			"chopin_launch_",
		]
	) {
		let token = `${prefix}${"Zx9_-".repeat(9).slice(0, 43)}`;
		expect(redacted(`ran chopin connect --key ${token} -- agent`)).toBe(
			"ran chopin connect --key [redacted] -- agent",
		);
	}
});

/**
 * A connection whose answers a test gives: each work poll takes the next answer `offer` queued,
 * or waits for one, and an Error queued is thrown; `claim` answers each claim. Every call is
 * recorded with its arguments.
 */
function scripted(claim: Tool = args => ({ claimed: args.id })) {
	let calls: Array<[string, Record<string, unknown>]> = [];
	let answers: unknown[] = [];
	let polls: Array<(answer: unknown) => void> = [];
	let planners: Array<(answer: unknown) => void> = [];
	let api = {
		close: async () => {},
		tools: async () => ({ tools: [] }),
		invoke: async () => ({ content: [] }),
		async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
			calls.push([name, args]);
			if (name === "wait_for_work") {
				let waiting = Array.isArray(args.planners) ? planners : polls;
				let answer = waiting === polls && answers.length
					? answers.shift()
					: await new Promise((resolve, reject) => {
						waiting.push(resolve);
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
				if (answer instanceof Error) throw answer;
				return answer;
			}
			if (name.startsWith("claim_")) return claim(args);
			return {};
		},
	} as unknown as Awaited<ReturnType<typeof remote>>;
	return {
		api,
		calls,
		offer(answer: unknown) {
			let poll = polls.shift();
			if (poll) poll(answer);
			else answers.push(answer);
		},
		/** Answers the Planner poll in flight. */
		tell(answer: unknown) {
			planners.shift()?.(answer);
		},
		polls: () => calls.filter(([name, args]) => name === "wait_for_work" && !args.planners).length,
		claimed: () => calls.filter(([name]) => name.startsWith("claim_")).map(([, args]) => args),
	};
}

/** Runs a test ends or fails one by one, by the id each was claimed with. */
function runs() {
	let going = new Map<string, PromiseWithResolvers<void>>();
	let links = new Map<string, { call(name: string, args: Record<string, unknown>): unknown }>();
	let most = 0;
	return {
		async run(api: unknown, _kind: unknown, claim: unknown) {
			let id = (claim as { claimed: string }).claimed;
			let gate = Promise.withResolvers<void>();
			going.set(id, gate);
			links.set(id, api as { call(name: string, args: Record<string, unknown>): unknown });
			most = Math.max(most, going.size);
			try {
				await gate.promise;
			} finally {
				going.delete(id);
			}
		},
		/** A report the run sends, as its heartbeat does. */
		report: (id: string) => links.get(id)!.call("renew_implementation_build", { id }),
		end: (id: string) => going.get(id)!.resolve(),
		fail: (id: string, error: unknown) => going.get(id)!.reject(error),
		going: () => [...going.keys()],
		most: () => most,
	};
}

async function until(check: () => boolean) {
	for (let tries = 0; tries < 500 && !check(); tries++) await Bun.sleep(2);
	expect(check()).toBe(true);
}

function build(id: string, documentId?: string) {
	return { id, kind: "implementation", ...(documentId ? { documentId } : {}) };
}

test("builds run side by side, as many as the machine runs at once, and the next is claimed as one ends", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let waits: number[] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		run: work.run,
		async sleep(ms, signal) {
			waits.push(ms);
			await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		},
	});
	for (let id of ["b1", "b2", "b3"]) chopin.offer(build(id, `doc-${id}`));
	await until(() => work.going().length === 2 && waits.length === 1);
	// Full: the third build offered is left, and asked for again once one ends.
	expect(chopin.claimed()).toEqual([
		{ id: "b1", documentId: "doc-b1" },
		{ id: "b2", documentId: "doc-b2" },
	]);
	expect(waits).toEqual([1000]);
	expect(chopin.polls()).toBe(3);
	work.end("b1");
	await until(() => chopin.polls() === 4);
	chopin.offer(build("b3", "doc-b3"));
	await until(() => work.going().includes("b3"));
	expect(work.going()).toEqual(["b2", "b3"]);
	expect(work.most()).toBe(2);
	abort.abort();
	work.end("b2");
	work.end("b3");
	await serving;
	expect(chopin.calls.at(-1)?.[0]).toBe("disconnect_workspace");
});

test("a claim names the document only when Chopin's offer did, and never for an investigation", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 3,
		run: work.run,
	});
	// A Chopin from before names no document.
	chopin.offer(build("b1"));
	chopin.offer({ ...build("b2"), documentId: 7 });
	await until(() => work.going().length === 2);
	work.end("b1");
	work.end("b2");
	await until(() => work.going().length === 0);
	chopin.offer({ id: "e1", kind: "experiment", documentId: "doc-e1" });
	await until(() => work.going().includes("e1"));
	abort.abort();
	work.end("e1");
	await serving;
	expect(chopin.claimed()).toEqual([{ id: "b1" }, { id: "b2" }, { id: "e1" }]);
	expect(chopin.calls.filter(([name]) => name === "claim_experiment")).toHaveLength(1);
});

test("an investigation runs alone, whatever the machine's builds at once", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 4,
		run: work.run,
	});
	chopin.offer({ id: "e1", kind: "experiment" });
	await until(() => work.going().includes("e1") && chopin.polls() === 2);
	// The poll that waits beside it brings a build, which is left until the investigation ends.
	chopin.offer(build("b1", "doc-1"));
	await Bun.sleep(20);
	expect(chopin.claimed()).toEqual([{ id: "e1" }]);
	work.end("e1");
	await until(() => chopin.polls() === 3);
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1"));
	abort.abort();
	work.end("b1");
	await serving;
});

test("an investigation offered while builds run is left until they have ended", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 3,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	chopin.offer({ id: "e1", kind: "experiment" });
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	await Bun.sleep(20);
	// Asked for nothing more, and claimed nothing beside the build.
	expect(chopin.polls()).toBe(2);
	expect(chopin.claimed()).toEqual([{ id: "b1", documentId: "doc-1" }]);
	work.end("b1");
	await until(() => chopin.polls() === 3);
	chopin.offer({ id: "e1", kind: "experiment" });
	await until(() => work.going().includes("e1"));
	abort.abort();
	work.end("e1");
	await serving;
});

test("fewer builds at once only stops new claims, and work offered after the drop is left to be offered again", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let slots = 2;
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => slots,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	// Its owner lowers it while the second poll waits, whose answer then finds no room.
	slots = 1;
	chopin.offer(build("b2", "doc-2"));
	await Bun.sleep(20);
	expect(work.going()).toEqual(["b1"]);
	expect(chopin.claimed()).toEqual([{ id: "b1", documentId: "doc-1" }]);
	expect(chopin.polls()).toBe(2);
	work.end("b1");
	await until(() => chopin.polls() === 3);
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().includes("b2"));
	expect(work.most()).toBe(1);
	abort.abort();
	work.end("b2");
	await serving;
});

test("the Planner poll names the withdrawn Planners still leaving, hands on those Chopin withdraws as they yield, and is asked again at once when what it names changes here", async () => {
	let chopin = scripted();
	let abort = new AbortController();
	let leaving: string[] = [];
	let changes = new AbortController();
	let assigned: unknown[][] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		run: async () => {},
		planners: {
			running: () => [],
			leaving: () => leaving,
			changed: () => changes.signal,
			assign: (...args: unknown[]) => void assigned.push(args),
		},
	});
	let plannerPolls = () =>
		chopin.calls.filter(([name, args]) => name === "wait_for_work" && !!args.planners)
			.map(([, args]) => args);
	await until(() => plannerPolls().length === 1);
	// Nothing leaving: the poll says nothing of it, as one from before it.
	expect(plannerPolls()[0]).toEqual({ planners: [] });

	chopin.tell({ kind: "planners", planners: [], stopped: { D_1: "idle" }, yielded: ["D_1", 7] });
	await until(() => assigned.length === 1);
	expect(assigned[0]).toEqual([[], { D_1: "idle" }, undefined, ["D_1"]]);

	// Withdrawn, its launch is still going here; once it changes, the poll is asked again at once.
	await until(() => plannerPolls().length === 2);
	let changed = () => {
		let now = changes;
		changes = new AbortController();
		now.abort();
	};
	leaving = ["D_1"];
	changed();
	await until(() => plannerPolls().length === 3);
	expect(plannerPolls()[2]).toEqual({ planners: [], leaving: ["D_1"] });
	leaving = [];
	changed();
	await until(() => plannerPolls().length === 4);
	expect(plannerPolls()[3]).toEqual({ planners: [] });
	abort.abort();
	await serving;
});

/** The Planner polls `chopin` was asked, with what each named. */
function plannerPolls(chopin: ReturnType<typeof scripted>) {
	return chopin.calls.filter(([name, args]) => name === "wait_for_work" && !!args.planners)
		.map(([, args]) => args);
}

/** What a Chopin from before answers a Planner poll naming `held`, its strict schema's refusal. */
const HELD_REFUSED = `[
  {
    "code": "unrecognized_keys",
    "keys": [
      "held"
    ],
    "path": [],
    "message": "Unrecognized key: \\"held\\""
  }
]`;

/** A machine running D_1 and D_2, D_2 stopped for good there, served over each of `opened` in turn. */
function heldPlanners(opened: Array<Awaited<ReturnType<typeof remote>> & { takesHeld?: boolean }>) {
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => opened.length > 1 ? opened.shift()! : opened[0]!,
		signal: abort.signal,
		output: terminal().output,
		run: async () => {},
		random: () => 0,
		planners: {
			running: () => ["D_1", "D_2"],
			held: () => ["D_2"],
			assign: () => {},
		},
	});
	return { serving, abort };
}

test("the Planner poll names held Planners apart over each connection made, as that connection's Chopin takes them, and as running otherwise", async () => {
	let first = scripted();
	let again = scripted();
	let older = scripted();
	// A Chopin that takes `held`; restarted as one that does too; then as one from before.
	let { serving, abort } = heldPlanners([
		{ ...first.api, takesHeld: true },
		{ ...again.api, takesHeld: true },
		older.api,
	]);
	await until(() => plannerPolls(first).length === 1);
	expect(plannerPolls(first)[0]).toEqual({ planners: ["D_1"], held: ["D_2"] });
	// It restarts: the poll in flight fails, and the next one is made for the connection made again,
	// which takes them too, so the held Planner is never named running to it.
	first.tell(new TypeError("fetch failed"));
	await until(() => plannerPolls(again).length === 1);
	expect(plannerPolls(again)[0]).toEqual({ planners: ["D_1"], held: ["D_2"] });
	// Restarted as one from before: it hears them as running, as before.
	again.tell(new TypeError("fetch failed"));
	await until(() => plannerPolls(older).length === 1);
	expect(plannerPolls(older)[0]).toEqual({ planners: ["D_1", "D_2"] });
	abort.abort();
	await serving;
});

test("a Chopin that refuses `held` as a field it doesn't know is asked again at once with them as running, over that connection only", async () => {
	let refusing = scripted();
	let later = scripted();
	let { serving, abort } = heldPlanners([
		{ ...refusing.api, takesHeld: true },
		{ ...later.api, takesHeld: true },
	]);
	await until(() => plannerPolls(refusing).length === 1);
	refusing.tell(new ConnectorError(refusalCode(HELD_REFUSED), HELD_REFUSED));
	await until(() => plannerPolls(refusing).length === 2);
	expect(plannerPolls(refusing)[1]).toEqual({ planners: ["D_1", "D_2"] });
	// The same connection goes on, naming them as running.
	refusing.tell({ waiting: true });
	await until(() => plannerPolls(refusing).length === 3);
	expect(plannerPolls(refusing)[2]).toEqual({ planners: ["D_1", "D_2"] });
	// A connection made again is asked as its own answer says.
	refusing.tell(new TypeError("fetch failed"));
	await until(() => plannerPolls(later).length === 1);
	expect(plannerPolls(later)[0]).toEqual({ planners: ["D_1"], held: ["D_2"] });
	abort.abort();
	await serving;
});

test("any other refusal of a Planner poll naming `held` ends serving as it would without it", async () => {
	let chopin = scripted();
	let { serving } = heldPlanners([{ ...chopin.api, takesHeld: true }]);
	await until(() => plannerPolls(chopin).length === 1);
	chopin.tell(new ConnectorError("document-locked", "document-locked: The document is locked."));
	expect(await serving.then(() => "served", error => (error as Error).name)).not.toBe("served");
	expect(plannerPolls(chopin)).toHaveLength(1);
});

test("a count the Planner poll brings is left, and the work poll's next answer brings it", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let slots = 1;
	let heard: unknown[] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => slots,
		run: work.run,
		planners: { running: () => [], assign() {} },
		limits(saved) {
			heard.push(saved);
			let before = slots;
			slots = saved.builds ?? 1;
			return slots !== before;
		},
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	await until(() =>
		chopin.calls.some(([name, args]) => name === "wait_for_work" && !!args.planners)
	);
	chopin.tell({ waiting: true, resources: { builds: 2 } });
	await Bun.sleep(20);
	expect(slots).toBe(1);
	expect(heard).toEqual([{}]);
	// Every save wakes the work poll, whose answer brings it.
	chopin.offer({ waiting: true, resources: { builds: 2 } });
	await until(() => slots === 2);
	chopin.offer({ ...build("b2", "doc-2"), resources: { builds: 2 } });
	await until(() => work.going().length === 2);
	abort.abort();
	work.end("b1");
	work.end("b2");
	await serving;
});

test("a full machine keeps one poll out, so a raised count saved in Chopin starts the next build", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let slots = 1;
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => slots,
		run: work.run,
		limits(saved) {
			let before = slots;
			slots = saved.builds ?? 1;
			return slots !== before;
		},
	});
	chopin.offer({ ...build("b1", "doc-1"), resources: {} });
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	// Its owner raises it: the poll out answers with what is saved now, and the next asks again.
	chopin.offer({ waiting: true, resources: { builds: 2 } });
	await until(() => chopin.polls() === 3);
	expect(slots).toBe(2);
	chopin.offer({ ...build("b2", "doc-2"), resources: { builds: 2 } });
	await until(() => work.going().length === 2);
	expect(chopin.claimed().map(args => args.id)).toEqual(["b1", "b2"]);
	abort.abort();
	work.end("b1");
	work.end("b2");
	await serving;
});

test("a full machine offered work it can't take waits longer each time before asking again", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let waits: number[] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 1,
		run: work.run,
		async sleep(ms) {
			waits.push(ms);
		},
	});
	chopin.offer(build("b1", "doc-1"));
	// Chopin holds one more than the machine runs, as before the next request reports the count.
	for (let offer = 0; offer < 6; offer++) chopin.offer(build("b2", "doc-2"));
	chopin.offer({ waiting: true });
	chopin.offer(build("b2", "doc-2"));
	await until(() => waits.length === 7);
	expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 1000]);
	expect(chopin.claimed().map(args => args.id)).toEqual(["b1"]);
	work.end("b1");
	await until(() => chopin.polls() === 10);
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().includes("b2"));
	abort.abort();
	work.end("b2");
	await serving;
});

test("a run that stops the connector ends its claims, and it stops once the other runs have ended", async () => {
	let chopin = scripted();
	let work = runs();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: new AbortController().signal,
		output: terminal().output,
		builds: () => 3,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().length === 2 && chopin.polls() === 3);
	let settled = false;
	serving.then(() => settled = true, () => settled = true);
	work.fail("b1", new ConnectorStopped("forgotten", "Chopin forgot this connection."));
	// The poll in flight brings work, which isn't claimed.
	chopin.offer(build("b3", "doc-3"));
	await Bun.sleep(30);
	expect(settled).toBe(false);
	expect(work.going()).toEqual(["b2"]);
	expect(chopin.claimed().map(args => args.id)).toEqual(["b1", "b2"]);
	work.end("b2");
	await expect(serving).rejects.toThrow("Chopin forgot this connection.");
});

test("Ctrl-C leaves only once every run has ended, then disconnects", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().length === 2);
	let settled = false;
	void serving.then(() => settled = true);
	abort.abort();
	work.end("b1");
	await Bun.sleep(20);
	expect(settled).toBe(false);
	expect(chopin.calls.some(([name]) => name === "disconnect_workspace")).toBe(false);
	work.end("b2");
	await serving;
	expect(chopin.calls.at(-1)?.[0]).toBe("disconnect_workspace");
});

test("a refused claim waits longer each time in a row, and a claim that lands starts over", async () => {
	let refusals = 3;
	let chopin = scripted(args => {
		if (refusals-- > 0) throw new ConnectorError("workspace-busy", "The workspace is busy.");
		return { claimed: args.id };
	});
	let work = runs();
	let abort = new AbortController();
	let waits: number[] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		run: work.run,
		async sleep(ms) {
			waits.push(ms);
		},
	});
	for (let attempt = 0; attempt < 4; attempt++) chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1"));
	expect(waits).toEqual([1000, 2000, 4000]);
	abort.abort();
	work.end("b1");
	await serving;
});

test("a poll that fails while runs go on waits for their reports to make the connection again, and never makes one beside it", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let connects = 0;
	let { output, text } = terminal();
	let serving = serveWork({
		connect: async () => {
			connects++;
			return chopin.api;
		},
		signal: abort.signal,
		output,
		builds: () => 2,
		random: () => 0,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	chopin.offer(new ConnectorError("unavailable", "Chopin is restarting.", 503));
	await Bun.sleep(30);
	// The poll waits for the run's next report, which registers this machine again.
	expect(connects).toBe(1);
	expect(chopin.polls()).toBe(2);
	await work.report("b1");
	await until(() => chopin.polls() === 3);
	expect(connects).toBe(2);
	expect(text()).toContain("Lost the connection to Chopin during a run (unavailable)");
	expect(text()).toContain("Registered this machine with Chopin again; the run goes on.");
	expect(text()).not.toContain("Reconnecting");
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().length === 2);
	abort.abort();
	work.end("b1");
	work.end("b2");
	await serving;
});

test("a lower count a late Planner poll answer brings never comes between the work poll's answers", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let slots = 1;
	let heard: Array<number | undefined> = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => slots,
		run: work.run,
		planners: { running: () => [], assign() {} },
		async sleep() {},
		limits(saved) {
			heard.push(saved.builds);
			let before = slots;
			slots = saved.builds ?? 1;
			return slots !== before;
		},
	});
	chopin.offer({ ...build("b1", "doc-1"), resources: { builds: 2 } });
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	await until(() =>
		chopin.calls.some(([name, args]) => name === "wait_for_work" && !!args.planners)
	);
	// Its owner lowers it, which the Planner poll's answer brings first, then raises it again: the
	// work poll's answers, which come in the order asked, are all that is taken, so the count never
	// goes back to one older than the newest heard.
	chopin.tell({ waiting: true, resources: { builds: 1 } });
	chopin.offer({ waiting: true, resources: { builds: 1 } });
	await until(() => slots === 1);
	chopin.tell({ waiting: true, resources: { builds: 2 } });
	chopin.offer({ ...build("b2", "doc-2"), resources: { builds: 1 } });
	await until(() => chopin.polls() === 4);
	expect(slots).toBe(1);
	expect(chopin.claimed().map(args => args.id)).toEqual(["b1"]);
	expect(heard).toEqual([2, 1, 1]);
	chopin.offer({ ...build("b2", "doc-2"), resources: { builds: 2 } });
	await until(() => work.going().includes("b2"));
	abort.abort();
	work.end("b1");
	work.end("b2");
	await serving;
});

test("a claim refused as about its work, such as an archived document, is left and the next work claimed", async () => {
	let refusals = ["document-archived", "build-expired", "build-inactive", "not-found"];
	let chopin = scripted(args => {
		let code = refusals.shift();
		if (code) throw new ConnectorError(code, `Chopin refused the claim (${code}).`, 409);
		return { claimed: args.id };
	});
	let work = runs();
	let abort = new AbortController();
	let waits: number[] = [];
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		run: work.run,
		async sleep(ms) {
			waits.push(ms);
		},
	});
	for (let id of ["gone-1", "gone-2", "gone-3", "gone-4", "b1"]) {
		chopin.offer(build(id, `doc-${id}`));
	}
	await until(() => work.going().includes("b1"));
	expect(waits).toEqual([1000, 2000, 4000, 8000]);
	expect(chopin.claimed().map(args => args.id)).toEqual([
		"gone-1",
		"gone-2",
		"gone-3",
		"gone-4",
		"b1",
	]);
	abort.abort();
	work.end("b1");
	await serving;
});

test("a claim whose answer was lost is sent again, the same, on the connection made again, before any poll", async () => {
	let lost = true;
	let chopin = scripted(args => {
		if (lost) {
			lost = false;
			throw new ConnectorError("unavailable", "Chopin is restarting.", 503);
		}
		return { claimed: args.id };
	});
	let work = runs();
	let abort = new AbortController();
	let connects = 0;
	let serving = serveWork({
		connect: async () => {
			connects++;
			return chopin.api;
		},
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		random: () => 0,
		run: work.run,
		async sleep() {},
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1"));
	expect(connects).toBe(2);
	expect(chopin.calls.slice(0, 3).map(([name, args]) => [name, args])).toEqual([
		["wait_for_work", {}],
		["claim_implementation_build", { id: "b1", documentId: "doc-1" }],
		["claim_implementation_build", { id: "b1", documentId: "doc-1" }],
	]);
	abort.abort();
	work.end("b1");
	await serving;
});

test("a claim whose answer was lost while runs go on is sent again once their reports make the connection again", async () => {
	let lost = false;
	let chopin = scripted(args => {
		if (lost) {
			lost = false;
			throw new ConnectorError("unavailable", "Chopin is restarting.", 503);
		}
		return { claimed: args.id };
	});
	let work = runs();
	let abort = new AbortController();
	let connects = 0;
	let serving = serveWork({
		connect: async () => {
			connects++;
			return chopin.api;
		},
		signal: abort.signal,
		output: terminal().output,
		builds: () => 2,
		random: () => 0,
		run: work.run,
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1") && chopin.polls() === 2);
	lost = true;
	chopin.offer(build("b2", "doc-2"));
	await Bun.sleep(30);
	expect(work.going()).toEqual(["b1"]);
	await work.report("b1");
	await until(() => work.going().includes("b2"));
	expect(connects).toBe(2);
	let after = chopin.calls.findIndex(([name]) => name === "renew_implementation_build");
	// The same claim goes first on the connection the run's report made, ahead of any poll.
	expect(chopin.calls[after + 1]).toEqual([
		"claim_implementation_build",
		{ id: "b2", documentId: "doc-2" },
	]);
	abort.abort();
	work.end("b1");
	work.end("b2");
	await serving;
});

test("a claim of an investigation whose answer was lost, refused when sent again, is left", async () => {
	let answers = [
		() => {
			throw new ConnectorError("unavailable", "Chopin is restarting.", 503);
		},
		() => {
			throw new ConnectorError("connection-forbidden", "Chopin refused the claim.", 403);
		},
	];
	let chopin = scripted(args => answers.shift()?.() ?? { claimed: args.id });
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		run: work.run,
		random: () => 0,
		async sleep() {},
	});
	chopin.offer({ id: "e1", kind: "experiment" });
	await until(() => chopin.claimed().length === 2 && chopin.polls() === 2);
	chopin.offer({ id: "e2", kind: "experiment" });
	await until(() => work.going().includes("e2"));
	expect(chopin.claimed()).toEqual([{ id: "e1" }, { id: "e1" }, { id: "e2" }]);
	abort.abort();
	work.end("e2");
	await serving;
});

test("a full machine waits out its pause after work it couldn't take unless what its agents get changed", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let slots = 1;
	let paused: Array<"waited" | "cut"> = [];
	let gate = Promise.withResolvers<void>();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => slots,
		run: work.run,
		planners: { running: () => [], assign() {} },
		async sleep(ms, signal) {
			if (ms !== 1000) return;
			await Promise.race([
				gate.promise,
				new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })),
			]);
			paused.push(signal.aborted ? "cut" : "waited");
		},
		limits(saved) {
			let before = slots;
			slots = saved.builds ?? 1;
			return slots !== before;
		},
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1"));
	chopin.offer(build("b2", "doc-2"));
	await until(() =>
		chopin.calls.some(([name, args]) => name === "wait_for_work" && !!args.planners)
	);
	// The Planner poll's answers during the pause change nothing, so it is not cut short.
	chopin.tell({ waiting: true, resources: { builds: 1 } });
	chopin.tell({ waiting: true, resources: { builds: 2 } });
	await Bun.sleep(20);
	expect(paused).toEqual([]);
	expect(chopin.polls()).toBe(2);
	gate.resolve();
	await until(() => chopin.polls() === 3);
	expect(paused).toEqual(["waited"]);
	abort.abort();
	work.end("b1");
	await serving;
});

test("a full machine's pause after work it couldn't take ends at once when a run ends", async () => {
	let chopin = scripted();
	let work = runs();
	let abort = new AbortController();
	let serving = serveWork({
		connect: async () => chopin.api,
		signal: abort.signal,
		output: terminal().output,
		builds: () => 1,
		run: work.run,
		async sleep(_ms, signal) {
			await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		},
	});
	chopin.offer(build("b1", "doc-1"));
	await until(() => work.going().includes("b1"));
	chopin.offer(build("b2", "doc-2"));
	await Bun.sleep(20);
	expect(chopin.polls()).toBe(2);
	work.end("b1");
	await until(() => chopin.polls() === 3);
	chopin.offer(build("b2", "doc-2"));
	await until(() => work.going().includes("b2"));
	abort.abort();
	work.end("b2");
	await serving;
});

/** What Chopin's check of a call's arguments answers with for one it doesn't know, with no code. */
const UNKNOWN_ARGUMENT = JSON.stringify(
	[{
		code: "unrecognized_keys",
		keys: ["documentId"],
		path: [],
		message: 'Unrecognized key: "documentId"',
	}],
	null,
	2,
);

test("a refusal names its code, Chopin's list of argument issues reads as invalid-request, and anything else as unavailable", () => {
	expect(refusalCode("build-inactive: This build is no longer active.")).toBe("build-inactive");
	expect(refusalCode(UNKNOWN_ARGUMENT)).toBe("invalid-request");
	expect(refusalCode(UNKNOWN_ARGUMENT.slice(0, 40))).toBe("invalid-request");
	expect(refusalCode("Chopin is restarting")).toBe("unavailable");
	expect(refusalCode("[not a list]")).toBe("unavailable");
});

test("a claim sent again after its answer was lost, which a Chopin rolled back since refuses, is left and the work polled for again, registering no more", async () => {
	let rolledBack = false;
	let claimed = false;
	let fake = chopin({
		wait_for_work: () =>
			claimed
				? new Promise(() => {})
				: rolledBack
				? { id: "b1", kind: "implementation" }
				: { id: "b1", kind: "implementation", documentId: "doc-1" },
		claim_implementation_build(args) {
			if (!rolledBack) {
				// The claim lands, but its answer is lost as Chopin goes away, and a release from before
				// comes back in its place.
				rolledBack = true;
				throw new Error("Chopin is restarting");
			}
			if ("documentId" in args) throw new Error(UNKNOWN_ARGUMENT);
			claimed = true;
			return { claimed: args.id };
		},
	});
	let abort = new AbortController();
	let registrations = 0;
	let waits: number[] = [];
	let ran: unknown[] = [];
	let serving = serveWork({
		connect: () => {
			registrations++;
			return remote(fake.url, "token");
		},
		signal: abort.signal,
		output: terminal().output,
		random: () => 0.5,
		async sleep(ms) {
			waits.push(ms);
			if (waits.length > 20) abort.abort();
		},
		async run(_api, kind, claim) {
			ran.push([kind, claim]);
			abort.abort();
		},
	});
	await serving;
	expect(ran).toEqual([["implementation", { claimed: "b1" }]]);
	// One registration for the lost answer, at once since a poll had been answered, then none for the
	// refusal: the claim sent again is left, and the work polled for again after a second.
	expect(registrations).toBe(2);
	expect(fake.calls.filter(name => name === "claim_implementation_build")).toHaveLength(3);
	expect(waits).toEqual([1000]);
});

test("a connection whose first call after registering fails each time climbs the ladder rather than registering again at once", async () => {
	let fake = chopin({
		wait_for_work: () => {
			throw new Error("unavailable: Chopin is busy");
		},
	});
	let abort = new AbortController();
	let registrations = 0;
	let waits: number[] = [];
	await serveWork({
		connect: () => {
			registrations++;
			return remote(fake.url, "token");
		},
		signal: abort.signal,
		output: terminal().output,
		random: () => 0.999_999,
		async sleep(ms) {
			waits.push(ms);
			if (waits.length === 5) abort.abort();
		},
		run: async () => {},
	});
	expect(waits).toEqual([999, 1_999, 3_999, 7_999, 15_999]);
	expect(registrations).toBe(5);
});

test.each(
	[
		["whole seconds", "30", 30_000, "Connecting again in 30s."],
		["past the longest wait", "3600", 600_000, "Connecting again in 600s."],
		["unreadable", "soon", 500, "Connecting again in 1s."],
	] as const,
)(
	"a pool machine told to connect later waits as Chopin says, and keeps going (Retry-After %s)",
	async (_label, retryAfter, wait, said) => {
		let asked = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				asked++;
				return Response.json({
					error: "connection-limit",
					message: "This pool machine already has 4 live connections.",
				}, { status: 429, headers: { "retry-after": retryAfter } });
			},
		});
		servers.push(server);
		let abort = new AbortController();
		let waits: number[] = [];
		let { output, text } = terminal();
		await serveWork({
			connect: async signal => {
				await register(
					`http://127.0.0.1:${server.port}`,
					"token",
					{ label: "pool", checkouts: [] },
					signal,
				);
				throw new Error("unreachable");
			},
			signal: abort.signal,
			output,
			random: () => 0.5,
			sleep: async ms => {
				waits.push(ms);
				// Stop once the loop has said how long it waits.
				if (text().includes("Connecting again")) abort.abort();
			},
			run: async () => {},
		});
		expect(asked).toBe(1);
		expect(waits.at(-1)).toBe(wait);
		expect(text()).toContain(
			"… Chopin refused the connection for now (This pool machine already has 4 live connections.).",
		);
		expect(text()).toContain(said);
	},
);

test.each(
	[
		["connection-limit", 409, "This machine's owner already has 32 live connections."],
		["connection-rate-limited", 429, "This pool machine opened 6 connections in the last minute."],
		["pool-connections-full", 503, "This server already has its most live pool connections."],
	] as const,
)(
	"a connection refused at a connection limit (%s) is tried again in this process, the waits growing to a minute",
	async (code, status, reason) => {
		let asked = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				asked++;
				if (asked <= 8) {
					return Response.json({ error: code, message: reason }, { status });
				}
				return Response.json({ token: "connection" });
			},
		});
		servers.push(server);
		let abort = new AbortController();
		let waits: number[] = [];
		let { output, text } = terminal();
		await serveWork({
			connect: async signal => {
				await register(
					`http://127.0.0.1:${server.port}`,
					"token",
					{ label: "laptop", checkouts: [] },
					signal,
				);
				// Registered: the test ends here, as Ctrl-C would.
				abort.abort();
				throw new DOMException("stopped", "AbortError");
			},
			signal: abort.signal,
			output,
			random: () => 0.5,
			sleep: async ms => {
				waits.push(ms);
			},
			run: async () => {},
		});
		expect(asked).toBe(9);
		// Each wait doubles, with full jitter at its middle here, and none passes a minute.
		expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 32_000, 60_000]);
		// Chopin's reason, at every attempt.
		expect(text().split(`… Chopin refused the connection for now (${reason}).`).length - 1).toBe(8);
		expect(text()).toContain("Connecting again in 60s.");
	},
);

test("a run's call that connects again waits as long as Chopin's refusal said, like the connector's own loop", async () => {
	let flaky = true;
	let fake = chopin({
		wait_for_work: () => ({ id: "work-1", kind: "experiment" }),
		claim_experiment: () => ({}),
		renew_experiment() {
			if (!flaky) return { accepted: true };
			flaky = false;
			throw new Error("unavailable: Chopin is busy");
		},
	});
	let abort = new AbortController();
	let connects = 0;
	let events: string[] = [];
	let renewed: string[] = [];
	await serveWork({
		connect: async () => {
			connects++;
			events.push(`connect ${connects}`);
			if (connects === 2) {
				let said = "This pool machine already has 4 live connections.";
				throw new ConnectorError("connection-limit", said, 429, said, 30_000);
			}
			return remote(fake.url, `token-${connects}`);
		},
		signal: abort.signal,
		output: terminal().output,
		random: () => 0.999,
		// Chopin's wait ends only when the test says so; every other wait ends at once.
		sleep: (ms, signal) => {
			events.push(`sleep ${ms}`);
			if (ms !== 30_000) return Promise.resolve();
			return new Promise<void>(resolve => {
				setTimeout(() => {
					events.push("waited");
					resolve();
				}, 50);
				signal.addEventListener("abort", () => resolve());
			});
		},
		async run(api) {
			for (let attempt = 0; attempt < 3; attempt++) {
				renewed.push(
					await api.call("renew_experiment", { id: "work-1" }).then(
						() => "ok",
						() => "failed",
					),
				);
			}
			abort.abort();
		},
	});
	// The first renewal drops the connection, the second meets the refusal, and the third connects
	// only once the wait Chopin asked for is over.
	expect(renewed).toEqual(["failed", "failed", "ok"]);
	expect(events.indexOf("waited")).toBeGreaterThan(events.indexOf("connect 2"));
	expect(events.indexOf("waited")).toBeLessThan(events.indexOf("connect 3"));
});
