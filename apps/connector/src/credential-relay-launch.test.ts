import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startAiRelay } from "./ai-relay";
import { formatRelayCredentialFile } from "./credential-relay";
import { parseHostedUses, RELAY_CREDENTIALS, RELAY_GIT } from "./hosted-services";
import { forgetExchanges } from "./machine";
import { parsePlannerUses } from "./main";
import { createOutput } from "./output";
import { dispatchedPlanners } from "./planner";
import { runWork } from "./run";
import { BOT, STARTER } from "./testing/github-grant";
import { hostSandbox } from "./testing/host-sandbox";
import { localCheckouts } from "./testing/local-checkouts";
import { RUN_AI } from "./testing/run-ai";
import type { remote } from "./mcp";

const MACHINE = "chopin_m_p6_test_machine";
const REAL_PLANNER_TOKEN = "chopin_p_real_secret_never_in_sandbox";
const REAL_MCP_TOKEN = "chopin_mcp2_real_secret_never_in_sandbox";
const REAL_RUN_TOKEN = "chopin_run_real_secret_never_in_sandbox";
const GITHUB_TOKEN = "ghs_p6_github_token";

let temps: string[] = [];
let stops: Array<() => unknown> = [];

beforeEach(() => forgetExchanges());

afterEach(async () => {
	forgetExchanges();
	for (let stop of stops.splice(0).toReversed()) {
		try {
			await stop();
		} catch {}
	}
	for (let dir of temps.splice(0)) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

async function scratch(prefix: string): Promise<string> {
	let dir = await mkdtemp(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function testCheckouts(repoRoot: string) {
	return localCheckouts({ "org/repo": repoRoot });
}

function fakeChopin(options: {
	failMcpToken?: boolean;
	onRoute?: (
		path: string,
		request: Request,
	) => Response | undefined | Promise<Response | undefined>;
} = {}) {
	let seenMcpAuth: Array<string | null> = [];
	let seenAgentAuth: Array<string | null> = [];
	let seenBridgeAuth: Array<string | null> = [];
	let server = Bun.serve<{ auth: string | null }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, bunServer): Promise<Response | undefined> {
			let url = new URL(request.url);
			let path = url.pathname;
			let custom = await options.onRoute?.(path, request);
			if (custom) return custom;
			if (path === "/.well-known/oauth-authorization-server") {
				return new Response(null, { status: 404 });
			}
			if (path === "/api/connector/planner") {
				let body = await request.json().catch(() => ({})) as { document?: string };
				return Response.json({
					token: REAL_PLANNER_TOKEN,
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: body.document ?? "doc-p6", repository: "org/repo" },
					ai: "chopin",
					guest: true,
				});
			}
			if (path === "/api/connector/mcp-token") {
				if (options.failMcpToken) {
					return Response.json({ error: "forbidden", message: "refused" }, { status: 403 });
				}
				return Response.json({
					token: REAL_MCP_TOKEN,
					expiresAt: Date.now() + 60 * 60_000,
				});
			}
			if (path === "/api/connector/github-token") {
				return Response.json({
					token: GITHUB_TOKEN,
					expiresAt: Date.now() + 60 * 60_000,
					kind: "installation",
					permissions: { contents: "write", pull_requests: "write", metadata: "read" },
					identity: BOT,
					starter: STARTER,
				});
			}
			if (path === "/api/connector/ai-launch") {
				return Response.json({
					launch: "chopin_launch_secret",
					expiresAt: Date.now() + 60 * 60_000,
					providers: [{
						provider: "openai",
						baseUrl: `${url.origin}/api/v1/ai/openai`,
						placeholder: "chopin_ai_standin",
						keyVariable: "OPENAI_API_KEY",
					}],
				});
			}
			if (path === "/mcp") {
				seenMcpAuth.push(request.headers.get("authorization"));
				return Response.json({ ok: true, got: request.headers.get("authorization") });
			}
			if (path === "/connector/mcp") {
				seenBridgeAuth.push(request.headers.get("authorization"));
				let mcpServer = new Server({ name: "fake-chopin", version: "1" }, {
					capabilities: { tools: {} },
				});
				mcpServer.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				mcpServer.setRequestHandler(
					CallToolRequestSchema,
					() => ({ content: [{ type: "text", text: "{}" }] }),
				);
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await mcpServer.connect(transport);
				return transport.handleRequest(request);
			}
			if (path === "/api/v1/agent") {
				let auth = request.headers.get("authorization");
				seenAgentAuth.push(auth);
				let proto = request.headers.get("sec-websocket-protocol");
				let ok = bunServer.upgrade(request, {
					headers: proto ? { "sec-websocket-protocol": proto } : undefined,
					data: { auth },
				});
				return ok ? undefined : new Response("bad upgrade", { status: 400 });
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(ws: any) {
				ws.send(JSON.stringify({ type: "hello", auth: ws.data.auth }));
			},
			message(ws: any, msg: any) {
				ws.send(`ack:${String(msg)}`);
			},
		},
	});
	stops.push(() => server.stop(true));
	return {
		url: `http://127.0.0.1:${server.port}`,
		seenMcpAuth,
		seenAgentAuth,
		seenBridgeAuth,
	};
}

async function seedRepo(): Promise<string> {
	let repo = await scratch("chopin-p6-repo-");
	git(repo, "init");
	git(repo, "config", "user.name", "Fixture");
	git(repo, "config", "user.email", "fixture@example.test");
	git(repo, "remote", "add", "origin", "https://github.com/org/repo.git");
	await writeFile(join(repo, "README.md"), "hello\n");
	git(repo, "add", ".");
	git(repo, "config", "commit.gpgsign", "false");
	git(repo, "commit", "-m", "init");
	return repo;
}

test("parseHostedUses and parsePlannerUses accept relay-credentials and refuse unknown planner values", () => {
	expect(parseHostedUses([RELAY_GIT, RELAY_CREDENTIALS], "agent")).toEqual([
		RELAY_CREDENTIALS,
		RELAY_GIT,
	]);
	expect(parsePlannerUses([RELAY_GIT, RELAY_CREDENTIALS], "init")).toEqual([
		RELAY_CREDENTIALS,
		RELAY_GIT,
	]);
	expect(() => parsePlannerUses(["unknown-service"], "init")).toThrow(/doesn't know/);
	expect(() => parsePlannerUses(["relay-git,relay-credentials"], "init")).toThrow(
		/Give one service per --planner-uses/,
	);
});

test("a Planner declaring relay-credentials keeps CHOPIN_PLANNER_TOKEN out of env, puts only stand-ins in files, relays MCP & Planner WS, and keeps CHOPIN_URL as Chopin origin", async () => {
	let repo = await seedRepo();
	let chopin = fakeChopin();
	let state = await scratch("chopin-p6-planner-state-");
	let reportPath = join(state, "report.json");
	let script = join(state, "probe-planner.ts");
	await writeFile(
		script,
		`import { existsSync, readFileSync, writeFileSync } from "node:fs";
let mcpFile = process.env.CHOPIN_MCP_TOKEN_FILE!;
let plannerFile = process.env.CHOPIN_PLANNER_TOKEN_FILE!;
let mcpRaw = readFileSync(mcpFile, "utf8");
let plannerRaw = readFileSync(plannerFile, "utf8");
let mcp = JSON.parse(mcpRaw) as { url: string; token: string };
let planner = JSON.parse(plannerRaw) as { url: string; token: string };
let mcpRes = await fetch(mcp.url, {
	method: "POST",
	headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
	body: "{}",
});
let mcpJson = await mcpRes.json();
let wsMsg = await new Promise<string>((resolve, reject) => {
	let ws = new WebSocket(planner.url.replace(/^http:/, "ws:"), {
		protocols: ["chopin.agent.v1"],
		headers: { Authorization: "Bearer " + planner.token },
	});
	ws.addEventListener("message", ev => { ws.close(1000, "done"); resolve(String(ev.data)); });
	ws.addEventListener("error", reject);
});
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
	chopinUrl: process.env.CHOPIN_URL,
	hasPlannerTokenEnv: "CHOPIN_PLANNER_TOKEN" in process.env,
	envBlob: JSON.stringify(process.env),
	mcpRaw,
	plannerRaw,
	mcpHasProxySidecar: existsSync(mcpFile + ".proxy"),
	plannerHasProxySidecar: existsSync(plannerFile + ".proxy"),
	mcpStatus: mcpRes.status,
	mcpJson,
	wsMsg,
}));
process.exit(0);
`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, script],
		plannerUses: [RELAY_CREDENTIALS],
		checkouts: testCheckouts(repo),
		directory: state,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		signal: stop.signal,
		sandbox: hostSandbox({ aiRelay }),
	});
	planners.assign([{ id: "doc-p6", url: `${chopin.url}/documents/doc-p6` }]);
	for (let i = 0; i < 300; i++) {
		try {
			await readFile(reportPath, "utf8");
			break;
		} catch {
			await Bun.sleep(25);
		}
	}
	stop.abort();
	await planners.stop();

	let report = JSON.parse(await readFile(reportPath, "utf8")) as {
		chopinUrl: string;
		hasPlannerTokenEnv: boolean;
		envBlob: string;
		mcpRaw: string;
		plannerRaw: string;
		mcpHasProxySidecar: boolean;
		plannerHasProxySidecar: boolean;
		mcpStatus: number;
		wsMsg: string;
	};
	expect(report.chopinUrl).toBe(chopin.url);
	expect(report.hasPlannerTokenEnv).toBe(false);
	expect(report.envBlob).not.toContain(REAL_PLANNER_TOKEN);
	expect(report.envBlob).not.toContain(REAL_MCP_TOKEN);
	expect(report.mcpRaw).not.toContain(REAL_MCP_TOKEN);
	expect(report.plannerRaw).not.toContain(REAL_PLANNER_TOKEN);
	expect(report.mcpStatus).toBe(200);
	expect(chopin.seenMcpAuth).toContain(`Bearer ${REAL_MCP_TOKEN}`);
	expect(chopin.seenAgentAuth).toContain(`Bearer ${REAL_PLANNER_TOKEN}`);
	expect(JSON.parse(report.wsMsg).auth).toBe(`Bearer ${REAL_PLANNER_TOKEN}`);
	// Non-MXC sandbox (no relayProxy) writes byte-identical 2-key {url, token} and no .proxy sidecar.
	expect(Object.keys(JSON.parse(report.mcpRaw))).toEqual(["url", "token"]);
	expect(Object.keys(JSON.parse(report.plannerRaw))).toEqual(["url", "token"]);
	expect(report.mcpHasProxySidecar).toBe(false);
	expect(report.plannerHasProxySidecar).toBe(false);

	// After the launch closes, the stand-ins no longer work
	let mcpStandIn = JSON.parse(report.mcpRaw) as { url: string; token: string };
	let after = await fetch(mcpStandIn.url, {
		method: "POST",
		headers: { authorization: `Bearer ${mcpStandIn.token}` },
		body: "{}",
	});
	expect(after.status).toBe(404);
});

