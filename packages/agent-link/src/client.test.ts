import { afterEach, describe, expect, it } from "bun:test";

import { connectAgent } from "./client";
import { MAX_LINK_MESSAGE_BYTES, MAX_LINK_NOTE_LENGTH, parseClientMessage } from "./protocol";

import type { ServerWebSocket } from "bun";
import type { AgentHandlers, HostToolResult, Resumption, TurnContext } from "./client";
import type { ClientMessage, ClientMessageOf, ServerMessage, ServerMessageOf } from "./protocol";

let stops: Array<() => unknown> = [];
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

/** A server that speaks only the wire format, so each test drives the client frame by frame. */
function fakeServer(options: { features?: string[] } = {}) {
	let socket: ServerWebSocket<unknown> | undefined;
	let received: ClientMessage[] = [];
	let upgrades: Array<{ path: string; subprotocol: string | null; authorization: string | null }> =
		[];
	let asked: Array<string | null> = [];
	let arrivals = new Set<() => void>();
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, self) {
			let subprotocol = request.headers.get("sec-websocket-protocol");
			asked.push(request.headers.get("chopin-agent-features"));
			upgrades.push({
				path: new URL(request.url).pathname,
				subprotocol,
				authorization: request.headers.get("authorization"),
			});
			let headers = subprotocol ? { "sec-websocket-protocol": subprotocol } : undefined;
			return self.upgrade(request, { data: undefined, headers })
				? undefined
				: new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			open(ws) {
				socket = ws;
			},
			message(ws, raw) {
				let parsed = parseClientMessage(String(raw));
				if (!parsed.ok) throw new Error(parsed.message);
				received.push(parsed.message);
				if (parsed.message.type === "attach") {
					ws.send(JSON.stringify({
						type: "attached",
						version: 1,
						document: { id: "d", title: "T", repository: "o/r" },
						...(options.features ? { features: options.features } : {}),
					}));
				}
				for (let wake of arrivals) wake();
			},
		},
	});
	stops.push(() => server.stop(true));
	async function next<T extends ClientMessage["type"]>(
		type: T,
	): Promise<Extract<ClientMessage, { type: T }>> {
		for (let deadline = Date.now() + 2_000; Date.now() < deadline;) {
			let index = received.findIndex(message => message.type === type);
			if (index >= 0) return received.splice(index, 1)[0] as Extract<ClientMessage, { type: T }>;
			await new Promise<void>(resolve => {
				let wake = () => {
					arrivals.delete(wake);
					resolve();
				};
				arrivals.add(wake);
				setTimeout(wake, 50);
			});
		}
		throw new Error(`no ${type} message arrived`);
	}
	return {
		url: `http://127.0.0.1:${server.port}`,
		received,
		upgrades,
		asked,
		next,
		send: (message: ServerMessage | string) =>
			socket!.send(typeof message === "string" ? message : JSON.stringify(message)),
		close: () => socket!.close(1000, "gone"),
	};
}

async function connect(server: ReturnType<typeof fakeServer>, handlers: AgentHandlers) {
	let client = await connectAgent({ url: server.url, token: "t", document: "d", handlers });
	stops.push(() => client.detach());
	return client;
}

const turn = (id: string) => ({
	type: "turn" as const,
	session: "s",
	turn: id,
	prompt: "p",
	tools: [{ name: "read_plan" }],
});

const imageBlock = (data: string, alt: string, mimeType = "image/png") => ({
	type: "image",
	data,
	mimeType,
	alt,
});

function resultOf(message: ClientMessageOf<"part">): { content: unknown[]; isError?: boolean } {
	let { part } = message;
	if (part.type !== "tool-result") throw new Error("not a result");
	return (typeof part.result === "string" ? JSON.parse(part.result) : part.result) as never;
}

