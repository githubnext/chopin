import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startAiRelay } from "./ai-relay";
import { guestBridge } from "./bridge";
import {
	AGENT_FEATURES_HEADER,
	formatRelayCredentialFile,
	formatRelayProxySidecar,
	MCP_STANDIN_PREFIX,
	PLANNER_STANDIN_PREFIX,
	relayProxySidecarPath,
} from "./credential-relay";
import { bridgeEndpointUrl } from "./mcp";
import { CONNECTOR_PROTOCOL_HEADER, CONNECTOR_VERSION_HEADER } from "@chopin/protocol/connector";
import { HOST_NAME } from "./sandbox-policy";
import { startProxy } from "./sandbox-proxy";

function connectWs(
	url: string,
	options: { protocols?: string[]; headers?: Record<string, string> },
): WebSocket {
	return new WebSocket(url, options as unknown as string[]);
}

function rawUpgrade(
	url: string,
	headers: Record<string, string>,
): Promise<{
	status: number;
	body: string;
	protocol?: string;
	wwwAuthenticate?: string;
	upgrade?: string;
	retryAfter?: string;
}> {
	return new Promise((resolve, reject) => {
		let req = httpRequest(url, {
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				...headers,
			},
		});
		req.once("upgrade", (res, socket) => {
			socket.destroy();
			let proto = res.headers["sec-websocket-protocol"];
			resolve({
				status: res.statusCode ?? 101,
				body: "",
				...(typeof proto === "string" ? { protocol: proto } : {}),
			});
		});
		req.once("response", res => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", chunk => {
				body += chunk;
			});
			res.once("end", () => {
				let www = res.headers["www-authenticate"];
				let proto = res.headers["sec-websocket-protocol"];
				let upgrade = res.headers["upgrade"];
				let retryAfter = res.headers["retry-after"];
				resolve({
					status: res.statusCode ?? 0,
					body,
					...(typeof proto === "string" ? { protocol: proto } : {}),
					...(typeof www === "string" ? { wwwAuthenticate: www } : {}),
					...(typeof upgrade === "string" ? { upgrade } : {}),
					...(typeof retryAfter === "string" ? { retryAfter } : {}),
				});
			});
		});
		req.once("error", reject);
		req.end();
	});
}

function encodeServerTextFrame(payload: Buffer): Buffer {
	let header = Buffer.alloc(4);
	header[0] = 0x81;
	header[1] = 126;
	header.writeUInt16BE(payload.byteLength, 2);
	return Buffer.concat([header, payload]);
}