test("a declaring Planner fails closed when MCP token minting fails and never writes real credentials to disk or env", async () => {
	let repo = await seedRepo();
	let chopin = fakeChopin({ failMcpToken: true });
	let state = await scratch("chopin-p6-failclosed-");
	let ranFile = join(state, "ran");
	let script = join(state, "should-not-run.ts");
	await writeFile(
		script,
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranFile)}, "ran");`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let stop = new AbortController();
	let errors: string[] = [];
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, script],
		plannerUses: [RELAY_CREDENTIALS],
		checkouts: testCheckouts(repo),
		directory: state,
		output: createOutput({ write: () => {} }, { write: line => errors.push(line) }),
		signal: stop.signal,
		sandbox: hostSandbox({ aiRelay }),
	});
	planners.assign([{ id: "doc-p6", url: `${chopin.url}/documents/doc-p6` }]);
	for (let i = 0; i < 150 && !errors.some(e => e.includes("Couldn't prepare credentials")); i++) {
		await Bun.sleep(25);
	}
	stop.abort();
	await planners.stop();
	expect(errors.some(e => e.includes("Couldn't prepare credentials"))).toBe(true);
	await expect(readFile(ranFile, "utf8")).rejects.toThrow();
	// Verify no real planner token leaked into any file under state
	let walk = async (dir: string): Promise<string[]> => {
		let out: string[] = [];
		for (let entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			let full = join(dir, entry.name);
			if (entry.isDirectory()) out.push(...await walk(full));
			else if (entry.isFile()) out.push(full);
		}
		return out;
	};
	for (let file of await walk(state)) {
		let content = await readFile(file, "utf8").catch(() => "");
		expect(content).not.toContain(REAL_PLANNER_TOKEN);
		expect(content).not.toContain(REAL_MCP_TOKEN);
	}
});

test("a Run declaring relay-credentials receives only MCP stand-in and relayed bridge with no CHOPIN_BRIDGE_TOKEN or real MCP token", async () => {
	let repo = await seedRepo();
	let chopin = fakeChopin();
	let state = await scratch("chopin-p6-run-state-");
	let dumpPath = join(state, "run-dump.json");
	let fakeAgent = join(state, "fake-acp.ts");
	await writeFile(
		fakeAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "p6-test", version: "1.0.0" },
		_meta: { "chopin/uses": ["relay-credentials"] },
	}))
	.onRequest("session/new", async ({ params }) => {
		let mcpRaw = readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8");
		let mcp = JSON.parse(mcpRaw) as { url: string; token: string };
		let res = await fetch(mcp.url, {
			method: "POST",
			headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
			body: "{}",
		});
		writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({
			mcpRaw,
			mcpStatus: res.status,
			envBlob: JSON.stringify(process.env),
			mcpServers: params.mcpServers,
		}));
		return { sessionId: "s1" };
	})
	.onRequest("session/prompt", async () => ({ stopReason: "end_turn" as const }));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let api = { call: async () => ({}) } as unknown as Awaited<ReturnType<typeof remote>>;
	await runWork(api, "implementation", {
		documentId: "doc-p6",
		build: {
			id: "build-p6-12345678",
			repositoryId: "R_1",
			checkout: { repository: "org/repo", commit: git(repo, "rev-parse", "HEAD") },
		},
		title: "Phase 6 run",
		runToken: REAL_RUN_TOKEN,
		modelChoice: {},
	}, {
		sandbox: hostSandbox({ aiRelay }),
		checkouts: testCheckouts(repo),
		directory: state,
		command: [process.execPath, fakeAgent],
		url: chopin.url,
		machine: MACHINE,
		uses: [RELAY_CREDENTIALS],
		signal: new AbortController().signal,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		heartbeatMs: 60_000,
		ai: RUN_AI,
	});

	let dump = JSON.parse(await readFile(dumpPath, "utf8")) as {
		mcpRaw: string;
		mcpStatus: number;
		envBlob: string;
		mcpServers: Array<{ name: string; env: Array<{ name: string; value: string }> }>;
	};
	expect(dump.mcpStatus).toBe(200);
	expect(dump.mcpRaw).not.toContain(REAL_MCP_TOKEN);
	expect(dump.envBlob).not.toContain(REAL_MCP_TOKEN);
	expect(dump.envBlob).not.toContain(REAL_RUN_TOKEN);
	let bridge = dump.mcpServers.find(s => s.name === "chopin-implementation");
	expect(bridge?.env.find(e => e.name === "CHOPIN_BRIDGE_TOKEN")).toBeUndefined();
	expect(bridge?.env.find(e => e.name === "CHOPIN_BRIDGE_ORIGIN")?.value).toMatch(/\/bridge$/);
	expect(JSON.stringify(bridge)).not.toContain(REAL_RUN_TOKEN);
	expect(chopin.seenMcpAuth).toContain(`Bearer ${REAL_MCP_TOKEN}`);
});

test.skipIf(process.platform !== "linux")(
	"a declaring Planner snapshot save excludes memory-only real MCP & Planner credentials from scan.json and keeps stand-ins",
	async () => {
		let docId = "doc-p6-snap";
		let snapRoot = await realpath(await scratch("chopin-p6-snap-"));
		let paths = {
			engine: join(snapRoot, "engine"),
			helper: join(snapRoot, "helper.sock"),
			images: join(snapRoot, "images"),
			baseCache: join(snapRoot, "base"),
			staging: join(snapRoot, "staging"),
			slotsDirectory: join(snapRoot, "slots"),
			exportsDirectory: join(snapRoot, "exports"),
		};
		for (
			let folder of [
				paths.images,
				paths.staging,
				paths.baseCache,
				paths.slotsDirectory,
				paths.exportsDirectory,
			]
		) {
			await mkdir(folder, { mode: 0o700 });
		}
		let slot = `planner-${createHash("sha256").update(docId).digest("hex").slice(0, 48)}`;
		let exportedWork = join(paths.exportsDirectory, `${slot}.work`, "repo");
		await mkdir(exportedWork, { recursive: true });
		let helper = createServer(socket => {
			let line = "";
			socket.on("data", async chunk => {
				line += chunk.toString();
				if (!line.endsWith("\n")) return;
				let request = JSON.parse(line) as { op: string; imageId?: string };
				let mounted = join(paths.staging, request.imageId ?? "unmounted", "fake-attached");
				if (request.op === "status") {
					let raw = await readFile(mounted, "utf8").catch(() => "null");
					socket.end(
						JSON.stringify({ ok: true, op: "status", ...(JSON.parse(raw) ?? { attached: false }) })
							+ "\n",
					);
				} else {
					if (request.op === "detach") await rm(mounted, { force: true });
					socket.end(JSON.stringify({ ok: true, op: request.op }) + "\n");
				}
			});
		});
		await new Promise<void>((resolve, reject) => {
			helper.once("error", reject);
			helper.listen(paths.helper, resolve);
		});
		stops.push(() => new Promise<void>(resolve => helper.close(() => resolve())));
		await writeFile(
			paths.engine,
			`#!/bin/sh