describe("Agent connection client", () => {
	it("opens /api/v1/agent offering chopin.agent.v1, with the bearer", async () => {
		let server = fakeServer();
		await connect(server, { turn() {} });
		expect(server.upgrades).toEqual([
			{ path: "/api/v1/agent", subprotocol: "chopin.agent.v1", authorization: "Bearer t" },
		]);
	});

	it("asks for the features it knows and reports no runs", async () => {
		let server = fakeServer({ features: ["decision-option-previews"] });
		let client = await connect(server, { turn() {} });
		expect(server.asked).toEqual([
			"decision-option-previews, resumable-sessions, restart-notice, turn-handover, turn-reattach",
		]);
		expect(client.features).toEqual(["decision-option-previews"]);
		expect("reportRuns" in client).toBe(false);
	});

	it("settles a host call the server aborts or destroys instead of answering", async () => {
		let server = fakeServer();
		let results: HostToolResult[] = [];
		await connect(server, {
			async turn(context) {
				results.push(await context.callHostTool("read_plan", {}));
			},
		});
		server.send(turn("aborted"));
		await server.next("host-tool-call");
		server.send({ type: "abort", session: "s", turn: "aborted" });
		expect(await server.next("turn-end")).toMatchObject({ turn: "aborted", status: "aborted" });
		server.send(turn("destroyed"));
		await server.next("host-tool-call");
		server.send({ type: "destroy", session: "s" });
		expect(await server.next("turn-end")).toMatchObject({ turn: "destroyed", status: "aborted" });
		expect(results).toEqual([
			{ output: { error: "The turn was aborted." }, isError: true },
			{ output: { error: "The turn was aborted." }, isError: true },
		]);
	});

	it("settles a question withdrawn while its link is down at once, and a resumed link does not name it", async () => {
		let server = fakeServer({ features: ["resumable-sessions"] });
		let attaching = connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
		});
		await server.next("resume");
		server.send({ type: "resumed", sessions: [] });
		let client = await attaching;
		stops.push(() => client.detach());
		server.send({ type: "start", session: "s", mode: "planner" });
		await server.next("started");
		let controller = new AbortController();
		let withdrawn = client.ask("s", { method: "confirm", title: "Ship?", message: "Now." }, {
			signal: controller.signal,
		});
		let kept = client.ask("s", { method: "confirm", title: "Also?", message: "Now." });
		let [first, second] = [await server.next("input-request"), await server.next("input-request")];
		server.close();
		let resumption = await client.resumption;
		expect(resumption).toBeDefined();
		controller.abort();
		expect(await withdrawn).toMatchObject({ type: "input-result", status: "cancelled" });

		let again = connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
			resume: resumption!,
		});
		let resume = await server.next("resume");
		expect(resume.sessions).toEqual([{ session: "s", requests: [second.request] }]);
		expect(first.request).not.toBe(second.request);
		server.send({ type: "resumed", sessions: [{ session: "s", requests: [second.request] }] });
		let next = await again;
		stops.push(() => next.detach());
		server.send({ type: "input-result", request: second.request, status: "answered", value: true });
		expect(await kept).toMatchObject({ status: "answered", value: true });
	});

	it("offers restart-notice only as a resumable client, and says when the server expects to be back", async () => {
		let server = fakeServer({ features: ["resumable-sessions", "restart-notice"] });
		let attaching = connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
		});
		await server.next("resume");
		server.send({ type: "resumed", sessions: [] });
		let client = await attaching;
		server.send({ type: "restarting", reconnectWithinMs: 10_000 });
		server.send({ type: "start", session: "s", mode: "planner" });
		await server.next("started");
		server.close();
		expect(await client.closed).toMatchObject({ reconnectWithinMs: 10_000 });
		expect(await client.resumption).toBeDefined();

		let plain = fakeServer();
		let opted = await connectAgent({
			url: plain.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
			resumable: false,
		});
		stops.push(() => opted.detach());
		expect(plain.asked).toEqual(["decision-option-previews"]);
		plain.close();
		expect(await opted.closed).not.toHaveProperty("reconnectWithinMs");
	});

	/** A resumable client with a session `s` and one question asked, after its link dropped. */
	async function dropped(handlers: AgentHandlers = { turn() {} }) {
		let server = fakeServer({ features: ["resumable-sessions"] });
		let attaching = connectAgent({ url: server.url, token: "t", document: "d", handlers });
		await server.next("resume");
		server.send({ type: "resumed", sessions: [] });
		let client = await attaching;
		stops.push(() => client.detach());
		server.send({ type: "start", session: "s", mode: "planner" });
		server.send({ type: "start", session: "gone", mode: "planner" });
		await server.next("started");
		await server.next("started");
		let controller = new AbortController();
		let asked = client.ask("s", { method: "confirm", title: "Ship?", message: "Now." }, {
			signal: controller.signal,
		});
		let { request } = await server.next("input-request");
		server.close();
		let resumption = await client.resumption;
		expect(resumption).toBeDefined();
		let again = (extra: Partial<Parameters<typeof connectAgent>[0]> = {}) =>
			connectAgent({
				url: server.url,
				token: "t",
				document: "d",
				handlers,
				resume: resumption!,
				...extra,
			});
		return { server, asked, controller, request, again };
	}

	it("acknowledges each result it is given, including one for a question it already settled", async () => {
		let server = fakeServer({ features: ["resumable-sessions"] });
		let attaching = connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
		});
		await server.next("resume");
		server.send({ type: "resumed", sessions: [] });
		let client = await attaching;
		stops.push(() => client.detach());
		let asked = client.ask("s", { method: "confirm", title: "Ship?", message: "Now." });
		let { request } = await server.next("input-request");
		server.send({ type: "input-result", request, status: "answered", value: true });
		expect(await asked).toMatchObject({ status: "answered" });
		expect(await server.next("input-received")).toEqual({ type: "input-received", request });
		server.send({ type: "input-result", request, status: "answered", value: true });
		expect(await server.next("input-received")).toEqual({ type: "input-received", request });
	});

	it("sends no acknowledgement to a server that did not accept the feature", async () => {
		let server = fakeServer();
		let client = await connect(server, { turn() {} });
		let asked = client.ask("s", { method: "confirm", title: "Ship?", message: "Now." });
		let { request } = await server.next("input-request");
		server.send({ type: "input-result", request, status: "answered", value: true });
		await asked;
		await Bun.sleep(50);
		expect(server.received.filter(message => message.type === "input-received")).toEqual([]);
	});

	it("cancels in Chopin a question withdrawn while its link was being resumed", async () => {
		let { server, asked, controller, request, again } = await dropped();
		let next = again();
		expect((await server.next("resume")).sessions).toContainEqual({
			session: "s",
			requests: [request],
		});
		controller.abort();
		expect(await asked).toMatchObject({ status: "cancelled" });
		server.send({ type: "resumed", sessions: [{ session: "s", requests: [request] }] });
		stops.push(async () => (await next).detach());
		await next;
		expect(await server.next("input-cancel")).toEqual({ type: "input-cancel", request });
	});

	it("ends everything for good when the server sends what it cannot read, though it offered the feature", async () => {
		let server = fakeServer({ features: ["resumable-sessions"] });
		let attaching = connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
		});
		await server.next("resume");
		server.send({ type: "resumed", sessions: [] });
		let client = await attaching;
		let asked = client.ask("s", { method: "confirm", title: "Ship?", message: "Now." });
		await server.next("input-request");
		let settled = false;
		void asked.then(() => settled = true);
		server.send("not JSON");
		expect(await client.closed).toMatchObject({ code: 4400 });
		expect(await client.resumption).toBeUndefined();
		expect(await asked).toMatchObject({ status: "cancelled" });
		expect(settled).toBe(true);
	});

	it("destroys the sessions the server does not give back, and settles their questions as cancelled", async () => {
		let destroyed: string[] = [];
		let { server, asked, request, again } = await dropped({
			turn() {},
			destroy: message => void destroyed.push(message.session),
		});
		let next = again();
		await server.next("resume");
		server.send({ type: "resumed", sessions: [{ session: "s", requests: [] }] });
		stops.push(async () => (await next).detach());
		await next;
		expect(destroyed).toEqual(["gone"]);
		expect(await asked).toMatchObject({ request, status: "cancelled" });
	});

	it("keeps its questions pending when its resume is refused with retry, because Chopin could not decide, and settles them for every other refusal", async () => {
		let { server, asked, request, again } = await dropped();
		let refused = again();
		await server.next("resume");
		server.send({ type: "refused", code: "unavailable", message: "x", retry: true });
		await expect(refused).rejects.toMatchObject({ code: "unavailable", retry: true });
		let outcome: unknown;
		void asked.then(value => outcome = value);
		await Bun.sleep(50);
		expect(outcome).toBeUndefined();
		// Chopin can be asked again, and the same resumption succeeds.
		let next = again();
		expect((await server.next("resume")).sessions).toContainEqual({
			session: "s",
			requests: [request],
		});
		server.send({ type: "resumed", sessions: [{ session: "s", requests: [request] }] });
		stops.push(async () => (await next).detach());
		await next;
		server.send({ type: "input-result", request, status: "answered", value: true });
		expect(await asked).toMatchObject({ status: "answered", value: true });

		for (
			let code of [
				"planner-attached",
				"access-revoked",
				"sign-in-required",
				"document-archived",
			] as const
		) {
			let other = await dropped();
			let denied = other.again();
			await other.server.next("resume");
			other.server.send({ type: "refused", code, message: "x" });
			await expect(denied).rejects.toMatchObject({ code, retry: false });
			expect(await other.asked).toMatchObject({ status: "cancelled" });
		}
	});

	it("withdraws a question whose signal is already aborted without asking it", async () => {
		let server = fakeServer();
		let client = await connect(server, { turn() {} });
		let controller = new AbortController();
		controller.abort();
		let asked = await client.ask("s", { method: "confirm", title: "Ship?", message: "Now." }, {
			signal: controller.signal,
		});
		expect(asked).toMatchObject({ type: "input-result", status: "cancelled" });
		client.send({ type: "detach" });
		await server.next("detach");
		expect(server.received.some(message => message.type === "input-request")).toBe(false);
	});

	it("says a session is held elsewhere only to a server that took portable-idle", async () => {
		for (let features of [[], ["portable-idle"]]) {
			let server = fakeServer({ features });
			await connect(server, {
				start() {
					throw Object.assign(new Error("still open elsewhere"), { code: "session-held" });
				},
				turn() {},
			});
			server.send({ type: "start", session: "s", mode: "planner" });
			let failed = await server.next("start-failed");
			expect(failed.code, features.join()).toBe(features.length ? "session-held" : undefined);
		}
	});

	it("cuts generated error text to the wire limit instead of breaking the link", async () => {
		let server = fakeServer();
		let long = "x".repeat(MAX_LINK_NOTE_LENGTH * 3);
		let client = await connect(server, {
			start() {
				throw new Error(long);
			},
			turn(context) {
				context.emit({ type: "error", error: long });
				throw new Error(long);
			},
		});
		server.send({ type: "start", session: "s", mode: "planner" });
		expect((await server.next("start-failed")).message).toHaveLength(MAX_LINK_NOTE_LENGTH);
		server.send(turn("failing"));
		let part = (await server.next("part")).part;
		expect(part.type === "error" && part.error).toHaveLength(MAX_LINK_NOTE_LENGTH);
		let ended = await server.next("turn-end");
		expect(ended).toMatchObject({ status: "failed" });
		expect(ended.message).toHaveLength(MAX_LINK_NOTE_LENGTH);
		expect(client.send({ type: "detach" })).toBe(true);
	});

	it("offers steer-turn only to a client that can steer, and gives a steer to the running turn", async () => {
		let plain = fakeServer();
		await connect(plain, { turn() {} });
		expect(plain.asked[0]).not.toContain("steer-turn");

		let server = fakeServer({ features: ["steer-turn"] });
		let steered: string[] = [];
		let holding = Promise.withResolvers<TurnContext>();
		let client = await connect(server, {
			async turn(context) {
				holding.resolve(context);
				await new Promise(resolve => context.signal.addEventListener("abort", resolve));
			},
			steer(message) {
				steered.push(message.prompt);
			},
		});
		expect(server.asked[0]).toContain("steer-turn");
		expect(client.features).toEqual(["steer-turn"]);
		server.send(turn("running"));
		await holding.promise;
		server.send({
			type: "steer",
			request: "r1",
			session: "s",
			turn: "running",
			prompt: "@bo: Also X",
		});
		expect(await server.next("control-result")).toEqual({
			type: "control-result",
			request: "r1",
			ok: true,
		});
		expect(steered).toEqual(["@bo: Also X"]);
	});

	it("asks for session-choice only when told to, and hands a session's start its chosen model", async () => {
		let capabilities = {
			models: { available: [{ id: "acme/large", name: "Large", thinkingLevels: ["high"] }] },
		};
		let plain = fakeServer();
		let unasked = await connectAgent({
			url: plain.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
			capabilities,
		});
		stops.push(() => unasked.detach());
		expect(plain.asked[0]).toContain("capability-catalog");
		expect(plain.asked[0]).not.toContain("session-choice");

		let server = fakeServer({ features: ["capability-catalog", "session-choice"] });
		let started = Promise.withResolvers<ServerMessageOf<"start">>();
		let client = await connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {}, start: message => started.resolve(message) },
			capabilities,
			sessionChoice: true,
		});
		stops.push(() => client.detach());
		expect(server.asked[0]?.split(", ")).toEqual(
			expect.arrayContaining(["capability-catalog", "session-choice"]),
		);
		expect(client.features).toEqual(["capability-catalog", "session-choice"]);
		server.send({
			type: "start",
			session: "s",
			mode: "planner",
			model: "acme/large",
			thinkingLevel: "high",
		});
		expect(await started.promise).toMatchObject({ model: "acme/large", thinkingLevel: "high" });
		await server.next("started");
	});

	it("asks for ai-credentials only with an ai handler, and hands it a session's new grants", async () => {
		let plain = fakeServer();
		let unasked = await connectAgent({
			url: plain.url,
			token: "t",
			document: "d",
			handlers: { turn() {} },
		});
		stops.push(() => unasked.detach());
		expect(plain.asked[0]).not.toContain("ai-credentials");

		let ai = {
			launch: "chopin_launch_x",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "anthropic",
				baseUrl: "https://chopin.example/api/v1/ai/anthropic",
				placeholder: "chopin_ai_x",
				keyVariable: "ANTHROPIC_API_KEY",
			}],
			withheld: [],
		};
		let server = fakeServer({ features: ["ai-credentials"] });
		let started = Promise.withResolvers<ServerMessageOf<"start">>();
		let changed: Array<ServerMessageOf<"ai">> = [];
		let client = await connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: {
				turn() {},
				start: message => started.resolve(message),
				ai: message => void changed.push(message),
			},
		});
		stops.push(() => client.detach());
		expect(server.asked[0]?.split(", ")).toContain("ai-credentials");
		// Grants for a session the client does not hold are not its own.
		server.send({ type: "ai", session: "other", ai });
		server.send({ type: "start", session: "s", mode: "planner", ai });
		expect((await started.promise).ai).toEqual(ai);
		await server.next("started");
		let ended = { providers: [], withheld: [] };
		server.send({ type: "ai", session: "s", ai: ended });
		for (let deadline = Date.now() + 2000; !changed.length; await Bun.sleep(5)) {
			if (Date.now() > deadline) throw new Error("The grants never arrived.");
		}
		expect(changed).toEqual([{ type: "ai", session: "s", ai: ended }]);
	});

	it("asks for ai-catalog only with ai and aiCatalog handlers, asks for the link's catalog grants once attached, and hands them over", async () => {
		let credentialsOnly = fakeServer({ features: ["ai-credentials"] });
		let plain = await connectAgent({
			url: credentialsOnly.url,
			token: "t",
			document: "d",
			handlers: { turn() {}, ai() {} },
		});
		stops.push(() => plain.detach());
		expect(credentialsOnly.asked[0]?.split(", ")).not.toContain("ai-catalog");

		let ai = {
			launch: "chopin_launch_c",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "github-copilot",
				baseUrl: "https://chopin.example/api/v1/ai/github-copilot",
				placeholder: "chopin_ai_c",
				keyVariable: "COPILOT_GITHUB_TOKEN",
			}],
			withheld: [],
		};
		let server = fakeServer({ features: ["ai-credentials", "ai-catalog"] });
		let handed: Array<ServerMessageOf<"ai-catalog">> = [];
		let client = await connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			handlers: { turn() {}, ai() {}, aiCatalog: message => void handed.push(message) },
		});
		stops.push(() => client.detach());
		expect(server.asked[0]?.split(", ")).toContain("ai-catalog");
		expect(await server.next("ai-catalog")).toEqual({ type: "ai-catalog" });
		server.send({ type: "ai-catalog", ai });
		for (let deadline = Date.now() + 2000; !handed.length; await Bun.sleep(5)) {
			if (Date.now() > deadline) throw new Error("The catalog grants never arrived.");
		}
		expect(handed).toEqual([{ type: "ai-catalog", ai }]);
	});

	it("asks for catalog-launches only when told to, with ai-catalog, and names a report's launch only to a server that accepted it", async () => {
		let catalog = { models: { available: [{ id: "acme/large", name: "Large" }] } };
		let handlers = { turn() {}, ai() {}, aiCatalog() {} };
		let unasked = fakeServer({ features: ["capability-catalog", "ai-credentials", "ai-catalog"] });
		let plain = await connectAgent({
			url: unasked.url,
			token: "t",
			document: "d",
			capabilities: catalog,
			handlers,
		});
		stops.push(() => plain.detach());
		expect(unasked.asked[0]?.split(", ")).not.toContain("catalog-launches");
		await unasked.next("capabilities");
		// A server that did not accept the feature is never sent the field.
		expect(plain.report(catalog, "c-1")).toBe(true);
		expect(await unasked.next("capabilities")).toEqual({ type: "capabilities", catalog });

		let server = fakeServer({
			features: ["capability-catalog", "ai-credentials", "ai-catalog", "catalog-launches"],
		});
		let client = await connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			capabilities: catalog,
			catalogLaunches: true,
			handlers,
		});
		stops.push(() => client.detach());
		expect(server.asked[0]?.split(", ")).toContain("catalog-launches");
		// The report sent on attach names no launch: nothing was listed through one yet.
		expect(await server.next("capabilities")).toEqual({ type: "capabilities", catalog });
		expect(client.report(catalog, "c-1")).toBe(true);
		expect(await server.next("capabilities")).toEqual({
			type: "capabilities",
			catalog,
			catalogLaunch: "c-1",
		});
	});

	it("asks for account-ids only when told to, with ai, and hands over grants that name their accounts", async () => {
		let untold = fakeServer({ features: ["ai-credentials"] });
		let plain = await connectAgent({
			url: untold.url,
			token: "t",
			document: "d",
			handlers: { turn() {}, ai() {} },
		});
		stops.push(() => plain.detach());
		expect(untold.asked[0]?.split(", ")).not.toContain("account-ids");

		let withoutAi = fakeServer();
		let bare = await connectAgent({
			url: withoutAi.url,
			token: "t",
			document: "d",
			accountIds: true,
			handlers: { turn() {} },
		});
		stops.push(() => bare.detach());
		expect(withoutAi.asked[0]?.split(", ")).not.toContain("account-ids");

		let ai = {
			launch: "chopin_launch_c",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "github-copilot",
				baseUrl: "https://chopin.example/api/v1/ai/github-copilot",
				placeholder: "chopin_ai_c",
				keyVariable: "COPILOT_GITHUB_TOKEN",
				account: "Qm9_-hY2Zz1wQ2xx3Ae0Lw",
			}],
			withheld: [],
		};
		let server = fakeServer({ features: ["ai-credentials", "ai-catalog", "account-ids"] });
		let handed: Array<ServerMessageOf<"ai-catalog">> = [];
		let client = await connectAgent({
			url: server.url,
			token: "t",
			document: "d",
			accountIds: true,
			handlers: { turn() {}, ai() {}, aiCatalog: message => void handed.push(message) },
		});
		stops.push(() => client.detach());
		expect(server.asked[0]?.split(", ")).toContain("account-ids");
		expect(client.features).toContain("account-ids");
		await server.next("ai-catalog");
		server.send({ type: "ai-catalog", ai });
		for (let deadline = Date.now() + 2000; !handed.length; await Bun.sleep(5)) {
			if (Date.now() > deadline) throw new Error("The catalog grants never arrived.");
		}
		expect(handed).toEqual([{ type: "ai-catalog", ai }]);
	});

	it("answers a steer for a turn that has ended, or that its handler refuses, with ok false", async () => {
		let server = fakeServer({ features: ["steer-turn"] });
		let steered: string[] = [];
		await connect(server, {
			turn(context) {
				context.end("finished");
			},
			steer(message) {
				steered.push(message.prompt);
				throw new Error("The model is between steps.");
			},
		});
		server.send(turn("over"));
		await server.next("turn-end");
		server.send({ type: "steer", request: "late", session: "s", turn: "over", prompt: "too late" });
		expect(await server.next("control-result")).toEqual({
			type: "control-result",
			request: "late",
			ok: false,
			message: "The turn has ended.",
		});
		expect(steered).toEqual([]);
	});

	it("says a steer for a turn that has ended never reached it, where the server takes steer-unsent, and not when its handler refused it", async () => {
		let server = fakeServer({ features: ["steer-turn", "steer-unsent"] });
		let running = Promise.withResolvers<void>();
		await connect(server, {
			async turn(context) {
				if (context.message.turn === "over") return context.end("finished");
				await running.promise;
			},
			steer() {
				throw new Error("The model is between steps.");
			},
		});
		expect(server.asked[0]).toContain("steer-unsent");
		server.send(turn("over"));
		await server.next("turn-end");
		server.send({ type: "steer", request: "late", session: "s", turn: "over", prompt: "too late" });
		expect(await server.next("control-result")).toEqual({
			type: "control-result",
			request: "late",
			ok: false,
			message: "The turn has ended.",
			unsent: true,
		});
		// A turn that runs but whose handler refuses: the message may have been read in part.
		server.send(turn("running"));
		await Bun.sleep(10);
		server.send({ type: "steer", request: "busy", session: "s", turn: "running", prompt: "now" });
		expect(await server.next("control-result")).toEqual({
			type: "control-result",
			request: "busy",
			ok: false,
			message: "The model is between steps.",
		});
		running.resolve();
	});

	it("leaves out of a result too large for one message the images that do not fit, largest first, and says how big each was", async () => {
		let server = fakeServer();
		let content = [
			{ type: "text", text: "Drew three" },
			imageBlock("A".repeat(600_000), "small"),
			imageBlock("A".repeat(1_400_000), "large"),
			imageBlock("A".repeat(700_000), "middle"),
		];
		let results = [{ content }, JSON.stringify({ content })];
		await connect(server, {
			turn(context) {
				for (let result of results) {
					context.emit({ type: "tool-result", toolCallId: "c", toolName: "draw", result });
				}
			},
		});
		server.send(turn("big"));
		let [object, text] = [await server.next("part"), await server.next("part")];
		for (let sent of [object, text]) {
			expect(JSON.stringify(sent).length).toBeLessThanOrEqual(MAX_LINK_MESSAGE_BYTES);
		}
		for (let sent of [object, text]) {
			expect(resultOf(sent).content).toEqual([
				content[0],
				content[1],
				{ type: "image", data: "", mimeType: "image/png", alt: "large", tooLarge: 1_050_000 },
				content[3],
			]);
		}
		expect(typeof (text.part as { result: unknown }).result).toBe("string");
		expect(typeof (object.part as { result: unknown }).result).toBe("object");
	});

	it("says how big an image was exactly, whether its base64 was padded or not", async () => {
		let server = fakeServer();
		let filler = "A".repeat(1_299_996);
		let sizes = [
			["B".repeat(1_299_998), 974_998],
			["B".repeat(1_299_999), 974_999],
			[`${"B".repeat(1_299_999)}=`, 974_999],
			[`${"B".repeat(1_299_998)}==`, 974_998],
			["B".repeat(1_300_000), 975_000],
		] as const;
		await connect(server, {
			turn(context) {
				for (let [data] of sizes) {
					context.emit({
						type: "tool-result",
						toolCallId: "c",
						toolName: "draw",
						result: {
							content: [data, filler, filler].map(block => imageBlock(block, "x")),
						},
					});
				}
			},
		});
		server.send(turn("sizes"));
		for (let [data, size] of sizes) {
			let sent = resultOf((await server.next("part")) as ClientMessageOf<"part">);
			let [first, ...rest] = sent.content as Array<Record<string, unknown>>;
			expect(first, `${data.length}`).toMatchObject({ data: "", tooLarge: size });
			expect(Buffer.from(data, "base64").length, `${data.length}`).toBe(size);
			expect(rest.filter(block => block.data === ""), `${data.length}`).toHaveLength(1);
		}
	});

	it("leaves out as many images as it takes, and sends a result that fits as it was", async () => {
		let server = fakeServer();
		let data = `${"B".repeat(1_299_998)}==`;
		let fits = { content: [{ type: "image", data: "C".repeat(1_000), mimeType: "image/png" }] };
		await connect(server, {
			turn(context) {
				context.emit({
					type: "tool-result",
					toolCallId: "c",
					toolName: "draw",
					result: {
						content: ["first", "second", "third"].map(alt => imageBlock(data, alt, "image/jpeg")),
						isError: false,
					},
				});
				context.emit({ type: "tool-result", toolCallId: "d", toolName: "draw", result: fits });
			},
		});
		server.send(turn("many"));
		let { part } = await server.next("part");
		let result = part.type === "tool-result"
			? part.result as {
				content: Array<Record<string, unknown>>;
				isError: boolean;
			}
			: undefined;
		expect(result?.isError).toBe(false);
		expect(result?.content.map(block => block.data === "")).toEqual([false, true, true]);
		expect(result?.content.map(block => block.tooLarge)).toEqual([undefined, 974_998, 974_998]);
		let unchanged = await server.next("part");
		expect(unchanged.part).toMatchObject({ result: fits });
	});

	it("sends a photo too large for a frame as a smaller copy, in order, before the turn ends", async () => {
		let server = fakeServer();
		let photo = await new Bun.Image(
			new Uint8Array(
				await Bun.file(new URL("../../../e2e/fixtures/option-write-back.png", import.meta.url))
					.arrayBuffer(),
			),
		).resize(3000, 1500).png({ compressionLevel: 0 }).bytes();
		let data = Buffer.from(photo).toString("base64");
		expect(data.length).toBeGreaterThan(MAX_LINK_MESSAGE_BYTES);
		await connect(server, {
			turn(context) {
				context.emit({
					type: "tool-result",
					toolCallId: "c",
					toolName: "draw",
					result: { content: [{ type: "text", text: "Drew it" }, imageBlock(data, "Wide")] },
				});
				context.emit({ type: "text-delta", id: "t", delta: "after" });
			},
		});
		server.send(turn("photo"));
		let sent = await server.next("part");
		expect(JSON.stringify(sent).length).toBeLessThanOrEqual(MAX_LINK_MESSAGE_BYTES);
		let [text, image] = resultOf(sent).content as Array<Record<string, unknown>>;
		expect(text).toEqual({ type: "text", text: "Drew it" });
		expect(image).toMatchObject({ type: "image", mimeType: "image/webp", alt: "Wide" });
		expect(image!.tooLarge).toBeUndefined();
		let copy = await new Bun.Image(Buffer.from(image!.data as string, "base64")).metadata();
		expect(copy.width / copy.height).toBeCloseTo(2, 1);
		expect((await server.next("part")).part).toMatchObject({ type: "text-delta", delta: "after" });
		expect(await server.next("turn-end")).toMatchObject({ turn: "photo", status: "finished" });
	});

	it("still fails a result it cannot fit by leaving images out, as it always did", async () => {
		let server = fakeServer();
		let failures: string[] = [];
		await connect(server, {
			turn(context) {
				for (
					let result of [
						{ content: [{ type: "text", text: "x".repeat(MAX_LINK_MESSAGE_BYTES) }] },
						"x".repeat(MAX_LINK_MESSAGE_BYTES),
						{
							content: [{ type: "text", text: "x".repeat(MAX_LINK_MESSAGE_BYTES) }, {
								type: "image",
								data: "A".repeat(1_000),
								mimeType: "image/png",
							}],
						},
					]
				) {
					try {
						context.emit({
							type: "tool-result",
							toolCallId: "c",
							toolName: "draw",
							result: result as never,
						});
					} catch (error) {
						failures.push((error as Error).message);
					}
				}
			},
		});
		server.send(turn("huge"));
		await server.next("turn-end");
		expect(failures).toEqual(
			Array(3).fill("The message exceeds the agent connection's size limit."),
		);
	});

	it("settles requests made once the link has closed instead of leaving them pending", async () => {
		let server = fakeServer();
		let holding = Promise.withResolvers<TurnContext>();
		let client = await connect(server, {
			async turn(context) {
				holding.resolve(context);
				await new Promise(resolve => context.signal.addEventListener("abort", resolve));
			},
		});
		server.send(turn("open"));
		let held = await holding.promise;
		server.close();
		await client.closed;
		expect(await client.ask("s", { method: "input", title: "Name?" })).toMatchObject({
			status: "cancelled",
			message: "The agent connection closed.",
		});
		expect(await held.callHostTool("read_plan", {})).toEqual({
			output: { error: "The turn has ended." },
			isError: true,
		});
		expect(client.send({ type: "detach" })).toBe(false);
	});
});