function encodeClientTextFrame(text: string): Buffer {
	let payload = Buffer.from(text, "utf8");
	let mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
	let masked = Buffer.alloc(payload.length);
	for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
	return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

describe("launch relay credential custody (bridge, mcp, planner)", () => {
	test("bridge relay injects runToken to /connector/mcp, strips untrusted headers, refuses bad routes and aborts on close", async () => {
		let seen: Array<
			{
				method: string;
				path: string;
				auth: string | null;
				cookie: string | null;
				origin: string | null;
				session: string | null;
				body: string;
			}
		> = [];
		let holdResolve: (() => void) | undefined;
		let upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let url = new URL(request.url);
				let body = request.method === "POST" ? await request.text() : "";
				seen.push({
					method: request.method,
					path: url.pathname + url.search,
					auth: request.headers.get("authorization"),
					cookie: request.headers.get("cookie"),
					origin: request.headers.get("origin"),
					session: request.headers.get("mcp-session-id"),
					body,
				});
				if (body === "redirect") {
					return new Response(null, {
						status: 302,
						headers: { location: "https://evil.example/steal" },
					});
				}
				if (body === "hang") {
					await new Promise<void>(resolve => {
						holdResolve = resolve;
						request.signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return new Response("aborted", { status: 499 });
				}
				return Response.json({ ok: true }, { headers: { "set-cookie": "bad=1" } });
			},
		});
		let relay = startAiRelay();
		try {
			let bridge = relay.openBridge!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => "real-run-token-secret",
			});
			expect(bridge.url).toContain("/bridge");
			expect(bridge.url).not.toContain("real-run-token-secret");

			let ok = await fetch(bridge.hostUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer attacker-token",
					cookie: "session=spoofed",
					origin: "https://evil.example",
					"mcp-session-id": "sess-1",
				},
				body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
			});
			expect(ok.status).toBe(200);
			expect(ok.headers.get("set-cookie")).toBeNull();
			expect(seen).toHaveLength(1);
			expect(seen[0]).toEqual({
				method: "POST",
				path: "/connector/mcp",
				auth: "Bearer real-run-token-secret",
				cookie: null,
				origin: null,
				session: "sess-1",
				body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
			});

			// Reject extra path, query string, wrong method, unknown key, upstream 3xx redirect
			expect((await fetch(`${bridge.hostUrl}/extra`, { method: "POST", body: "{}" })).status).toBe(
				404,
			);
			expect((await fetch(`${bridge.hostUrl}?foo=bar`, { method: "POST", body: "{}" })).status)
				.toBe(404);
			expect((await fetch(bridge.hostUrl, { method: "PUT", body: "{}" })).status).toBe(405);
			expect(
				(await fetch(`http://${relay.host}/wrongkey/bridge`, { method: "POST", body: "{}" }))
					.status,
			).toBe(404);
			let redirected = await fetch(bridge.hostUrl, { method: "POST", body: "redirect" });
			expect(redirected.status).toBe(502);
			expect(redirected.headers.get("location")).toBeNull();

			// Closing aborts in-flight requests and rejects subsequent calls with 404
			let inFlight = fetch(bridge.hostUrl, { method: "POST", body: "hang" });
			await Bun.sleep(30);
			bridge.close();
			let finished = await inFlight;
			expect(finished.status).toBeGreaterThanOrEqual(400);
			expect((await fetch(bridge.hostUrl, { method: "POST", body: "{}" })).status).toBe(404);
		} finally {
			holdResolve?.();
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("mcp relay requires both path key and stand-in bearer, isolates launches, forwards x-chopin-launch, and retries 401 once", async () => {
		let calls: Array<{ auth: string | null; launch: string | null; body: string }> = [];
		let mcpToken = "chopin_mcp2_first_real_token";
		let refreshCalls = 0;
		let upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let url = new URL(request.url);
				if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
				let auth = request.headers.get("authorization");
				let body = await request.text();
				calls.push({ auth, launch: request.headers.get("x-chopin-launch"), body });
				if (auth === "Bearer chopin_mcp2_expired_token") {
					return new Response("unauthorized", { status: 401 });
				}
				if (auth === "Bearer chopin_mcp2_always_401") {
					return new Response("unauthorized", { status: 401 });
				}
				return Response.json({ echoed: body, authSeen: auth });
			},
		});
		let relay = startAiRelay();
		try {
			let l1 = relay.openMcp!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => ({ token: mcpToken, expiresAt: Date.now() + 60_000 }),
				refresh: async () => {
					refreshCalls++;
					if (mcpToken === "chopin_mcp2_expired_token") {
						mcpToken = "chopin_mcp2_renewed_real_token";
						return { token: mcpToken, expiresAt: Date.now() + 60_000 };
					}
					return { token: mcpToken, expiresAt: Date.now() + 60_000 };
				},
			});
			let l2 = relay.openMcp!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => ({ token: "chopin_mcp2_other_launch", expiresAt: Date.now() + 60_000 }),
			});
			expect(l1.standIn.startsWith(MCP_STANDIN_PREFIX)).toBe(true);
			expect(l1.key).not.toBe(l2.key);
			expect(l1.standIn).not.toBe(l2.standIn);
			let encoded = formatRelayCredentialFile(l1.url, l1.standIn);
			expect(JSON.parse(encoded)).toEqual({ url: l1.url, token: l1.standIn });
			expect(Object.keys(JSON.parse(encoded))).toEqual(["url", "token"]);
			expect(relayProxySidecarPath("/tmp/tokens/planner")).toBe("/tmp/tokens/planner.proxy");
			expect(formatRelayProxySidecar("http://10.0.2.2:41343")).toBe("http://10.0.2.2:41343\n");

			// Missing or wrong bearer, or cross-launch stand-in -> 401 with zero upstream calls
			expect((await fetch(l1.hostUrl, { method: "POST", body: "{}" })).status).toBe(401);
			expect(
				(await fetch(l1.hostUrl, {
					method: "POST",
					headers: { authorization: `Bearer ${l2.standIn}` },
					body: "{}",
				})).status,
			).toBe(401);
			expect(
				(await fetch(l2.hostUrl, {
					method: "POST",
					headers: { authorization: `Bearer ${l1.standIn}` },
					body: "{}",
				})).status,
			).toBe(401);
			expect(calls).toHaveLength(0);

			// Valid key + stand-in forwards x-chopin-launch and injects real token
			let ok = await fetch(l1.hostUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${l1.standIn}`,
					"x-chopin-launch": "turn-launch-1",
				},
				body: '{"method":"tools/list"}',
			});
			expect(ok.status).toBe(200);
			expect(calls).toHaveLength(1);
			expect(calls[0]).toEqual({
				auth: "Bearer chopin_mcp2_first_real_token",
				launch: "turn-launch-1",
				body: '{"method":"tools/list"}',
			});

			// 401 triggers coalesced refresh and retries ONCE with renewed real token
			mcpToken = "chopin_mcp2_expired_token";
			let retried = await fetch(l1.hostUrl, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${l1.standIn}` },
				body: '{"method":"tools/call"}',
			});
			expect(retried.status).toBe(200);
			expect(refreshCalls).toBe(1);
			expect(calls.at(-1)?.auth).toBe("Bearer chopin_mcp2_renewed_real_token");

			// Synchronously throwing refresh callback does NOT leave held.refreshing permanently cached
			let syncThrowCount = 0;
			let syncToken = "chopin_mcp2_expired_token";
			let lSync = relay.openMcp!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => ({ token: syncToken, expiresAt: Date.now() + 60_000 }),
				refresh: () => {
					syncThrowCount++;
					if (syncThrowCount === 1) throw new Error("sync boom");
					syncToken = "chopin_mcp2_recovered_after_sync_throw";
					return Promise.resolve({ token: syncToken, expiresAt: Date.now() + 60_000 });
				},
			});
			expect(
				(await fetch(lSync.hostUrl, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${lSync.standIn}` },
					body: '{"method":"tools/call"}',
				})).status,
			).toBe(401);
			expect(
				(await fetch(lSync.hostUrl, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${lSync.standIn}` },
					body: '{"method":"tools/call"}',
				})).status,
			).toBe(200);
			expect(syncThrowCount).toBe(2);
			lSync.close();

			// Persistent 401 retries at most once, never loops
			let beforeCount = calls.length;
			mcpToken = "chopin_mcp2_always_401";
			let still401 = await fetch(l1.hostUrl, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${l1.standIn}` },
				body: '{"method":"tools/call"}',
			});
			expect(still401.status).toBe(401);
			expect(calls.length - beforeCount).toBe(1);

			// After close -> 404
			l1.close();
			expect(
				(await fetch(l1.hostUrl, {
					method: "POST",
					headers: { authorization: `Bearer ${l1.standIn}` },
					body: "{}",
				})).status,
			).toBe(404);
			l2.close();
		} finally {
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("planner WebSocket relay checks stand-in, relays subprotocol/features/frames/close codes, preserves refusal HTTP status, flushes pre-open frames, and retries 401 once", async () => {
		let mode: "ok" | "close4403" | "426" | "401-once" = "ok";
		let plannerToken = "chopin_p_real_first";
		let seenAuths: Array<string | null> = [];
		type UpstreamWsData = {
			auth: string | null;
			features: string | null;
			mode: "ok" | "close4403" | "426" | "401-once";
		};
		let upstream = Bun.serve<UpstreamWsData>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				let url = new URL(request.url);
				if (url.pathname !== "/api/v1/agent") return new Response("not found", { status: 404 });
				let auth = request.headers.get("authorization");
				seenAuths.push(auth);
				if (mode === "426") {
					return new Response("subprotocol-required: chopin.agent.v1", {
						status: 426,
						headers: {
							upgrade: "websocket",
							"sec-websocket-protocol": "chopin.agent.v1",
						},
					});
				}
				if (mode === "401-once" && auth === "Bearer chopin_p_expired") {
					return new Response("This Planner credential has expired.", {
						status: 401,
						headers: {
							"www-authenticate": 'Bearer realm="chopin", error="invalid_token"',
						},
					});
				}
				let proto = request.headers.get("sec-websocket-protocol");
				let features = request.headers.get(AGENT_FEATURES_HEADER);
				if (mode === "ok" && !(features ?? "").includes("turn-launches")) {
					return new Response("guest-requires-turn-launches", { status: 403 });
				}
				let ok = server.upgrade(request, {
					headers: proto ? { "sec-websocket-protocol": proto } : undefined,
					data: { auth, features, mode },
				});
				return ok ? undefined : new Response("bad upgrade", { status: 400 });
			},
			websocket: {
				open(ws: any) {
					if (ws.data.mode === "close4403") {
						ws.send(
							JSON.stringify({ type: "refused", code: "access-revoked", message: "stopped" }),
						);
						ws.close(4403, "access-revoked");
						return;
					}
					ws.send(
						JSON.stringify({ type: "welcome", auth: ws.data.auth, features: ws.data.features }),
					);
				},
				message(ws: any, msg: any) {
					ws.send(`echo:${String(msg)}`);
				},
			},
		});
		let relay = startAiRelay();
		try {
			let p1 = relay.openPlanner!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => plannerToken,
				refresh: async () => {
					if (plannerToken === "chopin_p_expired") {
						plannerToken = "chopin_p_real_renewed";
						return plannerToken;
					}
					return plannerToken;
				},
			});
			expect(p1.standIn.startsWith(PLANNER_STANDIN_PREFIX)).toBe(true);

			// Missing/wrong bearer -> 401 before upstream is contacted
			let badAuth = await rawUpgrade(p1.hostUrl, {
				Authorization: "Bearer wrong-standin",
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(badAuth.status).toBe(401);
			expect(seenAuths).toHaveLength(0);

			// Exact HTTP 426 refusal body and required upgrade headers preserved in a SINGLE upstream handshake
			mode = "426";
			let refused426 = await rawUpgrade(p1.hostUrl, {
				Authorization: `Bearer ${p1.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(refused426.status).toBe(426);
			expect(refused426.body).toContain("subprotocol-required");
			expect(refused426.upgrade).toBe("websocket");
			expect(refused426.protocol).toBe("chopin.agent.v1");
			expect(seenAuths).toHaveLength(1);

			// Normal bidirectional WebSocket with real token injected and real Chopin-Agent-Features preserved
			mode = "ok";
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(p1.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: {
						Authorization: `Bearer ${p1.standIn}`,
						"Chopin-Agent-Features": "ai-credentials,turn-launches,turn-handover",
					},
				});
				let msgs: string[] = [];
				ws.addEventListener("open", () => {
					expect(ws.protocol).toBe("chopin.agent.v1");
					ws.send("hello-planner");
				});
				ws.addEventListener("message", ev => {
					msgs.push(String(ev.data));
					if (msgs.length === 2) ws.close(1000, "done");
				});
				ws.addEventListener("close", ev => {
					expect(ev.code).toBe(1000);
					expect(JSON.parse(msgs[0]!)).toEqual({
						type: "welcome",
						auth: "Bearer chopin_p_real_first",
						features: "ai-credentials,turn-launches,turn-handover",
					});
					expect(msgs[1]).toBe("echo:hello-planner");
					resolve();
				});
				ws.addEventListener("error", reject);
			});

			// Pre-open refusal frame + 4403 close code preserved
			mode = "close4403";
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(p1.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${p1.standIn}` },
				});
				let msgs: string[] = [];
				ws.addEventListener("message", ev => msgs.push(String(ev.data)));
				ws.addEventListener("close", ev => {
					expect(msgs).toHaveLength(1);
					expect(JSON.parse(msgs[0]!)).toEqual({
						type: "refused",
						code: "access-revoked",
						message: "stopped",
					});
					expect(ev.code).toBe(4403);
					resolve();
				});
				ws.addEventListener("error", reject);
			});

			// 401 on upstream upgrade triggers one refresh and succeeds on retry
			mode = "401-once";
			plannerToken = "chopin_p_expired";
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(p1.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${p1.standIn}` },
				});
				ws.addEventListener("message", ev => {
					expect(JSON.parse(String(ev.data)).auth).toBe("Bearer chopin_p_real_renewed");
					ws.close(1000, "ok");
				});
				ws.addEventListener("close", () => resolve());
				ws.addEventListener("error", reject);
			});

			// Active WS closes immediately when launch closes, and later upgrades get 404
			mode = "ok";
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(p1.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: {
						Authorization: `Bearer ${p1.standIn}`,
						"Chopin-Agent-Features": "ai-credentials,turn-launches",
					},
				});
				ws.addEventListener("open", () => {
					p1.close();
				});
				ws.addEventListener("close", () => resolve());
				ws.addEventListener("error", reject);
			});
			let afterClose = await rawUpgrade(p1.hostUrl, {
				Authorization: `Bearer ${p1.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(afterClose.status).toBe(404);
		} finally {
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("real Node guest-bridge connects through /bridge relay without CHOPIN_BRIDGE_TOKEN and rejects untrusted relay URLs", async () => {
		expect(() => bridgeEndpointUrl("https://evil.example/abc1234567890123/bridge")).toThrow();
		expect(() => bridgeEndpointUrl("http://127.0.0.1:9999/short/bridge")).toThrow();
		expect(() => bridgeEndpointUrl("http://127.0.0.1:9999/abc1234567890123/mcp")).toThrow();

		let seenAuth: Array<string | null> = [];
		let seenProtocols: Array<string | null> = [];
		let seenVersions: Array<string | null> = [];
		let upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname !== "/connector/mcp") {
					return new Response("not found", { status: 404 });
				}
				seenAuth.push(request.headers.get("authorization"));
				seenProtocols.push(request.headers.get(CONNECTOR_PROTOCOL_HEADER));
				seenVersions.push(request.headers.get(CONNECTOR_VERSION_HEADER));
				let server = new Server(
					{ name: "chopin-test", version: "0.0.0" },
					{ capabilities: { tools: {} } },
				);
				server.setRequestHandler(ListToolsRequestSchema, async () => ({
					tools: [{ name: "ping_run", description: "test", inputSchema: { type: "object" } }],
				}));
				server.setRequestHandler(CallToolRequestSchema, async req => ({
					content: [{ type: "text", text: JSON.stringify({ called: req.params.name }) }],
				}));
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await server.connect(transport);
				try {
					return await transport.handleRequest(request);
				} finally {
					await server.close();
				}
			},
		});
		let relay = startAiRelay();
		let scratch = mkdtempSync(`${tmpdir()}/chopin-bridge-relay-`);
		try {
			let bundle = await guestBridge(scratch);
			let bridge = relay.openBridge!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => "real-run-token-memory-only",
			});
			let transport = new StdioClientTransport({
				command: "node",
				args: [bundle],
				env: {
					PATH: process.env.PATH ?? "",
					CHOPIN_BRIDGE_ORIGIN: bridge.hostUrl,
				},
			});
			let client = new Client({ name: "test-agent", version: "0.0.0" });
			await client.connect(transport);
			try {
				let tools = await client.listTools();
				expect(tools.tools.some(t => t.name === "ping_run")).toBe(true);
				let res = await client.callTool({ name: "ping_run", arguments: {} });
				expect(JSON.stringify(res)).toContain("ping_run");
				expect(seenAuth.length).toBeGreaterThan(0);
				expect(seenAuth.every(a => a === "Bearer real-run-token-memory-only")).toBe(true);
				expect(seenProtocols.every(p => p !== null && /^\d+$/.test(p))).toBe(true);
				expect(seenVersions.every(v => v !== null && v.length > 0)).toBe(true);
			} finally {
				await client.close();
				bridge.close();
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("sandboxed MCP HTTP and Planner WebSocket reach the relay via host.chopin.internal through the allowlist proxy", async () => {
		let seenMcp: Array<string | null> = [];
		let seenWs: Array<string | null> = [];
		let upstream = Bun.serve<{ auth: string | null }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				let url = new URL(request.url);
				if (url.pathname === "/mcp") {
					seenMcp.push(request.headers.get("authorization"));
					return Response.json({ ok: true });
				}
				if (url.pathname === "/api/v1/agent") {
					let auth = request.headers.get("authorization");
					seenWs.push(auth);
					let proto = request.headers.get("sec-websocket-protocol");
					let ok = server.upgrade(request, {
						headers: proto ? { "sec-websocket-protocol": proto } : undefined,
						data: { auth },
					});
					return ok ? undefined : new Response("bad upgrade", { status: 400 });
				}
				return new Response("not found", { status: 404 });
			},
			websocket: {
				open(ws) {
					ws.send(JSON.stringify({ auth: ws.data.auth }));
				},
				message(ws, msg) {
					ws.send(`proxied:${String(msg)}`);
				},
			},
		});
		let relay = startAiRelay({ reachedAs: HOST_NAME });
		let proxy = await startProxy({ hosts: [relay.host] });
		try {
			let mcp = relay.openMcp!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => ({ token: "chopin_mcp2_via_proxy", expiresAt: Date.now() + 60_000 }),
			});
			let planner = relay.openPlanner!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => "chopin_p_via_proxy",
			});
			expect(mcp.url).toStartWith(`http://${HOST_NAME}:`);
			expect(planner.url).toStartWith(`http://${HOST_NAME}:`);

			// HTTP POST through allowlist proxy (as sandboxed fetch uses HTTP_PROXY)
			let mcpRes = await fetch(mcp.url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${mcp.standIn}`,
					"content-type": "application/json",
				},
				body: "{}",
				proxy: proxy.url,
			} as RequestInit);
			expect(mcpRes.status).toBe(200);
			expect(seenMcp).toEqual(["Bearer chopin_mcp2_via_proxy"]);

			// Real Node WebSocket with HTTP_PROXY + NODE_USE_ENV_PROXY=1 through allowlist proxy
			let wsProc = Bun.spawn(
				[
					"node",
					"-e",
					`
let ws = new WebSocket(${JSON.stringify(planner.url.replace(/^http:/, "ws:"))}, {
	protocols: ["chopin.agent.v1"],
	headers: { Authorization: "Bearer " + ${JSON.stringify(planner.standIn)} },
});
let got = [];
ws.addEventListener("open", () => ws.send("hi"));
ws.addEventListener("message", ev => {
	got.push(String(ev.data));
	if (got.length === 2) {
		console.log(JSON.stringify(got));
		ws.close(1000, "done");
	}
});
ws.addEventListener("error", () => process.exit(1));
`,
				],
				{
					env: {
						PATH: process.env.PATH ?? "",
						HTTP_PROXY: proxy.url,
						http_proxy: proxy.url,
						NODE_USE_ENV_PROXY: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			let [wsOut, wsErr, wsCode] = await Promise.all([
				new Response(wsProc.stdout).text(),
				new Response(wsProc.stderr).text(),
				wsProc.exited,
			]);
			expect(wsCode, wsErr).toBe(0);
			expect(JSON.parse(wsOut.trim())).toEqual([
				JSON.stringify({ auth: "Bearer chopin_p_via_proxy" }),
				"proxied:hi",
			]);
			expect(seenWs).toEqual(["Bearer chopin_p_via_proxy"]);
			mcp.close();
			planner.close();
		} finally {
			await proxy.close();
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("MCP relay releases concurrency slot on interrupted POST body and aborts slow body reads on launch close", async () => {
		let upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let body = await request.text();
				return Response.json({ echoed: body });
			},
		});
		let relay = startAiRelay();
		try {
			let mcp = relay.openMcp!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => ({ token: "chopin_mcp2_cap", expiresAt: Date.now() + 60_000 }),
				refresh: async () => ({ token: "chopin_mcp2_cap", expiresAt: Date.now() + 60_000 }),
				maxConcurrent: 1,
			});
			let target = new URL(mcp.hostUrl);
			// Send a POST claiming Content-Length: 100 and destroy the socket mid-body
			await new Promise<void>(resolve => {
				let req = httpRequest({
					host: target.hostname,
					port: Number(target.port),
					method: "POST",
					path: target.pathname,
					headers: {
						Authorization: `Bearer ${mcp.standIn}`,
						"Content-Type": "application/json",
						"Content-Length": "100",
					},
				});
				req.on("error", () => resolve());
				req.write('{"partial":');
				setTimeout(() => {
					req.destroy();
					resolve();
				}, 30);
			});
			await Bun.sleep(40);

			// Next healthy call MUST succeed (slot was NOT leaked!)
			let healthy = await fetch(mcp.hostUrl, {
				method: "POST",
				headers: {
					authorization: `Bearer ${mcp.standIn}`,
					"content-type": "application/json",
				},
				body: '{"ok":true}',
			});
			expect(healthy.status).toBe(200);
			expect(await healthy.json()).toEqual({ echoed: '{"ok":true}' });

			// Stalled POST body is aborted promptly when launch closes
			let stalledDone = new Promise<number>(resolve => {
				let req = httpRequest(
					{
						host: target.hostname,
						port: Number(target.port),
						method: "POST",
						path: target.pathname,
						headers: {
							Authorization: `Bearer ${mcp.standIn}`,
							"Content-Type": "application/json",
							"Content-Length": "100",
						},
					},
					res => {
						res.resume();
						res.once("end", () => resolve(res.statusCode ?? 0));
					},
				);
				req.on("error", () => resolve(499));
				req.write('{"stalled":');
				setTimeout(() => mcp.close(), 30);
			});
			expect(await stalledDone).toBeGreaterThanOrEqual(400);
		} finally {
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("Planner socket cap stays reserved through 401 coalesced refresh and retry, and preserves 401 www-authenticate", async () => {
		let upstreamAttempts = 0;
		let token = "chopin_p_expired_cap";
		let refreshStarted = Promise.withResolvers<void>();
		let releaseRefresh = Promise.withResolvers<void>();
		let upstream = Bun.serve<{ auth: string | null }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				upstreamAttempts++;
				let auth = request.headers.get("authorization");
				if (auth === "Bearer chopin_p_expired_cap" || auth === "Bearer chopin_p_bad_always") {
					return new Response("expired", {
						status: 401,
						headers: { "www-authenticate": 'Bearer realm="chopin", error="invalid_token"' },
					});
				}
				let proto = request.headers.get("sec-websocket-protocol");
				let ok = server.upgrade(request, {
					headers: proto ? { "sec-websocket-protocol": proto } : undefined,
					data: { auth },
				});
				return ok ? undefined : new Response("bad", { status: 400 });
			},
			websocket: {
				open(ws) {
					ws.send(JSON.stringify({ auth: ws.data.auth }));
				},
				message() {},
			},
		});
		let relay = startAiRelay();
		try {
			let p = relay.openPlanner!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => token,
				maxSockets: 1,
				refresh: async () => {
					refreshStarted.resolve();
					await releaseRefresh.promise;
					token = "chopin_p_renewed_cap";
					return token;
				},
			});

			// First upgrade hits 401 and pauses inside refresh, holding the 1 slot
			let firstDone = new Promise<string>((resolve, reject) => {
				let ws = connectWs(p.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${p.standIn}` },
				});
				ws.addEventListener("message", ev => {
					resolve(String(ev.data));
					ws.close(1000, "done");
				});
				ws.addEventListener("error", reject);
			});
			await refreshStarted.promise;

			// Second concurrent upgrade MUST get 429 with zero additional upstream attempts
			let beforeSecond = upstreamAttempts;
			let second = await rawUpgrade(p.hostUrl, {
				Authorization: `Bearer ${p.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(second.status).toBe(429);
			expect(upstreamAttempts).toBe(beforeSecond);

			// Release refresh -> first succeeds and closes -> slot is freed for a subsequent upgrade
			releaseRefresh.resolve();
			expect(JSON.parse(await firstDone)).toEqual({ auth: "Bearer chopin_p_renewed_cap" });
			await Bun.sleep(40);

			// Verify persistent 401 preserves www-authenticate in one attempt when refresh returns same token
			let pNoRefresh = relay.openPlanner!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => "chopin_p_bad_always",
				maxSockets: 1,
			});
			let before401 = upstreamAttempts;
			let refused401 = await rawUpgrade(pNoRefresh.hostUrl, {
				Authorization: `Bearer ${pNoRefresh.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(refused401.status).toBe(401);
			expect(refused401.wwwAuthenticate).toContain('error="invalid_token"');
			expect(upstreamAttempts - before401).toBe(1);

			// Slot was released after refusal, so another upgrade is admitted (not 429)
			let secondRefused = await rawUpgrade(pNoRefresh.hostUrl, {
				Authorization: `Bearer ${pNoRefresh.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(secondRefused.status).toBe(401);

			// Synchronously throwing Planner refresh callback does NOT stick held.refreshing permanently
			let plannerSyncCalls = 0;
			let plannerSyncToken = "chopin_p_expired_cap";
			let pSync = relay.openPlanner!({
				origin: `http://127.0.0.1:${upstream.port}`,
				token: () => plannerSyncToken,
				maxSockets: 1,
				refresh: () => {
					plannerSyncCalls++;
					if (plannerSyncCalls === 1) throw new Error("sync boom");
					plannerSyncToken = "chopin_p_recovered_sync";
					return Promise.resolve(plannerSyncToken);
				},
			});
			expect(
				(await rawUpgrade(pSync.hostUrl, {
					Authorization: `Bearer ${pSync.standIn}`,
					"Sec-WebSocket-Protocol": "chopin.agent.v1",
				})).status,
			).toBe(401);
			expect(
				(await rawUpgrade(pSync.hostUrl, {
					Authorization: `Bearer ${pSync.standIn}`,
					"Sec-WebSocket-Protocol": "chopin.agent.v1",
				})).status,
			).toBe(101);
			expect(plannerSyncCalls).toBe(2);
			pSync.close();
			p.close();
			pNoRefresh.close();
		} finally {
			await relay.close();
			await upstream.stop(true);
		}
	});

	test("Planner relay rejects unoffered subprotocol or extension negotiation with 502 and destroys upstream", async () => {
		let mode: "bad-proto" | "bad-ext" | "bad-upgrade" = "bad-proto";
		let peerEnded = 0;
		let sockets: Array<import("node:stream").Duplex> = [];
		let server = createHttpServer();
		server.on("upgrade", (req, socket) => {
			sockets.push(socket);
			let key = req.headers["sec-websocket-key"] ?? "";
			let accept = createHash("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			let counted = false;
			let markDone = () => {
				if (counted) return;
				counted = true;
				peerEnded++;
				socket.destroy();
			};
			socket.once("end", markDone);
			socket.once("close", markDone);
			socket.on("data", () => {});
			let extra = mode === "bad-proto"
				? "Sec-WebSocket-Protocol: evil.other.v9\r\n"
				: mode === "bad-ext"
				? "Sec-WebSocket-Extensions: permessage-deflate\r\n"
				: "";
			let upgradeVal = mode === "bad-upgrade" ? "not-websocket" : "websocket";
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${upgradeVal}\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}\r\n`,
			);
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		let port = (server.address() as { port: number }).port;
		let relay = startAiRelay();
		try {
			let p = relay.openPlanner!({
				origin: `http://127.0.0.1:${port}`,
				token: () => "chopin_p_real",
			});
			for (let nextMode of ["bad-proto", "bad-ext", "bad-upgrade"] as const) {
				mode = nextMode;
				let res = await rawUpgrade(p.hostUrl, {
					Authorization: `Bearer ${p.standIn}`,
					"Sec-WebSocket-Protocol": "chopin.agent.v1",
				});
				expect(res.status).toBe(502);
				expect(res.protocol).toBeUndefined();
			}
			await Bun.sleep(40);
			expect(peerEnded).toBe(3);
			p.close();
		} finally {
			for (let s of sockets) s.destroy();
			await relay.close();
			server.closeAllConnections?.();
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});

	test("Planner relay keeps slot until upstream TCP closes, enforces forced-close deadline, destroys immediately on launch close, and bounds slow-peer buffering in both directions", async () => {
		let pauseUpstream = false;
		let floodClient = false;
		let floodFramesSent = 0;
		let floodUpstreamClosed = false;
		let upstreamClosed = 0;
		let openSockets: Array<import("node:stream").Duplex> = [];
		let server = createHttpServer();
		server.on("upgrade", (req, socket) => {
			let key = req.headers["sec-websocket-key"] ?? "";
			let accept = createHash("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			openSockets.push(socket);
			let isFlood = floodClient;
			if (isFlood) {
				floodFramesSent = 0;
				floodUpstreamClosed = false;
			}
			let counted = false;
			let markClosed = () => {
				if (counted) return;
				counted = true;
				upstreamClosed++;
				if (isFlood) floodUpstreamClosed = true;
				socket.destroy();
			};
			socket.once("end", markClosed);
			socket.once("close", markClosed);
			socket.once("error", markClosed);
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: chopin.agent.v1\r\n\r\n`,
			);
			// Intentionally ignore client close frames so TCP stays open until relay forces destroy!
			if (pauseUpstream) {
				socket.pause();
			} else if (isFlood) {
				// Wait for the client's post-101 "go" frame so entry.client is guaranteed attached
				// (exercising the post-open slow-consumer path rather than pre-open queueing), then
				// blast individually permitted 4 KiB frames (< 16 KiB maxQueueBytes).
				let started = false;
				let frame = encodeServerTextFrame(Buffer.alloc(4 * 1024, 0x79));
				let pump = () => {
					while (!socket.destroyed && floodFramesSent < 4096) {
						floodFramesSent++;
						if (!socket.write(frame)) {
							socket.once("drain", pump);
							return;
						}
					}
				};
				socket.on("data", () => {
					if (started) return;
					started = true;
					pump();
				});
			} else {
				socket.on("data", () => {});
			}
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		let port = (server.address() as { port: number }).port;
		let relay = startAiRelay();
		try {
			// 1. Stalled upstream close: slot stays held until forced closeTimeoutMs destroys the TCP socket
			let p = relay.openPlanner!({
				origin: `http://127.0.0.1:${port}`,
				token: () => "chopin_p_real",
				maxSockets: 1,
				closeTimeoutMs: 120,
			});
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(p.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${p.standIn}` },
				});
				ws.addEventListener("open", () => ws.close(1000, "done"));
				ws.addEventListener("close", () => resolve());
				ws.addEventListener("error", reject);
			});
			// Immediately after client close, upstream TCP is still open -> slot MUST stay held (429)!
			let duringDrain = await rawUpgrade(p.hostUrl, {
				Authorization: `Bearer ${p.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(duringDrain.status).toBe(429);

			// After forced closeTimeoutMs, upstream TCP is destroyed and the slot is released (101)!
			await Bun.sleep(180);
			expect(upstreamClosed).toBe(1);
			let afterDeadline = await rawUpgrade(p.hostUrl, {
				Authorization: `Bearer ${p.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(afterDeadline.status).toBe(101);
			await Bun.sleep(180);

			// 2. Launch termination (p.close()) destroys upstream immediately without waiting for closeTimeoutMs
			let pFast = relay.openPlanner!({
				origin: `http://127.0.0.1:${port}`,
				token: () => "chopin_p_real",
				maxSockets: 1,
				closeTimeoutMs: 5_000,
			});
			let beforeFast = upstreamClosed;
			await new Promise<void>((resolve, reject) => {
				let ws = connectWs(pFast.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${pFast.standIn}` },
				});
				ws.addEventListener("open", () => pFast.close());
				ws.addEventListener("close", () => resolve());
				ws.addEventListener("error", reject);
			});
			await Bun.sleep(50);
			expect(upstreamClosed).toBe(beforeFast + 1);

			// 3a. Client -> upstream cumulative backpressure with individually permitted messages (4 KiB < 16 KiB)
			pauseUpstream = true;
			let pBounded = relay.openPlanner!({
				origin: `http://127.0.0.1:${port}`,
				token: () => "chopin_p_real",
				maxSockets: 1,
				maxQueueBytes: 16 * 1024,
			});
			let clientFramesSent = 0;
			let closeCode = await new Promise<number>((resolve, reject) => {
				let ws = connectWs(pBounded.hostUrl.replace(/^http:/, "ws:"), {
					protocols: ["chopin.agent.v1"],
					headers: { Authorization: `Bearer ${pBounded.standIn}` },
				});
				let chunk = "x".repeat(4 * 1024);
				let timer: ReturnType<typeof setInterval> | undefined;
				let done = (code: number) => {
					if (timer) clearInterval(timer);
					resolve(code);
				};
				ws.addEventListener("open", () => {
					timer = setInterval(() => {
						for (let i = 0; i < 64 && ws.readyState === 1; i++) {
							clientFramesSent++;
							ws.send(chunk);
						}
					}, 2);
				});
				ws.addEventListener("close", ev => done(ev.code));
				ws.addEventListener("error", () => done(1006));
				setTimeout(() => {
					if (timer) clearInterval(timer);
					reject(new Error("expected client->upstream cumulative backpressure close"));
				}, 5_000);
			});
			expect(closeCode).toBe(1011);
			expect(clientFramesSent).toBeGreaterThanOrEqual(5);
			await Bun.sleep(50);
			pauseUpstream = false;
			let afterClientBackpressure = await rawUpgrade(pBounded.hostUrl, {
				Authorization: `Bearer ${pBounded.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(afterClientBackpressure.status).toBe(101);
			pBounded.close();

			// 3b. Upstream -> client cumulative backpressure with individually permitted messages (4 KiB < 16 KiB)
			// Use a fresh Planner relay with a long closeTimeoutMs so only slow-consumer backpressure can destroy
			// this client's paired upstream socket within the test window.
			floodClient = true;
			let pDownstream = relay.openPlanner!({
				origin: `http://127.0.0.1:${port}`,
				token: () => "chopin_p_real",
				maxSockets: 1,
				maxQueueBytes: 16 * 1024,
				closeTimeoutMs: 5_000,
			});
			let slowTarget = new URL(pDownstream.hostUrl);
			let slowResult = await new Promise<{ statusLine: string; framesSent: number; tail: Buffer }>(
				(resolve, reject) => {
					let sock = tcpConnect(Number(slowTarget.port), slowTarget.hostname, () => {
						openSockets.push(sock);
						let key = Buffer.from("slow-client-key!").toString("base64");
						sock.write(
							`GET ${slowTarget.pathname} HTTP/1.1\r\n`
								+ `Host: ${slowTarget.host}\r\n`
								+ `Upgrade: websocket\r\n`
								+ `Connection: Upgrade\r\n`
								+ `Sec-WebSocket-Version: 13\r\n`
								+ `Sec-WebSocket-Key: ${key}\r\n`
								+ `Sec-WebSocket-Protocol: chopin.agent.v1\r\n`
								+ `Authorization: Bearer ${pDownstream.standIn}\r\n\r\n`,
						);
					});
					let headerBuf = "";
					let statusLine = "";
					let upgraded = false;
					let draining = false;
					let tail = Buffer.alloc(0);
					let settled = false;
					let finish = (err?: Error) => {
						if (settled) return;
						settled = true;
						clearInterval(poll);
						clearTimeout(deadline);
						sock.destroy();
						if (err) reject(err);
						else resolve({ statusLine, framesSent: floodFramesSent, tail });
					};
					sock.on("data", chunk => {
						if (!upgraded) {
							headerBuf += chunk.toString("latin1");
							let headerEnd = headerBuf.indexOf("\r\n\r\n");
							if (headerEnd === -1) return;
							statusLine = headerBuf.slice(0, headerBuf.indexOf("\r\n"));
							if (!statusLine.startsWith("HTTP/1.1 101 ")) {
								finish(new Error(`expected HTTP 101 upgrade, got "${statusLine}"`));
								return;
							}
							upgraded = true;
							// Signal upstream that the relay's client WebSocket is open, then pause reading so
							// outbound frames accumulate past maxQueueBytes and trigger 1008 "slow-consumer".
							sock.write(encodeClientTextFrame("go"));
							sock.pause();
							return;
						}
						let bytes = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
						tail = Buffer.concat([tail.subarray(Math.max(0, tail.length - 64)), bytes]);
					});
					sock.once("end", () => {
						if (draining) finish();
					});
					sock.once("close", () => {
						if (!upgraded) finish(new Error("downstream socket closed before HTTP 101 upgrade"));
						else if (draining) finish();
					});
					sock.once("error", err => {
						if (!upgraded) finish(err);
						else if (draining) finish();
					});
					// Wait specifically for THIS upgraded client's paired upstream socket to be destroyed by slow-consumer,
					// then resume the client socket to read the relay's exact WebSocket close frame (1008 "slow-consumer").
					let poll = setInterval(() => {
						if (upgraded && floodUpstreamClosed && !draining) {
							draining = true;
							clearInterval(poll);
							sock.resume();
						}
					}, 15);
					let deadline = setTimeout(
						() => finish(new Error("expected upstream->client cumulative backpressure close")),
						4_000,
					);
				},
			);
			expect(slowResult.statusLine).toMatch(/^HTTP\/1\.1 101 /);
			expect(slowResult.framesSent).toBeGreaterThanOrEqual(5);
			expect(floodUpstreamClosed).toBe(true);
			let expectedCloseFrame = Buffer.concat([
				Buffer.from([0x88, 15, 0x03, 0xf0]),
				Buffer.from("slow-consumer", "utf8"),
			]);
			expect(slowResult.tail.includes(expectedCloseFrame)).toBe(true);
			floodClient = false;
			await Bun.sleep(50);
			let afterUpstreamBackpressure = await rawUpgrade(pDownstream.hostUrl, {
				Authorization: `Bearer ${pDownstream.standIn}`,
				"Sec-WebSocket-Protocol": "chopin.agent.v1",
			});
			expect(afterUpstreamBackpressure.status).toBe(101);
			p.close();
			pDownstream.close();
		} finally {
			for (let s of openSockets) s.destroy();
			await relay.close();
			server.closeAllConnections?.();
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});
});