set -eu
shift
prev=
for arg; do
  if [ "$prev" = "--scan-secrets-file" ]; then cp "$arg" scanned.json; fi
  prev=$arg
done
case "$2" in
fetch) printf '{"base":{}}\\n' ;;
init)
  s=$(basename "$PWD")
  printf '{"attached":true,"document":"${docId}","slot":"%s","generation":0,"chain":"planner-0","root":true,"work":true,"home":true}' "$s" > fake-attached
  printf '{"chain":"planner-0"}\\n' ;;
save)
  printf '{"type":"event","event":"checkpoint-captured"}\\n'
  printf '{"type":"result","saved":true,"generation":1,"snapshotId":"snap-1","attestation":{"v":1}}\\n' ;;
esac
`,
			{ mode: 0o700 },
		);

		let repo = await seedRepo();
		let expiresAt = Date.now() + 300_000;
		let digest = "0".repeat(64);
		let helperKeyId = "a".repeat(16);
		let signed = (fields: Record<string, unknown>) => ({
			v: 1,
			keyId: "b".repeat(16),
			payload: Buffer.from(JSON.stringify({ purpose: "record", expiresAt, ...fields })).toString(
				"base64url",
			),
			signature: "A".repeat(86),
		});
		let host = "poolaccount.blob.core.windows.net";
		let sas = {
			type: "azure-sas",
			sas: "document-storage-secret",
			expiresAt: new Date(expiresAt).toISOString(),
		};
		let snapshotGrantCredentials: string[] = [];
		let chopin = fakeChopin({
			async onRoute(path, request) {
				if (path === "/api/connector/snapshot-store") {
					let body = await request.json().catch(() => ({})) as { planner?: string };
					if (body.planner) snapshotGrantCredentials.push(body.planner);
					return Response.json({
						url: `https://${host}/snapshots/repo/${docId}`,
						host,
						credential: sas,
						chain: "planner-0",
						record: signed({ document: docId, generation: 0, digest, helperKeyId }),
						base: {
							id: "pool-base",
							contentId: `base-${"c".repeat(32)}`,
							rawSha256: digest,
							compactSha256: digest,
							url: `https://${host}/snapshots/repo/_bases/pool-base`,
							host,
							credential: { ...sas, sas: "base-storage-secret" },
							record: signed({ baseId: "pool-base", digest, helperKeyId }),
						},
					});
				}
				if (
					path === "/api/connector/snapshot-store/status"
					|| path === "/api/connector/snapshot-store/alias"
				) {
					return new Response(null, { status: 204 });
				}
				return undefined;
			},
		});

		let state = await scratch("chopin-p6-snap-state-");
		let saveReport = join(state, "save-report.json");
		let standInCapture = join(state, "standins.json");
		let plannerScript = join(state, "snap-planner.ts");
		await writeFile(
			plannerScript,
			`import { readFileSync, writeFileSync } from "node:fs";
let mcp = JSON.parse(readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8"));
let planner = JSON.parse(readFileSync(process.env.CHOPIN_PLANNER_TOKEN_FILE!, "utf8"));
let gitKeyMatch = Object.values(process.env).join("\\n").match(/\\/([A-Za-z0-9_-]{16,})\\/git/);
writeFileSync(${
				JSON.stringify(standInCapture)
			}, JSON.stringify({ mcp, planner, gitKey: gitKeyMatch?.[1] }));
let service = process.env.CHOPIN_SNAPSHOT_SERVICE!;
let start = await fetch(service + "save", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ session: "s1", turn: "turn-1", kind: "turn" }),
});
let ticket = await start.json() as { ticket?: string };
let done = ticket.ticket ? await (await fetch(service + "save/" + ticket.ticket)).json() : ticket;
writeFileSync(${JSON.stringify(saveReport)}, JSON.stringify(done));
process.exit(0);
`,
		);
		let aiRelay = startAiRelay();
		stops.push(() => aiRelay.close());
		let stop = new AbortController();
		let planners = dispatchedPlanners({
			url: chopin.url,
			machine: MACHINE,
			command: [process.execPath, plannerScript],
			plannerUses: [RELAY_GIT, RELAY_CREDENTIALS],
			gitRelay: async () => true,
			snapshot: paths,
			checkouts: testCheckouts(repo),
			directory: state,
			output: createOutput({ write: () => {} }),
			signal: stop.signal,
			sandbox: hostSandbox({ aiRelay }),
		});
		planners.assign([{ id: docId, url: `${chopin.url}/documents/${docId}` }]);
		for (let i = 0; i < 500; i++) {
			try {
				await readFile(saveReport, "utf8");
				break;
			} catch {
				await Bun.sleep(50);
			}
		}
		stop.abort();
		await planners.stop();

		let saved = JSON.parse(await readFile(saveReport, "utf8")) as { saved?: boolean };
		expect(saved.saved).toBe(true);
		// Snapshot grant still used the real Planner token from connector memory!
		expect(snapshotGrantCredentials).toContain(REAL_PLANNER_TOKEN);
		let standIns = JSON.parse(await readFile(standInCapture, "utf8")) as {
			mcp: { url: string; token: string };
			planner: { url: string; token: string };
			gitKey?: string;
		};
		let scanned = JSON.parse(
			await readFile(join(paths.staging, slot, "scanned.json"), "utf8"),
		) as { values: string[] };
		let scannedText = JSON.stringify(scanned);
		// Real memory-only credentials MUST NOT appear in scan.json
		expect(scannedText).not.toContain(REAL_PLANNER_TOKEN);
		expect(scannedText).not.toContain(REAL_MCP_TOKEN);
		// Sandbox-facing stand-ins and git relay path key MUST appear in scan.json
		expect(scanned.values).toContain(standIns.mcp.token);
		expect(scanned.values).toContain(standIns.planner.token);
		expect(standIns.gitKey).toBeTruthy();
		expect(scanned.values).toContain(standIns.gitKey!);
	},
);