const HANDING = ["resumable-sessions", "turn-handover"];
const FRAMES = new Set(["tools", "part", "host-tool-call", "turn-end"]);
type Frame = ClientMessageOf<"tools" | "part" | "host-tool-call" | "turn-end">;

/**
 * How long a wait for frames of `large`'s size may take: tens of megabytes of JSON through a socket, which a busy
 * runner can take seconds over.
 */
const LARGE_MS = 30_000;

/** The next `count` turn frames the server received, in the order they came, waiting `ms` at most. */
async function frames(
	server: ReturnType<typeof fakeServer>,
	count: number,
	ms = 2_000,
): Promise<Frame[]> {
	let taken: Frame[] = [];
	for (let deadline = Date.now() + ms; taken.length < count;) {
		let index = server.received.findIndex(message => FRAMES.has(message.type));
		if (index >= 0) taken.push(server.received.splice(index, 1)[0] as Frame);
		else if (Date.now() > deadline) throw new Error(`${taken.length} of ${count} frames came`);
		else await Bun.sleep(5);
	}
	return taken;
}

/** Waits for `check` to hold, for two seconds at most. */
async function until(check: () => boolean) {
	for (let deadline = Date.now() + 2_000; !check(); await Bun.sleep(5)) {
		if (Date.now() > deadline) throw new Error("It never came to hold.");
	}
}