test("a non-declaring Planner keeps legacy CHOPIN_PLANNER_TOKEN and plain CHOPIN_MCP_TOKEN_FILE for compatibility", async () => {
	let repo = await seedRepo();
	let chopin = fakeChopin();
	let state = await scratch("chopin-p6-legacy-");
	let reportPath = join(state, "legacy.json");
	let script = join(state, "legacy-planner.ts");
	await writeFile(
		script,
		`import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
	plannerEnv: process.env.CHOPIN_PLANNER_TOKEN,
	plannerFile: readFileSync(process.env.CHOPIN_PLANNER_TOKEN_FILE!, "utf8").trim(),
	mcpFile: readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8").trim(),
}));
process.exit(0);
`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, script],
		checkouts: testCheckouts(repo),
		directory: state,
		output: createOutput({ write: () => {} }),
		signal: stop.signal,
		sandbox: hostSandbox({ aiRelay }),
	});
	planners.assign([{ id: "doc-p6", url: `${chopin.url}/documents/doc-p6` }]);
	for (let i = 0; i < 300; i++) {
		try {
			await readFile(reportPath, "utf8");
			break;
		} catch {
			await Bun.sleep(25);
		}
	}
	stop.abort();
	await planners.stop();
	let report = JSON.parse(await readFile(reportPath, "utf8")) as {
		plannerEnv: string;
		plannerFile: string;
		mcpFile: string;
	};
	expect(report.plannerEnv).toBe(REAL_PLANNER_TOKEN);
	expect(report.plannerFile).toBe(REAL_PLANNER_TOKEN);
	expect(report.mcpFile).toBe(REAL_MCP_TOKEN);
});

test("a declaring Run fails closed when MCP token minting fails and a non-declaring Run keeps plain CHOPIN_MCP_TOKEN_FILE", async () => {
	let repo = await seedRepo();
	let failing = fakeChopin({ failMcpToken: true });
	let failState = await scratch("chopin-p6-run-fail-");
	let ranFile = join(failState, "ran");
	let failAgent = join(failState, "fail-agent.ts");
	await writeFile(
		failAgent,
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranFile)}, "ran");`,
	);
	let aiRelay1 = startAiRelay();
	stops.push(() => aiRelay1.close());
	let api = { call: async () => ({}) } as unknown as Awaited<ReturnType<typeof remote>>;
	await runWork(api, "implementation", {
		documentId: "doc-p6",
		build: {
			id: "build-p6-fail",
			repositoryId: "R_1",
			checkout: { repository: "org/repo", commit: git(repo, "rev-parse", "HEAD") },
		},
		title: "Phase 6 fail-closed run",
		runToken: REAL_RUN_TOKEN,
		modelChoice: {},
	}, {
		sandbox: hostSandbox({ aiRelay: aiRelay1 }),
		checkouts: testCheckouts(repo),
		directory: failState,
		command: [process.execPath, failAgent],
		url: failing.url,
		machine: MACHINE,
		uses: [RELAY_CREDENTIALS],
		signal: new AbortController().signal,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		heartbeatMs: 60_000,
		ai: RUN_AI,
	});
	await expect(readFile(ranFile, "utf8")).rejects.toThrow();

	// Non-declaring run keeps plain CHOPIN_MCP_TOKEN_FILE while bridge still drops CHOPIN_BRIDGE_TOKEN
	let chopin = fakeChopin();
	let legacyState = await scratch("chopin-p6-run-legacy-");
	let dumpPath = join(legacyState, "legacy-run.json");
	let legacyAgent = join(legacyState, "legacy-acp.ts");
	await writeFile(
		legacyAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "legacy", version: "1.0.0" },
	}))
	.onRequest("session/new", async ({ params }) => {
		writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({
			mcpFile: readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8").trim(),
			mcpServers: params.mcpServers,
		}));
		return { sessionId: "s1" };
	})
	.onRequest("session/prompt", async () => ({ stopReason: "end_turn" as const }));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let aiRelay2 = startAiRelay();
	stops.push(() => aiRelay2.close());
	await runWork(api, "implementation", {
		documentId: "doc-p6",
		build: {
			id: "build-p6-legacy",
			repositoryId: "R_1",
			checkout: { repository: "org/repo", commit: git(repo, "rev-parse", "HEAD") },
		},
		title: "Legacy run",
		runToken: REAL_RUN_TOKEN,
		modelChoice: {},
	}, {
		sandbox: hostSandbox({ aiRelay: aiRelay2 }),
		checkouts: testCheckouts(repo),
		directory: legacyState,
		command: [process.execPath, legacyAgent],
		url: chopin.url,
		machine: MACHINE,
		signal: new AbortController().signal,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		heartbeatMs: 60_000,
		ai: RUN_AI,
	});
	let dump = JSON.parse(await readFile(dumpPath, "utf8")) as {
		mcpFile: string;
		mcpServers: Array<{ name: string; env: Array<{ name: string; value: string }> }>;
	};
	expect(dump.mcpFile).toBe(REAL_MCP_TOKEN);
	let bridge = dump.mcpServers.find(s => s.name === "chopin-implementation");
	expect(bridge?.env.find(e => e.name === "CHOPIN_BRIDGE_TOKEN")).toBeUndefined();
	expect(bridge?.env.find(e => e.name === "CHOPIN_BRIDGE_ORIGIN")?.value).toMatch(/\/bridge$/);
});

test("restarting the launch relay invalidates every stand-in from the previous relay instance", async () => {
	let chopin = fakeChopin();
	let first = startAiRelay();
	let mcp = first.openMcp!({
		origin: chopin.url,
		token: () => ({ token: REAL_MCP_TOKEN, expiresAt: Date.now() + 60_000 }),
	});
	let planner = first.openPlanner!({
		origin: chopin.url,
		token: () => REAL_PLANNER_TOKEN,
	});
	let bridge = first.openBridge!({
		origin: chopin.url,
		token: () => REAL_RUN_TOKEN,
	});
	expect(
		(await fetch(mcp.hostUrl, {
			method: "POST",
			headers: { authorization: `Bearer ${mcp.standIn}` },
			body: "{}",
		})).status,
	).toBe(200);
	await first.close();

	// Previous URLs refuse connections after relay stop, and a freshly started relay rejects the old keys with 404
	await expect(
		fetch(mcp.hostUrl, {
			method: "POST",
			headers: { authorization: `Bearer ${mcp.standIn}` },
			body: "{}",
		}),
	).rejects.toThrow();
	let second = startAiRelay();
	try {
		expect(
			(await fetch(`http://${second.host}/${mcp.key}/mcp`, {
				method: "POST",
				headers: { authorization: `Bearer ${mcp.standIn}` },
				body: "{}",
			})).status,
		).toBe(404);
		expect(
			(await fetch(`http://${second.host}/${planner.key}/planner`, {
				headers: { authorization: `Bearer ${planner.standIn}` },
			})).status,
		).toBe(404);
		expect(
			(await fetch(`http://${second.host}/${bridge.key}/bridge`, { method: "POST", body: "{}" }))
				.status,
		).toBe(404);
	} finally {
		await second.close();
	}
});