/** Each frame as its type, its number, and the tool it calls or how the turn ended. */
const summary = (sent: Frame[]) =>
	sent.map(frame => [
		frame.type,
		frame.seq,
		...(frame.type === "host-tool-call" ? [frame.toolName] : []),
		...(frame.type === "turn-end" ? [frame.status] : []),
	]);

/** Resolves once the client has read every message the server sent before it. */
async function read(server: ReturnType<typeof fakeServer>) {
	let request = crypto.randomUUID();
	server.send({ type: "input-result", request, status: "cancelled" });
	for (let acknowledged = false; !acknowledged;) {
		acknowledged = (await server.next("input-received")).request === request;
	}
}

async function attachTo(
	server: ReturnType<typeof fakeServer>,
	handlers: AgentHandlers,
	resume?: Resumption,
) {
	let attaching = connectAgent({
		url: server.url,
		token: "t",
		document: "d",
		handlers,
		...(resume ? { resume } : {}),
	});
	let asked = await server.next("resume");
	return { asked, attaching };
}

/** A client running turn `t` of session `s` on a link that accepted `turn-handover`. */
async function running(handlers: AgentHandlers) {
	let server = fakeServer({ features: HANDING });
	let { attaching } = await attachTo(server, handlers);
	server.send({ type: "resumed", sessions: [] });
	let client = await attaching;
	stops.push(() => client.detach());
	server.send({ type: "start", session: "s", mode: "planner" });
	await server.next("started");
	server.send(turn("t"));
	return { server, client };
}

/**
 * A turn that says one thing and asks for a read, then, as the test lets it, says another and
 * asks for a write, and finishes once both are answered.
 */
function script() {
	let gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
	let results: HostToolResult[] = [];
	let context = Promise.withResolvers<TurnContext>();
	let handlers: AgentHandlers = {
		async turn(turn) {
			context.resolve(turn);
			turn.emit({ type: "text-delta", id: "x", delta: "a" });
			let read = turn.callHostTool("read_plan", {});
			await gates[0].promise;
			turn.emit({ type: "text-delta", id: "x", delta: "b" });
			await gates[1].promise;
			let write = turn.callHostTool("edit_plan", {});
			results.push(await read, await write);
		},
	};
	return { gates, results, context: context.promise, handlers };
}

const handover = (after: number, withinMs = 5_000) => ({
	type: "turn-handover" as const,
	session: "s",
	turn: "t",
	after,
	withinMs,
});
const kept = [{ session: "s", requests: [] }];

function answer(server: ReturnType<typeof fakeServer>, calls: Frame[]) {
	for (let call of calls) {
		if (call.type !== "host-tool-call") continue;
		let { session, turn, toolCallId, toolName } = call;
		server.send({ type: "host-tool-result", session, turn, toolCallId, output: toolName });
	}
}