test("a Planner guest-flag flip closes BOTH /planner WS and /mcp stand-in routes immediately, before backend exit", async () => {
	let repo = await seedRepo();
	let plannerAsks = 0;
	let releaseFlip = Promise.withResolvers<void>();
	let chopin = fakeChopin({
		async onRoute(path, request) {
			if (path === "/api/connector/planner") {
				let body = await request.json().catch(() => ({})) as { document?: string };
				plannerAsks++;
				if (plannerAsks === 1) {
					return Response.json({
						token: REAL_PLANNER_TOKEN,
						// Already due for immediate renewal on first schedule(0), which waits on releaseFlip
						expiresAt: Date.now() + 1000,
						document: { id: body.document ?? "doc-p6-flip", repository: "org/repo" },
						ai: "chopin",
						guest: true,
					});
				}
				await releaseFlip.promise;
				// Flips guest from true to omitted (owner launch)
				return Response.json({
					token: "chopin_p_flipped_owner_token",
					expiresAt: Date.now() + 15 * 60_000,
					document: { id: body.document ?? "doc-p6-flip", repository: "org/repo" },
					ai: "chopin",
				});
			}
			return undefined;
		},
	});

	let state = await scratch("chopin-p6-flip-state-");
	let readyFile = join(state, "ready.json");
	let resultFile = join(state, "flip-result.json");
	let plannerScript = join(state, "stubborn-planner.ts");
	// Traps SIGTERM so the backend stays alive after guest-flip abort to observe BOTH routes closed immediately!
	await writeFile(
		plannerScript,
		`import { readFileSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
let mcp = JSON.parse(readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8"));
let planner = JSON.parse(readFileSync(process.env.CHOPIN_PLANNER_TOKEN_FILE!, "utf8"));
let ws = new WebSocket(planner.url.replace(/^http:/, "ws:"), {
	protocols: ["chopin.agent.v1"],
	headers: { Authorization: "Bearer " + planner.token },
});
let wsClosed = false;
ws.addEventListener("close", async () => {
	wsClosed = true;
	let mcpAfter = await fetch(mcp.url, {
		method: "POST",
		headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
		body: "{}",
	});
	let plannerAfter = await fetch(planner.url, {
		headers: { authorization: "Bearer " + planner.token },
	});
	writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
		wsClosed,
		mcpStatusAfterFlip: mcpAfter.status,
		plannerStatusAfterFlip: plannerAfter.status,
	}));
	process.exit(0);
});
ws.addEventListener("open", async () => {
	let mcpBefore = await fetch(mcp.url, {
		method: "POST",
		headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
		body: "{}",
	});
	writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ mcpBefore: mcpBefore.status }));
});
setInterval(() => {}, 1000);
`,
	);

	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, plannerScript],
		plannerUses: [RELAY_CREDENTIALS],
		checkouts: testCheckouts(repo),
		directory: state,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		signal: stop.signal,
		sandbox: hostSandbox({ aiRelay }),
	});
	planners.assign([{ id: "doc-p6-flip", url: `${chopin.url}/documents/doc-p6-flip` }]);

	// Wait until active WS and /mcp are both confirmed live
	for (let i = 0; i < 300; i++) {
		try {
			await readFile(readyFile, "utf8");
			break;
		} catch {
			await Bun.sleep(20);
		}
	}
	let ready = JSON.parse(await readFile(readyFile, "utf8")) as { mcpBefore: number };
	expect(ready.mcpBefore).toBe(200);

	// Trigger the guest-flag flip on renewal while the backend is still alive!
	releaseFlip.resolve();
	for (let i = 0; i < 300; i++) {
		try {
			await readFile(resultFile, "utf8");
			break;
		} catch {
			await Bun.sleep(20);
		}
	}
	let result = JSON.parse(await readFile(resultFile, "utf8")) as {
		wsClosed: boolean;
		mcpStatusAfterFlip: number;
		plannerStatusAfterFlip: number;
	};
	expect(result.wsClosed).toBe(true);
	expect(result.mcpStatusAfterFlip).toBe(404);
	expect(result.plannerStatusAfterFlip).toBe(404);

	stop.abort();
	await planners.stop();
});