describe("Agent connection client handing a turn over", () => {
	it("numbers every frame of a turn from 1 on a link that accepted the feature, and none on one that did not", async () => {
		let handlers: AgentHandlers = {
			async turn(context) {
				context.offerTools(["bash"]);
				let huge = "x".repeat(MAX_LINK_MESSAGE_BYTES);
				expect(() => context.emit({ type: "text-delta", id: "x", delta: huge })).toThrow();
				context.emit({ type: "text-delta", id: "x", delta: "a" });
				await context.callHostTool("read_plan", {});
			},
		};
		let { server } = await running(handlers);
		let sent = await frames(server, 3);
		answer(server, sent);
		sent.push(...await frames(server, 1));
		expect(summary(sent)).toEqual([
			["tools", 1],
			["part", 2],
			["host-tool-call", 3, "read_plan"],
			["turn-end", 4, "finished"],
		]);

		let older = fakeServer({ features: ["resumable-sessions"] });
		let { attaching } = await attachTo(older, handlers);
		older.send({ type: "resumed", sessions: [] });
		stops.push(async () => (await attaching).detach());
		await attaching;
		older.send(turn("t"));
		let plain = await frames(older, 3);
		answer(older, plain);
		plain.push(...await frames(older, 1));
		expect(summary(plain)).toEqual([
			["tools", undefined],
			["part", undefined],
			["host-tool-call", undefined, "read_plan"],
			["turn-end", undefined, "finished"],
		]);
		expect(plain.some(frame => "seq" in frame)).toBe(false);
	});

	it("keeps a handed-over turn running across the close, its calls open and its frames held, and sends every frame after the cursor of the server that takes it back", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await running(handlers);
		expect(summary(await frames(server, 2))).toEqual([
			["part", 1],
			["host-tool-call", 2, "read_plan"],
		]);
		// The old process applied the first frame only: the read it never took is the next one's.
		server.send(handover(1, 400));
		await read(server);
		gates[0].resolve();
		await Bun.sleep(20);
		server.close();
		let resumption = await client.resumption;
		gates[1].resolve();
		await Bun.sleep(20);
		expect((await context).signal.aborted).toBe(false);
		expect(results).toEqual([]);
		expect(server.received.filter(message => FRAMES.has(message.type))).toEqual([]);

		let { asked, attaching } = await attachTo(server, handlers, resumption);
		expect(asked).toEqual({ type: "resume", sessions: kept, turns: [{ session: "s", turn: "t" }] });
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 1 }],
		});
		stops.push(async () => (await attaching).detach());
		await attaching;
		let resent = await frames(server, 3);
		expect(summary(resent)).toEqual([
			["host-tool-call", 2, "read_plan"],
			["part", 3],
			["host-tool-call", 4, "edit_plan"],
		]);
		// Taken back, it no longer runs against the handover's time.
		await Bun.sleep(450);
		expect((await context).signal.aborted).toBe(false);
		answer(server, resent);
		expect(summary(await frames(server, 1))).toEqual([["turn-end", 5, "finished"]]);
		expect(results).toEqual([
			{ output: "read_plan", isError: false },
			{ output: "edit_plan", isError: false },
		]);
	});

	it("takes a turn back once: a later close without a new handover ends it, and a new handover sends only what follows its cursor", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await running(handlers);
		await frames(server, 2);
		server.send(handover(0, 150));
		await read(server);
		server.close();
		let { attaching } = await attachTo(server, handlers, (await client.resumption)!);
		// What is sent again follows the resuming server's cursor, not the handover's.
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 1 }],
		});
		let second = await attaching;
		stops.push(() => second.detach());
		gates[0].resolve();
		expect(summary(await frames(server, 2))).toEqual([
			["host-tool-call", 2, "read_plan"],
			["part", 3],
		]);
		// This process applied through the read, and hands the turn over in its turn.
		server.send(handover(2));
		await read(server);
		server.close();
		let held = (await second.resumption)!;
		// Only this handover's time runs now, not the first one's.
		await Bun.sleep(200);
		expect((await context).signal.aborted).toBe(false);
		let { asked, attaching: third } = await attachTo(server, handlers, held);
		expect(asked.turns).toEqual([{ session: "s", turn: "t" }]);
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 2 }],
		});
		let last = await third;
		expect(summary(await frames(server, 1))).toEqual([["part", 3]]);
		server.close();
		expect((await last.resumption)?.turns.size).toBe(0);
		expect((await context).signal.aborted).toBe(true);
		gates[1].resolve();
		await Bun.sleep(20);
		expect(results).toEqual([
			{ output: { error: "The agent connection closed." }, isError: true },
			{ output: { error: "The turn has ended." }, isError: true },
		]);
	});

	it("keeps an ended turn's frames, its end included, for a server that hands it over before reading them", async () => {
		let { server, client } = await running({
			turn(context) {
				context.emit({ type: "text-delta", id: "x", delta: "done" });
			},
		});
		expect(summary(await frames(server, 2))).toEqual([["part", 1], ["turn-end", 2, "finished"]]);
		server.send(handover(1));
		await read(server);
		server.close();
		let { asked, attaching } = await attachTo(
			server,
			{ turn() {} },
			(await client.resumption)!,
		);
		expect(asked.turns).toEqual([{ session: "s", turn: "t" }]);
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 1 }],
		});
		stops.push(async () => (await attaching).detach());
		await attaching;
		expect(summary(await frames(server, 1))).toEqual([["turn-end", 2, "finished"]]);
	});

	it("forgets an ended turn once its session's next turn starts, so the server cannot hand it over", async () => {
		let { server, client } = await running({ turn() {} });
		await frames(server, 1);
		server.send({ ...turn("next"), session: "s" });
		await frames(server, 1);
		server.send(handover(0));
		await read(server);
		server.close();
		expect((await client.resumption)?.turns.size).toBe(0);
	});

	it("gives a handed-over turn up when no link takes it back within withinMs of the close", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await running(handlers);
		await frames(server, 2);
		server.send(handover(2, 200));
		await read(server);
		gates[0].resolve();
		gates[1].resolve();
		let turn = await context;
		await Bun.sleep(250);
		// The time runs from the close, not from the handover.
		expect(turn.signal.aborted).toBe(false);
		server.close();
		let resumption = (await client.resumption)!;
		await Bun.sleep(20);
		expect(turn.signal.aborted).toBe(false);
		await until(() => results.length > 0);
		expect(turn.signal.aborted).toBe(true);
		expect(results).toEqual([
			{ output: { error: "The turn was aborted." }, isError: true },
			{ output: { error: "The turn was aborted." }, isError: true },
		]);
		let { asked, attaching } = await attachTo(server, handlers, resumption);
		expect(asked).toEqual({ type: "resume", sessions: kept });
		server.send({ type: "resumed", sessions: kept });
		stops.push(async () => (await attaching).detach());
		await attaching;
		await Bun.sleep(20);
		expect(server.received.filter(message => FRAMES.has(message.type))).toEqual([]);
	});

	it("answers a server that takes back a turn it gave up after naming it with one aborted end at the cursor", async () => {
		let { gates, context, handlers } = script();
		let { server, client } = await running(handlers);
		await frames(server, 2);
		server.send(handover(1, 50));
		await read(server);
		gates[0].resolve();
		server.close();
		let { asked, attaching } = await attachTo(server, handlers, (await client.resumption)!);
		expect(asked.turns).toEqual([{ session: "s", turn: "t" }]);
		let turn = await context;
		await until(() => turn.signal.aborted);
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 1 }],
		});
		stops.push(async () => (await attaching).detach());
		await attaching;
		expect(await frames(server, 1)).toEqual([
			{ type: "turn-end", session: "s", turn: "t", status: "aborted", seq: 2 },
		]);
		await Bun.sleep(20);
		expect(server.received.filter(message => FRAMES.has(message.type))).toEqual([]);
	});

	it("ends a turn it named that the server does not take back, and sends nothing of it", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await running(handlers);
		await frames(server, 2);
		server.send(handover(1));
		await read(server);
		server.close();
		let { attaching } = await attachTo(server, handlers, (await client.resumption)!);
		server.send({ type: "resumed", sessions: kept });
		stops.push(async () => (await attaching).detach());
		await attaching;
		expect((await context).signal.aborted).toBe(true);
		gates[0].resolve();
		gates[1].resolve();
		await Bun.sleep(20);
		expect(results).toEqual([
			{ output: { error: "The turn was aborted." }, isError: true },
			{ output: { error: "The turn has ended." }, isError: true },
		]);
		expect(server.received.filter(message => FRAMES.has(message.type))).toEqual([]);
	});

	it("gives a handed-over turn up for a server that can no longer take it back, or that refuses the resume for good", async () => {
		for (let next of [["resumable-sessions"], [], "refused"] as const) {
			let { context, handlers } = script();
			let { server, client } = await running(handlers);
			await frames(server, 2);
			server.send(handover(1));
			await read(server);
			server.close();
			let resumption = (await client.resumption)!;
			if (next === "refused") {
				let { attaching } = await attachTo(server, handlers, resumption);
				server.send({ type: "refused", code: "access-revoked", message: "x" });
				await expect(attaching).rejects.toMatchObject({ code: "access-revoked" });
			} else if (next.length > 0) {
				let older = fakeServer({ features: [...next] });
				let { asked, attaching } = await attachTo(older, handlers, resumption);
				expect(asked).toEqual({ type: "resume", sessions: kept });
				older.send({ type: "resumed", sessions: kept });
				stops.push(async () => (await attaching).detach());
				await attaching;
			} else {
				let plain = fakeServer({ features: [] });
				let attached = await connectAgent({
					url: plain.url,
					token: "t",
					document: "d",
					handlers,
					resume: resumption,
				});
				stops.push(() => attached.detach());
			}
			expect((await context).signal.aborted, JSON.stringify(next)).toBe(true);
		}
	});

	it("ends a handed-over turn the server then aborts or destroys, or the client detaches from, and keeps nothing of it", async () => {
		for (let ending of ["abort", "destroy", "detach"] as const) {
			let { context, handlers } = script();
			let { server, client } = await running(handlers);
			await frames(server, 2);
			server.send(handover(1));
			if (ending === "abort") server.send({ type: "abort", session: "s", turn: "t" });
			if (ending === "destroy") server.send({ type: "destroy", session: "s" });
			await read(server);
			if (ending === "detach") void client.detach();
			else expect((await context).signal.aborted, ending).toBe(true);
			server.close();
			expect((await client.resumption)?.turns.size ?? 0, ending).toBe(0);
			expect((await context).signal.aborted, ending).toBe(true);
		}
	});

	it("ends a turn the server never handed over when its link closes, as before", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await running(handlers);
		await frames(server, 2);
		server.close();
		expect((await client.resumption)?.turns.size).toBe(0);
		expect((await context).signal.aborted).toBe(true);
		gates[0].resolve();
		gates[1].resolve();
		await Bun.sleep(20);
		expect(results).toEqual([
			{ output: { error: "The agent connection closed." }, isError: true },
			{ output: { error: "The turn has ended." }, isError: true },
		]);
	});

	/** A part of about 2 MB of UTF-8 but 1 MB of characters: bytes, not characters, pass the cap. */
	const large = { type: "text-delta" as const, id: "x", delta: "\u00e9".repeat(1_000_000) };
	const LINK_CLOSED = { output: { error: "The agent connection closed." }, isError: true };

	it(
		"never hands over a turn whose kept frames passed 32 MiB, and its link's close ends it as before",
		async () => {
			let results: HostToolResult[] = [];
			let { server, client } = await running({
				async turn(context) {
					for (let part = 0; part < 17; part++) context.emit(large);
					results.push(await context.callHostTool("read_plan", {}));
				},
			});
			// Still numbered past the cap, as the server requires.
			expect(summary(await frames(server, 18, LARGE_MS)).at(-1)).toEqual([
				"host-tool-call",
				18,
				"read_plan",
			]);
			server.send(handover(18));
			await read(server);
			server.close();
			expect((await client.resumption)?.turns.size).toBe(0);
			await until(() => results.length > 0);
			expect(results).toEqual([LINK_CLOSED]);
		},
		120_000,
	);

	it("counts against the cap only the frames after the server's cursor", async () => {
		let gate = Promise.withResolvers<void>();
		let handlers: AgentHandlers = {
			async turn(context) {
				for (let part = 0; part < 16; part++) context.emit(large);
				await gate.promise;
				for (let part = 0; part < 2; part++) context.emit(large);
				await context.callHostTool("read_plan", {});
			},
		};
		let { server, client } = await running(handlers);
		await frames(server, 16, LARGE_MS);
		server.send(handover(16));
		await read(server);
		gate.resolve();
		await Bun.sleep(50);
		server.close();
		let { asked, attaching } = await attachTo(server, handlers, (await client.resumption)!);
		expect(asked.turns).toEqual([{ session: "s", turn: "t" }]);
		server.send({
			type: "resumed",
			sessions: kept,
			turns: [{ session: "s", turn: "t", after: 16 }],
		});
		stops.push(async () => (await attaching).detach());
		await attaching;
		expect(summary(await frames(server, 3, LARGE_MS))).toEqual([
			["part", 17],
			["part", 18],
			["host-tool-call", 19, "read_plan"],
		]);
	}, 120_000);

	it(
		"ends a handed-over turn whose kept frames pass the cap as before the feature: at its link's close, or at once once that closed",
		async () => {
			for (let when of ["held", "away", "named"] as const) {
				let gate = Promise.withResolvers<void>();
				let results: HostToolResult[] = [];
				let handlers: AgentHandlers = {
					async turn(context) {
						let read = context.callHostTool("read_plan", {});
						await gate.promise;
						for (let part = 0; part < 17; part++) context.emit(large);
						let write = context.callHostTool("edit_plan", {});
						results.push(await read, await write);
					},
				};
				let { server, client } = await running(handlers);
				await frames(server, 1);
				server.send(handover(1));
				await read(server);
				if (when === "held") {
					gate.resolve();
					// Held back until the cap, then sent as before the feature.
					expect(summary(await frames(server, 2, LARGE_MS)), when).toEqual([
						["part", 18],
						["host-tool-call", 19, "edit_plan"],
					]);
				}
				server.close();
				let resumption = (await client.resumption)!;
				if (when === "held") expect(resumption.turns.size, when).toBe(0);
				if (when === "away") {
					gate.resolve();
					await until(() => results.length > 0);
				}
				let { asked, attaching } = await attachTo(server, handlers, resumption);
				if (when === "named") {
					expect(asked.turns, when).toEqual([{ session: "s", turn: "t" }]);
					gate.resolve();
				} else expect(asked, when).toEqual({ type: "resume", sessions: kept });
				await until(() => results.length > 0);
				expect(results, when).toEqual([
					LINK_CLOSED,
					when === "held"
						? LINK_CLOSED
						: { output: { error: "The turn has ended." }, isError: true },
				]);
				server.send({
					type: "resumed",
					sessions: kept,
					...(when === "named" ? { turns: [{ session: "s", turn: "t", after: 1 }] } : {}),
				});
				stops.push(async () => (await attaching).detach());
				await attaching;
				await Bun.sleep(20);
				expect(server.received.filter(message => FRAMES.has(message.type)), when).toEqual(
					when === "named"
						? [{ type: "turn-end", session: "s", turn: "t", status: "aborted", seq: 2 }]
						: [],
				);
			}
		},
		120_000,
	);
});