test("when a sandbox sets relayProxy, Planner and Run keep 0600 stand-in files byte-identical {url,token} and write a 0600 .proxy sidecar beside each", async () => {
	let repo = await seedRepo();
	let chopin = fakeChopin();
	let state = await scratch("chopin-p6-relay-proxy-");
	let plannerReport = join(state, "planner-report.json");
	let plannerScript = join(state, "probe-planner-proxy.ts");
	await writeFile(
		plannerScript,
		`import { readFileSync, statSync, writeFileSync } from "node:fs";
let mcpFile = process.env.CHOPIN_MCP_TOKEN_FILE!;
let plannerFile = process.env.CHOPIN_PLANNER_TOKEN_FILE!;
writeFileSync(${JSON.stringify(plannerReport)}, JSON.stringify({
	mcpFile,
	plannerFile,
	mcpRaw: readFileSync(mcpFile, "utf8"),
	plannerRaw: readFileSync(plannerFile, "utf8"),
	mcpProxyRaw: readFileSync(mcpFile + ".proxy", "utf8"),
	plannerProxyRaw: readFileSync(plannerFile + ".proxy", "utf8"),
	mcpProxyMode: statSync(mcpFile + ".proxy").mode & 0o777,
	plannerProxyMode: statSync(plannerFile + ".proxy").mode & 0o777,
}));
process.exit(0);
`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let expectedProxy = "http://10.0.2.2:41343";
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, plannerScript],
		plannerUses: [RELAY_CREDENTIALS],
		checkouts: testCheckouts(repo),
		directory: state,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		signal: stop.signal,
		sandbox: { ...hostSandbox({ aiRelay }), relayProxy: expectedProxy },
	});
	planners.assign([{ id: "doc-p6-proxy", url: `${chopin.url}/documents/doc-p6-proxy` }]);
	for (let i = 0; i < 300; i++) {
		try {
			await readFile(plannerReport, "utf8");
			break;
		} catch {
			await Bun.sleep(25);
		}
	}
	stop.abort();
	await planners.stop();
	let plannerFiles = JSON.parse(await readFile(plannerReport, "utf8")) as {
		mcpFile: string;
		plannerFile: string;
		mcpRaw: string;
		plannerRaw: string;
		mcpProxyRaw: string;
		plannerProxyRaw: string;
		mcpProxyMode: number;
		plannerProxyMode: number;
	};
	// Existing stand-in JSON files stay strictly byte-identical 2-key {url, token} so older readers (e.g. 0.0.188) never choke.
	let mcpParsed = JSON.parse(plannerFiles.mcpRaw) as { url: string; token: string };
	let plannerParsed = JSON.parse(plannerFiles.plannerRaw) as { url: string; token: string };
	expect(Object.keys(mcpParsed)).toEqual(["url", "token"]);
	expect(Object.keys(plannerParsed)).toEqual(["url", "token"]);
	expect(plannerFiles.mcpRaw).toBe(formatRelayCredentialFile(mcpParsed.url, mcpParsed.token));
	expect(plannerFiles.plannerRaw).toBe(
		formatRelayCredentialFile(plannerParsed.url, plannerParsed.token),
	);
	expect(plannerFiles.mcpProxyRaw).toBe(`${expectedProxy}\n`);
	expect(plannerFiles.plannerProxyRaw).toBe(`${expectedProxy}\n`);
	if (process.platform !== "win32") {
		expect(plannerFiles.mcpProxyMode).toBe(0o600);
		expect(plannerFiles.plannerProxyMode).toBe(0o600);
	}
	// After stop(), both the stand-in files and their .proxy sidecars are removed cleanly.
	await expect(readFile(`${plannerFiles.mcpFile}.proxy`, "utf8")).rejects.toThrow();
	await expect(readFile(`${plannerFiles.plannerFile}.proxy`, "utf8")).rejects.toThrow();

	let runDump = join(state, "run-proxy-dump.json");
	let fakeAgent = join(state, "fake-acp-proxy.ts");
	await writeFile(
		fakeAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "p6-proxy-test", version: "1.0.0" },
		_meta: { "chopin/uses": ["relay-credentials"] },
	}))
	.onRequest("session/new", async () => {
		let mcpFile = process.env.CHOPIN_MCP_TOKEN_FILE!;
		writeFileSync(${JSON.stringify(runDump)}, JSON.stringify({
			mcpFile,
			mcpRaw: readFileSync(mcpFile, "utf8"),
			mcpProxyRaw: readFileSync(mcpFile + ".proxy", "utf8"),
			mcpProxyMode: statSync(mcpFile + ".proxy").mode & 0o777,
		}));
		return { sessionId: "s1" };
	})
	.onRequest("session/prompt", async () => ({ stopReason: "end_turn" as const }));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let api = { call: async () => ({}) } as unknown as Awaited<ReturnType<typeof remote>>;
	await runWork(api, "implementation", {
		documentId: "doc-p6-proxy",
		build: {
			id: "build-p6-proxy123",
			repositoryId: "R_1",
			checkout: { repository: "org/repo", commit: git(repo, "rev-parse", "HEAD") },
		},
		title: "Phase 6 proxy pin",
		runToken: REAL_RUN_TOKEN,
		modelChoice: {},
	}, {
		sandbox: { ...hostSandbox({ aiRelay }), relayProxy: expectedProxy },
		checkouts: testCheckouts(repo),
		directory: state,
		command: [process.execPath, fakeAgent],
		url: chopin.url,
		machine: MACHINE,
		uses: [RELAY_CREDENTIALS],
		signal: new AbortController().signal,
		output: createOutput({ write: () => {} }, { write: () => {} }),
		heartbeatMs: 60_000,
		ai: RUN_AI,
	});
	let runMcp = JSON.parse(await readFile(runDump, "utf8")) as {
		mcpFile: string;
		mcpRaw: string;
		mcpProxyRaw: string;
		mcpProxyMode: number;
	};
	let runMcpParsed = JSON.parse(runMcp.mcpRaw) as { url: string; token: string };
	expect(Object.keys(runMcpParsed)).toEqual(["url", "token"]);
	expect(runMcp.mcpRaw).toBe(formatRelayCredentialFile(runMcpParsed.url, runMcpParsed.token));
	expect(runMcp.mcpProxyRaw).toBe(`${expectedProxy}\n`);
	if (process.platform !== "win32") {
		expect(runMcp.mcpProxyMode).toBe(0o600);
	}
	await expect(readFile(`${runMcp.mcpFile}.proxy`, "utf8")).rejects.toThrow();
});