const ARMING = [...HANDING, "turn-reattach"];

/**
 * A client running turn `t` of session `s`, armed for `withinMs` on a link that accepted
 * `turn-reattach` (or, given `features`, on one that accepted only those).
 */
async function armed(handlers: AgentHandlers, withinMs = 5_000, features = ARMING) {
	let server = fakeServer({ features });
	let { attaching } = await attachTo(server, handlers);
	server.send({ type: "resumed", sessions: [] });
	let client = await attaching;
	stops.push(() => client.detach());
	server.send({ type: "start", session: "s", mode: "planner" });
	await server.next("started");
	server.send({ ...turn("t"), reattachWithinMs: withinMs });
	return { server, client };
}

const applied = (after: number) => ({
	type: "turn-applied" as const,
	session: "s",
	turn: "t",
	after,
});

/** Takes the turn back on a new link to `server`, from the server's cursor `after`. */
async function takeBack(
	server: ReturnType<typeof fakeServer>,
	handlers: AgentHandlers,
	resumption: Resumption,
	after: number,
) {
	let { asked, attaching } = await attachTo(server, handlers, resumption);
	expect(asked).toEqual({ type: "resume", sessions: kept, turns: [{ session: "s", turn: "t" }] });
	server.send({ type: "resumed", sessions: kept, turns: [{ session: "s", turn: "t", after }] });
	let client = await attaching;
	stops.push(() => client.detach());
	return client;
}

describe("Agent connection client keeping an armed turn when its server stops without warning", () => {
	it("keeps an armed turn running across a close with no handover, its call open and its frames held, and sends every frame after the next server's cursor", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await armed(handlers);
		// Sent as they come, before any close.
		expect(summary(await frames(server, 2))).toEqual([
			["part", 1],
			["host-tool-call", 2, "read_plan"],
		]);
		// The server process is killed: the link closes with no `turn-handover`.
		server.close();
		let resumption = (await client.resumption)!;
		expect([...resumption.turns.keys()]).toEqual(["s/t"]);
		gates[0].resolve();
		gates[1].resolve();
		await Bun.sleep(20);
		expect((await context).signal.aborted).toBe(false);
		expect(results).toEqual([]);
		expect(server.received.filter(message => FRAMES.has(message.type))).toEqual([]);

		// The next process has nothing of the turn in storage: it takes it back from the start.
		await takeBack(server, handlers, resumption, 0);
		let resent = await frames(server, 4);
		expect(summary(resent)).toEqual([
			["part", 1],
			["host-tool-call", 2, "read_plan"],
			["part", 3],
			["host-tool-call", 4, "edit_plan"],
		]);
		// The read the killed process never answered is answered by the one that took the turn back.
		answer(server, resent);
		expect(summary(await frames(server, 1))).toEqual([["turn-end", 5, "finished"]]);
		expect(results).toEqual([
			{ output: "read_plan", isError: false },
			{ output: "edit_plan", isError: false },
		]);
	});

	it("keeps open a host call an armed turn makes as its link starts to close, for the process that takes the turn back to answer", async () => {
		// The client's own socket, so the test can start its close before the close event arrives.
		let sockets: WebSocket[] = [];
		let Original = globalThis.WebSocket;
		globalThis.WebSocket = class extends Original {
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				sockets.push(this);
			}
		} as typeof WebSocket;
		let gate = Promise.withResolvers<void>();
		let results: HostToolResult[] = [];
		let handlers: AgentHandlers = {
			async turn(context) {
				context.emit({ type: "text-delta", id: "x", delta: "a" });
				await gate.promise;
				results.push(await context.callHostTool("edit_plan", {}));
			},
		};
		let started = armed(handlers);
		let { server, client } = await started.finally(() => {
			globalThis.WebSocket = Original;
		});
		await frames(server, 1);
		// The link is closing but has not closed: the call's frame goes nowhere now, and is kept.
		sockets[0]!.close(4000, "gone");
		gate.resolve();
		let resumption = (await client.resumption)!;
		expect(results).toEqual([]);
		await takeBack(server, handlers, resumption, 1);
		let resent = await frames(server, 1);
		expect(summary(resent)).toEqual([["host-tool-call", 2, "edit_plan"]]);
		answer(server, resent);
		await until(() => results.length > 0);
		expect(results).toEqual([{ output: "edit_plan", isError: false }]);
	});

	it("keeps only the frames after the server's latest turn-applied, and sends those when the turn is taken back", async () => {
		let { gates, context, handlers } = script();
		let { server, client } = await armed(handlers);
		let sent = await frames(server, 2);
		answer(server, sent);
		gates[0].resolve();
		expect(summary(await frames(server, 1))).toEqual([["part", 3]]);
		// Storage holds the turn through the read and its answer; an older cursor comes late.
		server.send(applied(2));
		server.send(applied(1));
		await read(server);
		server.close();
		let resumption = (await client.resumption)!;
		gates[1].resolve();
		await takeBack(server, handlers, resumption, 2);
		expect(summary(await frames(server, 2))).toEqual([
			["part", 3],
			["host-tool-call", 4, "edit_plan"],
		]);
		expect((await context).signal.aborted).toBe(false);
	});

	it("lets an ended armed turn go once a turn-applied covers its last frame, and keeps it for a close before that", async () => {
		for (let cursor of [5, 4] as const) {
			let { gates, handlers } = script();
			let { server, client } = await armed(handlers);
			answer(server, await frames(server, 2));
			gates[0].resolve();
			gates[1].resolve();
			let rest = await frames(server, 2);
			answer(server, rest);
			expect(summary([...rest, ...await frames(server, 1)])).toEqual([
				["part", 3],
				["host-tool-call", 4, "edit_plan"],
				["turn-end", 5, "finished"],
			]);
			server.send(applied(cursor));
			await read(server);
			server.close();
			let resumption = (await client.resumption)!;
			if (cursor === 5) {
				expect((await client.closed).reconnectWithinMs).toBeUndefined();
				expect(resumption.turns.size).toBe(0);
			} else {
				// The server may not have its end yet: a process that takes the turn back needs it.
				expect((await client.closed).reconnectWithinMs).toBe(5_000);
				expect(
					summary(resumption.turns.get("s/t")!.frames!.kept!.map(frame => JSON.parse(frame.text))),
				)
					.toEqual([["turn-end", 5, "finished"]]);
				for (let turn of resumption.turns.values()) turn.controller.abort();
			}
		}
	});

	it("counts a turn-applied only for an armed turn and a cursor no later than the last frame sent", async () => {
		for (let applies of ["past the last frame", "an unarmed turn"] as const) {
			let { gates, context, handlers } = script();
			let { server, client } = applies === "an unarmed turn"
				? await running(handlers)
				: await armed(handlers);
			await frames(server, 2);
			server.send(applied(applies === "an unarmed turn" ? 2 : 9));
			// The server hands the turn over from the start, so it needs every frame again.
			server.send(handover(0));
			await read(server);
			server.close();
			let resumption = (await client.resumption)!;
			gates[0].resolve();
			await takeBack(server, handlers, resumption, 0);
			expect(summary(await frames(server, 3)), applies).toEqual([
				["part", 1],
				["host-tool-call", 2, "read_plan"],
				["part", 3],
			]);
			expect((await context).signal.aborted, applies).toBe(false);
		}
	});

	it("keeps an armed turn no longer than 10 minutes after the close, whatever its turn asked", async () => {
		let { handlers } = script();
		let { server, client } = await armed(handlers, 1_000_000_000);
		await frames(server, 2);
		server.close();
		expect((await client.closed).reconnectWithinMs).toBe(600_000);
		(await client.resumption)!.turns.get("s/t")!.controller.abort();
	});

	it("aborts an armed turn no link takes back within reattachWithinMs of the close, and says how long to keep reconnecting", async () => {
		let { gates, results, context, handlers } = script();
		let { server, client } = await armed(handlers, 200);
		await frames(server, 2);
		gates[0].resolve();
		await Bun.sleep(250);
		// The time runs from the close, not from the turn's start.
		expect((await context).signal.aborted).toBe(false);
		server.close();
		expect(await client.closed).toEqual({ code: 1000, reason: "gone", reconnectWithinMs: 200 });
		let resumption = (await client.resumption)!;
		let turn = await context;
		await until(() => turn.signal.aborted);
		// Given up, it keeps none of its frames for anyone.
		expect(resumption.turns.get("s/t")?.frames?.kept).toBeUndefined();
		gates[1].resolve();
		await until(() => results.length > 0);
		expect(results[0]).toEqual({ output: { error: "The turn was aborted." }, isError: true });
		// Given up, it is named nowhere.
		let { asked, attaching } = await attachTo(server, handlers, resumption);
		expect(asked).toEqual({ type: "resume", sessions: kept });
		server.send({ type: "resumed", sessions: kept });
		stops.push(async () => (await attaching).detach());
		await attaching;
	});

	it("follows a turn-handover sent for an armed turn: its cursor and its time", async () => {
		let { gates, context, handlers } = script();
		let { server, client } = await armed(handlers, 60_000);
		await frames(server, 2);
		server.send(handover(1, 150));
		await read(server);
		server.close();
		expect((await client.closed).reconnectWithinMs).toBeUndefined();
		let resumption = (await client.resumption)!;
		gates[0].resolve();
		await until(() => (resumption.turns.get("s/t")?.controller.signal.aborted ?? false));
		expect((await context).signal.aborted).toBe(true);
	});

	it("takes an armed turn back unarmed on a link that did not accept turn-reattach, so its next close ends it", async () => {
		let { gates, context, handlers } = script();
		let { server, client } = await armed(handlers);
		await frames(server, 2);
		server.close();
		let resumption = (await client.resumption)!;
		let older = fakeServer({ features: HANDING });
		let { asked, attaching } = await attachTo(older, handlers, resumption);
		expect(asked.turns).toEqual([{ session: "s", turn: "t" }]);
		older.send({ type: "resumed", sessions: kept, turns: [{ session: "s", turn: "t", after: 2 }] });
		let second = await attaching;
		stops.push(() => second.detach());
		gates[0].resolve();
		expect(summary(await frames(older, 1))).toEqual([["part", 3]]);
		older.close();
		expect((await second.resumption)?.turns.size).toBe(0);
		expect((await context).signal.aborted).toBe(true);
	});

	it("ends a turn as before on a close with no handover when the link did not accept turn-reattach or the turn was not armed", async () => {
		for (let link of ["unaccepted", "unarmed"] as const) {
			let { context, handlers } = script();
			let server = fakeServer({ features: link === "unaccepted" ? HANDING : ARMING });
			let { attaching } = await attachTo(server, handlers);
			server.send({ type: "resumed", sessions: [] });
			let client = await attaching;
			stops.push(() => client.detach());
			server.send({ type: "start", session: "s", mode: "planner" });
			await server.next("started");
			server.send(
				link === "unaccepted" ? { ...turn("t"), reattachWithinMs: 5_000 } : turn("t"),
			);
			await frames(server, 2);
			server.close();
			expect((await client.closed).reconnectWithinMs, link).toBeUndefined();
			expect((await client.resumption)?.turns.size, link).toBe(0);
			expect((await context).signal.aborted, link).toBe(true);
		}
	});

	/** A part of about 2 MB of UTF-8 but 1 MB of characters: bytes, not characters, pass the cap. */
	const large = { type: "text-delta" as const, id: "x", delta: "\u00e9".repeat(1_000_000) };

	it(
		"disarms a turn whose kept frames pass 32 MiB, so a close ends it, and counts only the frames after the server's turn-applied",
		async () => {
			for (let cursor of [undefined, 16] as const) {
				let results: HostToolResult[] = [];
				let gate = Promise.withResolvers<void>();
				let { server, client } = await armed({
					async turn(context) {
						for (let part = 0; part < 16; part++) context.emit(large);
						await gate.promise;
						context.emit(large);
						results.push(await context.callHostTool("read_plan", {}));
					},
				});
				await frames(server, 16, LARGE_MS);
				if (cursor !== undefined) {
					server.send(applied(cursor));
					await read(server);
				}
				gate.resolve();
				expect(summary(await frames(server, 2, LARGE_MS)).at(-1)).toEqual([
					"host-tool-call",
					18,
					"read_plan",
				]);
				server.close();
				let resumption = (await client.resumption)!;
				if (cursor === undefined) {
					expect(resumption.turns.size).toBe(0);
					await until(() => results.length > 0);
					expect(results).toEqual([
						{ output: { error: "The agent connection closed." }, isError: true },
					]);
				} else {
					expect([...resumption.turns.keys()]).toEqual(["s/t"]);
					expect(results).toEqual([]);
					resumption.turns.get("s/t")!.controller.abort();
				}
			}
		},
		120_000,
	);
});

describe("Agent connection client facing a faulty server", () => {
	/** Answers attach, then a frame no client can parse in place of the question's answer. */
	function garblingServer() {
		let closes: { code: number; reason: string }[] = [];
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, self) {
				return self.upgrade(request) ? undefined : new Response("upgrade failed", { status: 400 });
			},
			websocket: {
				message(ws, raw) {
					let parsed = parseClientMessage(String(raw));
					if (!parsed.ok) throw new Error(parsed.message);
					if (parsed.message.type === "attach" && parsed.message.document === "garbled") {
						ws.send("not JSON");
					} else if (parsed.message.type === "attach") {
						ws.send(JSON.stringify({
							type: "attached",
							version: 1,
							document: { id: "d", title: "T", repository: "o/r" },
						}));
					} else if (parsed.message.type === "input-request") {
						ws.send(new Uint8Array([1, 2, 3]));
					}
				},
				close(_ws, code, reason) {
					closes.push({ code, reason });
				},
			},
		});
		stops.push(() => server.stop(true));
		return { url: `http://127.0.0.1:${server.port}`, closes };
	}

	async function faced(url: string) {
		let early = await connectAgent({
			url,
			token: "t",
			document: "garbled",
			handlers: {
				turn() {},
			},
		}).then(() => "attached", (error: Error) => error.message);
		let client = await connectAgent({
			url,
			token: "t",
			document: "d",
			handlers: {
				turn() {},
			},
		});
		let answer = await client.ask("s", { method: "input", title: "Name?" });
		return { early, answer, closed: await client.closed };
	}

	const expected = {
		early: "The agent connection closed before attaching (4400 malformed-message).",
		answer: {
			type: "input-result",
			request: expect.any(String),
			status: "cancelled",
			message: "The agent connection closed.",
		},
		closed: { code: 4400, reason: "malformed-message" },
	};

	it("closes the link and settles what waits on it", async () => {
		let server = garblingServer();
		expect(await faced(server.url) as unknown).toEqual(expected);
		await Bun.sleep(50);
		expect(server.closes).toEqual([expected.closed, expected.closed]);
	});

	it("does the same under Node.js's WebSocket", async () => {
		let node = Bun.which("node");
		let probe = node && Bun.spawnSync([node, "-p", "Boolean(process.features.typescript)"]);
		if (!probe || probe.stdout.toString().trim() !== "true") return;
		let server = garblingServer();
		let script = `
			import { connectAgent } from ${JSON.stringify(new URL("./client.ts", import.meta.url).href)};
			${faced.toString().replace("async function faced", "async function run")}
			console.log(JSON.stringify(await run(process.argv[1])));
		`;
		let child = Bun.spawn([node!, "--input-type=module", "-e", script, server.url], {
			stdout: "pipe",
			stderr: "pipe",
		});
		let [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
		expect(JSON.parse(stdout)).toEqual(expected);
	});
});
