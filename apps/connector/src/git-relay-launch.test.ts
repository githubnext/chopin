import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentInfo, agentUses, checkAgent, GITHUB_TOOLS, parseHostedUses, RELAY_GIT } from "./acp";
import { RELAY_GIT_HEADER } from "./hosted-services";
import { startAiRelay, useGitProxyPush } from "./ai-relay";
import { MachineError } from "../../server/src/auth/machines";
import { gitAccess, type GitAccessSources } from "../../server/src/experiments/git-access";
import { registerGitProxyRoutes } from "../../server/src/experiments/git-routes";
import { sweepStaleStagingRefs } from "../../server/src/experiments/git-staging-sweep";
import { credentialDigest, McpTokens } from "../../server/src/experiments/mcp-token";
import { RemoteGitAccess } from "../../server/src/git-proxy/access";
import { fakeGitHub } from "../../server/src/git-proxy/fake-github.test-fixtures";
import { ProxyInstallationTokens } from "../../server/src/git-proxy/installation-tokens";
import { InternalClient } from "../../server/src/git-proxy/internal";
import { publicKeysOf } from "../../server/src/git-proxy/main";
import { PushLimits } from "../../server/src/git-proxy/push-limits";
import { createReceivePackHandlers } from "../../server/src/git-proxy/receive-pack";
import { RemoteDocumentRefs } from "../../server/src/git-proxy/refs-client";
import { createGitProxy } from "../../server/src/git-proxy/server";
import { GitHubUpstream } from "../../server/src/git-proxy/upstream";
import { RestGitHubPushApi } from "../../server/src/git-proxy/workflows";
import { storedPullRequestRefs } from "../../server/src/github/as-app";
import { Router } from "../../server/src/http/router";
import { handler as mcpHandler } from "../../server/src/mcp";
import { launchPullRequests } from "../../server/src/mcp/hosted";
import { MemoryStorage } from "../../server/src/storage/memory/adapter";
import type { StoredMachine } from "../../server/src/storage/model";
import {
	DOCUMENT,
	FORK_ID,
	MONA,
	REPOSITORY,
	world as githubWorld,
} from "../../server/src/github/as-app.test-fixtures";
import { UsageError } from "./args";
import { checkouts } from "./checkouts";
import { readConfig, updateConfig } from "./config";
import { githubEnvironment, memoryGitHubToken } from "./github-token";
import { RELAY_CREDENTIALS } from "./hosted-services";
import { agentBinaryFingerprint, COMMANDS, createAgentUsesTracker, parsePlannerUses } from "./main";
import { serverGitRelay, serverHostedCapabilities } from "./machine";
import { createOutput } from "./output";
import { dispatchedPlanners } from "./planner";
import { runWork } from "./run";
import { BOT, STARTER } from "./testing/github-grant";
import { HOST_SANDBOX, hostSandbox } from "./testing/host-sandbox";
import { localCheckouts } from "./testing/local-checkouts";
import { RUN_AI } from "./testing/run-ai";

const MACHINE = `chopin_m_${"M".repeat(43)}`;
const FULL_TOKEN = `ghs_${"F".repeat(36)}`;
const NARROW_TOKEN = `ghs_${"N".repeat(36)}`;

let stops: Array<() => unknown> = [];
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

async function scratch(prefix = "chopin-p4-launch-") {
	let dir = await mkdtemp(join(tmpdir(), prefix));
	stops.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function runGit(
	cwd: string,
	args: string[],
	env: Record<string, string | undefined> = {},
) {
	let result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Chopin Test",
			GIT_AUTHOR_EMAIL: "test@chopin.invalid",
			GIT_COMMITTER_NAME: "Chopin Test",
			GIT_COMMITTER_EMAIL: "test@chopin.invalid",
			...env,
		},
		timeout: 20_000,
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
	}
	return result.stdout;
}

async function seedBareRepo(root: string, repoPath: string) {
	let bare = join(root, repoPath);
	await mkdir(bare, { recursive: true });
	runGit(bare, ["init", "--bare", "-b", "main"]);
	runGit(bare, ["config", "http.receivepack", "true"]);
	let seed = await scratch("chopin-p4-seed-");
	runGit(seed, ["init", "-b", "main"]);
	await writeFile(join(seed, "README.md"), "seed\n");
	runGit(seed, ["add", "README.md"]);
	runGit(seed, ["commit", "-m", "seed"]);
	let commit = runGit(seed, ["rev-parse", "HEAD"]).trim();
	runGit(seed, ["remote", "add", "origin", bare]);
	runGit(seed, ["push", "-q", "origin", "main"]);
	return { bare, commit };
}

async function startGitHttpServer(root: string, requireToken: string) {
	let seen: Array<{ method: string; path: string; auth: string | null }> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let url = new URL(request.url);
			let auth = request.headers.get("authorization");
			seen.push({ method: request.method, path: `${url.pathname}${url.search}`, auth });
			let expected = `Basic ${Buffer.from(`x-access-token:${requireToken}`).toString("base64")}`;
			if (auth !== expected) return new Response("unauthorized\n", { status: 401 });
			let body = request.method === "POST"
				? Buffer.from(await request.arrayBuffer())
				: Buffer.alloc(0);
			let child = spawn("git", ["http-backend"], {
				env: {
					PATH: process.env.PATH,
					GIT_PROJECT_ROOT: root,
					GIT_HTTP_EXPORT_ALL: "1",
					REQUEST_METHOD: request.method,
					PATH_INFO: url.pathname,
					QUERY_STRING: url.search.replace(/^\?/, ""),
					CONTENT_TYPE: request.headers.get("content-type") ?? "",
					CONTENT_LENGTH: String(body.byteLength),
					REMOTE_USER: "x-access-token",
					...(request.headers.get("git-protocol")
						? { HTTP_GIT_PROTOCOL: request.headers.get("git-protocol")! }
						: {}),
				},
			});
			let chunks: Buffer[] = [];
			child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
			if (body.byteLength) child.stdin.write(body);
			child.stdin.end();
			let code = await new Promise<number | null>(resolve => child.once("close", resolve));
			if (code !== 0) return new Response("http-backend failed", { status: 500 });
			let raw = Buffer.concat(chunks);
			let split = raw.indexOf("\r\n\r\n");
			let sep = 4;
			if (split < 0) {
				split = raw.indexOf("\n\n");
				sep = 2;
			}
			let headText = raw.subarray(0, split).toString("latin1");
			let payload = raw.subarray(split + sep);
			let status = 200;
			let headers = new Headers();
			for (let line of headText.split(/\r?\n/)) {
				let idx = line.indexOf(":");
				if (idx < 0) continue;
				let name = line.slice(0, idx).trim();
				let value = line.slice(idx + 1).trim();
				if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]) || 200;
				else headers.append(name, value);
			}
			return new Response(payload, { status, headers });
		},
	});
	stops.push(() => server.stop(true));
	return { origin: `http://127.0.0.1:${server.port}`, seen };
}

/** Recursively reads every file under `folder` to verify no full token leaked to disk. */
async function allFilesText(folder: string): Promise<string[]> {
	let contents: string[] = [];
	let entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
	for (let entry of entries) {
		let full = join(folder, entry.name);
		if (entry.isDirectory()) contents.push(...await allFilesText(full));
		else if (entry.isFile()) contents.push(await readFile(full, "utf8").catch(() => ""));
	}
	return contents;
}

/** Fake Chopin server modeling both new (`gitRelay: true`) and old (strict, no `uses`) servers. */
function fakeChopin(options: {
	gitRelay: boolean;
	githubTools?: boolean;
	gitPush?: boolean;
	failNarrow?: boolean;
	onRoute?: (path: string, request: Request) => Response | Promise<Response> | undefined;
}) {
	let tokenRequests: Array<Record<string, unknown>> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (options.onRoute) {
				let handled = await options.onRoute(path, request);
				if (handled) return handled;
			}
			if (path === "/api/connector/version") {
				return Response.json({
					protocol: { min: 2, max: 9 },
					version: "0.0.76",
					...(options.gitRelay ? { gitRelay: true } : {}),
					...(options.githubTools ? { githubTools: true } : {}),
					...(options.gitPush ? { gitPush: true } : {}),
				});
			}
			if (path === "/api/connector/github-token") {
				let body = await request.json() as Record<string, unknown>;
				tokenRequests.push(body);
				if ("uses" in body) {
					let uses = Array.isArray(body.uses) ? body.uses : [];
					if (uses.includes(GITHUB_TOOLS)) {
						return Response.json({ error: "github-token-forbidden" }, { status: 403 });
					}
					if (!options.gitRelay || options.failNarrow) {
						return Response.json({ error: "invalid-request" }, { status: 400 });
					}
					return Response.json({
						token: NARROW_TOKEN,
						expiresAt: Date.now() + 3_600_000,
						kind: "installation",
						permissions: { contents: "read", pull_requests: "write", metadata: "read" },
						identity: BOT,
						starter: STARTER,
					});
				}
				return Response.json({
					token: FULL_TOKEN,
					expiresAt: Date.now() + 3_600_000,
					kind: "installation",
					permissions: { contents: "write", pull_requests: "write", metadata: "read" },
					identity: BOT,
					starter: STARTER,
				});
			}
			if (path === "/api/connector/planner") {
				let body = await request.json() as { document: string };
				return Response.json({
					token: `chopin_p_${"P".repeat(36)}`,
					expiresAt: Date.now() + 900_000,
					document: { id: body.document, repository: "org/repo" },
					ai: "chopin",
					guest: true,
				});
			}
			if (path === "/api/connector/mcp-token") {
				return Response.json({
					token: `chopin_mcp_${"C".repeat(43)}`,
					expiresAt: Date.now() + 900_000,
				});
			}
			return new Response(null, { status: 404 });
		},
	});
	stops.push(() => server.stop(true));
	return { url: `http://127.0.0.1:${server.port}`, tokenRequests };
}

test("agentInfo, agentUses and checkAgent extract _meta['chopin/uses'], tolerate odd _meta without it, and refuse malformed chopin/uses", async () => {
	expect(agentInfo({
		agentInfo: { name: "Atomic", version: "0.12.10" },
		_meta: { "chopin/uses": ["relay-git", "unknown-future"] },
	})).toEqual({ name: "Atomic", version: "0.12.10", uses: ["relay-git"] });
	// Absent, null, non-object _meta, or _meta without chopin/uses stays undeclared (third-party safe).
	for (
		let benign of [
			{ agentInfo: { name: "Plain" } },
			{ agentInfo: { name: "Plain" }, _meta: null },
			{ agentInfo: { name: "Plain" }, _meta: "odd" },
			{ agentInfo: { name: "Plain" }, _meta: [] },
			{ agentInfo: { name: "Plain" }, _meta: { vendor: 1 } },
		]
	) {
		expect(agentUses(benign)).toEqual([]);
		expect(agentInfo(benign)).toEqual({ name: "Plain" });
	}
	// Explicitly present but malformed chopin/uses throws naming the agent and expected shape.
	for (let bad of ["relay-git", null, 42, {}, [123], [null], [""], ["relay-git", 7]]) {
		expect(() => parseHostedUses(bad, "Atomic")).toThrow(
			'Atomic returned an invalid _meta["chopin/uses"] value: expected an array of strings such as ["relay-git"].',
		);
		expect(() => agentUses({ agentInfo: { name: "Atomic" }, _meta: { "chopin/uses": bad } }))
			.toThrow('Atomic returned an invalid _meta["chopin/uses"] value');
	}

	let dir = await scratch("chopin-p4-acp-");
	let script = join(dir, "declaring-acp.ts");
	await writeFile(
		script,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
let app = new AgentApp().onRequest("initialize", async () => ({
	protocolVersion: PROTOCOL_VERSION,
	agentInfo: { name: "Declaring", version: "1.0.0" },
	_meta: { "chopin/uses": ["relay-git"] },
}));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let heard: unknown;
	let failed = await checkAgent([process.execPath, script], {
		cwd: dir,
		env: process.env,
		sandbox: HOST_SANDBOX,
		onInfo: info => heard = info,
	});
	expect(failed).toBeUndefined();
	expect(heard).toEqual({ name: "Declaring", version: "1.0.0", uses: ["relay-git"] });

	// Real ACP agent returning an explicitly malformed chopin/uses fails checkAgent closed.
	let badScript = join(dir, "malformed-acp.ts");
	await writeFile(
		badScript,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
let app = new AgentApp().onRequest("initialize", async () => ({
	protocolVersion: PROTOCOL_VERSION,
	agentInfo: { name: "BrokenAgent", version: "1.0.0" },
	_meta: { "chopin/uses": "relay-git" },
}));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let badHeard = false;
	let badUses = false;
	let badFailed = await checkAgent([process.execPath, badScript], {
		cwd: dir,
		env: process.env,
		sandbox: HOST_SANDBOX,
		onInfo: () => {
			badHeard = true;
		},
		onUses: () => {
			badUses = true;
		},
	});
	expect(badFailed).toBeDefined();
	expect(badFailed!.how).toContain('BrokenAgent returned an invalid _meta["chopin/uses"] value');
	expect(badHeard).toBe(false);
	expect(badUses).toBe(false);
});

test("parsePlannerUses and CLI checks validate --planner-uses and require --planner-command", () => {
	expect(parsePlannerUses(["relay-git"], "init")).toEqual(["relay-git"]);
	expect(parsePlannerUses(["relay-git", "relay-git"], "connect")).toEqual(["relay-git"]);
	expect(() => parsePlannerUses(["bogus"], "init")).toThrow(UsageError);
	expect(() => parsePlannerUses(["relay-git,relay-git"], "init")).toThrow(UsageError);
	expect(() => parsePlannerUses([" "], "init")).toThrow(UsageError);
	expect(() =>
		COMMANDS.init.check!([
			"--agent",
			"atomic",
			"--planner-command",
			"my-planner",
			"--planner-uses",
			"relay-git",
		])
	).not.toThrow();
	expect(() => COMMANDS.init.check!(["--agent", "atomic", "--planner-uses", "relay-git"])).toThrow(
		UsageError,
	);
	expect(() =>
		COMMANDS.init.check!([
			"--agent",
			"atomic",
			"--planner-command",
			"my-planner",
			"--planner-uses",
			"unknown",
		])
	).toThrow(UsageError);
});

test("memoryGitHubToken keeps full tokens only in memory, renews, and revokes on stop", async () => {
	let first = `ghs_${"1".repeat(36)}`;
	let second = `ghs_${"2".repeat(36)}`;
	let count = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let body = await request.json() as Record<string, unknown>;
			expect("uses" in body).toBe(false);
			count++;
			return Response.json({
				token: count === 1 ? first : second,
				expiresAt: Date.now() + (count === 1 ? 1000 : 3_600_000),
				kind: "installation",
				identity: BOT,
				starter: STARTER,
			});
		},
	});
	stops.push(() => server.stop(true));
	let revoked: string[] = [];
	let mem = await memoryGitHubToken({
		url: `http://127.0.0.1:${server.port}`,
		machine: MACHINE,
		repository: "org/repo",
		purpose: "run",
		run: "r1",
		renewBeforeMs: 60_000,
		revoke: async token => {
			revoked.push(token);
		},
	});
	expect(mem.current()?.token).toBe(first);
	let deadline = Date.now() + 10_000;
	while (mem.current()?.token !== second && Date.now() < deadline) await Bun.sleep(10);
	expect(mem.current()?.token).toBe(second);
	expect(mem.secrets()).toEqual([first, second]);
	await mem.stop();
	expect(mem.current()).toBeUndefined();
	let revokeDeadline = Date.now() + 5_000;
	while (!revoked.includes(second) && Date.now() < revokeDeadline) await Bun.sleep(10);
	expect(revoked).toContain(second);
});

test("githubEnvironment with gitRelayBaseUrl leaves no github.com credential helper even when global config has one", async () => {
	let dir = await scratch("chopin-p4-cred-");
	let global = join(dir, "gitconfig");
	await writeFile(global, `[credential]\n\thelper = "!echo password=ambient; :"\n`);
	let env = githubEnvironment(
		{
			token: NARROW_TOKEN,
			expiresAt: Date.now() + 3_600_000,
			file: join(dir, "github"),
			config: join(dir, "gh"),
			identity: BOT,
			starter: STARTER,
			expired: new AbortController().signal,
			secrets: () => [NARROW_TOKEN],
			stop: async () => {},
		},
		"org/repo",
		{ gitRelayBaseUrl: "http://127.0.0.1:9999/k/git" },
	);
	let filled = spawnSync("git", ["credential", "fill"], {
		cwd: dir,
		encoding: "utf8",
		input: "protocol=https\nhost=github.com\n\n",
		env: {
			PATH: process.env.PATH,
			HOME: dir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: global,
			...env,
		},
	});
	expect(filled.stdout).not.toContain("password=");
	expect(filled.stdout).not.toContain(NARROW_TOKEN);
	expect(filled.stdout).not.toContain("ambient");
	expect(Object.values(env).some(value => value.includes("x-access-token"))).toBe(false);
});

test("a declaring run keeps full token out of env and files, pushes through the relay, and revokes both tokens on end", async () => {
	let gitRoot = await scratch("chopin-p4-run-git-");
	let { bare, commit } = await seedBareRepo(gitRoot, "org/repo.git");
	let upstream = await startGitHttpServer(gitRoot, FULL_TOKEN);
	let chopin = fakeChopin({ gitRelay: true });
	let state = await scratch("chopin-p4-run-state-");
	let captureFile = join(state, "captured.json");
	let agentScript = join(state, "push-agent.ts");
	await writeFile(
		agentScript,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

function readTree(dir: string): Record<string, string> {
	let out: Record<string, string> = {};
	for (let entry of readdirSync(dir)) {
		let full = join(dir, entry);
		let st = statSync(full);
		if (st.isDirectory()) Object.assign(out, readTree(full));
		else if (st.isFile()) out[full] = readFileSync(full, "utf8");
	}
	return out;
}

let cwd = "";
let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "PushAgent", version: "1.0.0" },
		_meta: { "chopin/uses": ["relay-git"] },
	}))
	.onRequest("session/new", async ({ params }) => {
		cwd = params.cwd;
		return { sessionId: "s1" };
	})
	.onRequest("session/prompt", async () => {
		let tokenDir = join(process.env.CHOPIN_GITHUB_TOKEN_FILE!, "..");
		let files = readTree(tokenDir);
		writeFileSync(join(cwd, "from-run.txt"), "pushed from declaring run\\n");
		for (let args of [
			["add", "from-run.txt"],
			["commit", "-m", "commit from run"],
			["push", "-q", "origin", "HEAD:refs/heads/chopin/run-test"],
		]) {
			let res = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
			if (res.status !== 0) throw new Error(\`git \${args.join(" ")} failed: \${res.stderr}\`);
		}
		writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ env: process.env, files }));
		return { stopReason: "end_turn" as const };
	});
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let aiRelay = startAiRelay();
	stops.push(() => aiRelay.close());
	let sandbox = hostSandbox({ aiRelay });
	let revoked: string[] = [];
	let api = {
		call: async () => ({}),
	} as unknown as Parameters<typeof runWork>[0];
	await runWork(
		api,
		"implementation",
		{
			documentId: "doc-1",
			build: {
				id: "build-12345678",
				repositoryId: "R_1",
				checkout: { repository: "org/repo", commit },
			},
			title: "Phase 4 run",
			runToken: "chopin_r_token",
			modelChoice: {},
		},
		{
			sandbox,
			checkouts: checkouts(),
			directory: state,
			command: [process.execPath, agentScript],
			url: chopin.url,
			machine: MACHINE,
			uses: [RELAY_GIT],
			gitUpstreamBase: upstream.origin,
			gitRedirectBase: upstream.origin,
			revokeGitHub: async token => {
				revoked.push(token);
			},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	let captured = JSON.parse(await readFile(captureFile, "utf8")) as {
		env: Record<string, string>;
		files: Record<string, string>;
	};
	// Scan EVERY env var and EVERY file in the token folder: zero full tokens, only narrowed token.
	expect(JSON.stringify(captured.env)).not.toContain(FULL_TOKEN);
	expect(JSON.stringify(captured.files)).not.toContain(FULL_TOKEN);
	expect(JSON.stringify(captured.files)).toContain(NARROW_TOKEN);
	expect(Object.values(captured.env).some(value => value.includes("x-access-token"))).toBe(false);
	// Server received one narrowed ask (with uses) and one full ask (without uses).
	expect(chopin.tokenRequests.some(req => Array.isArray(req.uses))).toBe(true);
	expect(chopin.tokenRequests.some(req => !("uses" in req))).toBe(true);
	// Push reached the bare repository via the relay with the full token.
	expect(runGit(bare, ["show", "refs/heads/chopin/run-test:from-run.txt"])).toBe(
		"pushed from declaring run\n",
	);
	expect(upstream.seen.some(item => item.path.includes("git-receive-pack"))).toBe(true);
	// Both narrowed and full tokens revoked at end.
	let deadline = Date.now() + 5_000;
	while (
		(!revoked.includes(NARROW_TOKEN) || !revoked.includes(FULL_TOKEN)) && Date.now() < deadline
	) {
		await Bun.sleep(10);
	}
	expect(revoked).toContain(NARROW_TOKEN);
	expect(revoked).toContain(FULL_TOKEN);
	// Also verify no lingering full token files anywhere in state dir.
	let remainingFiles = await allFilesText(state);
	for (let text of remainingFiles) expect(text).not.toContain(FULL_TOKEN);
});

test("a declaring run on an old server (no gitRelay) sends no uses field, and a partial mint failure revokes the full token", async () => {
	// Case 1: old server with no gitRelay -> never sends `uses`, never hits 400.
	let oldServer = fakeChopin({ gitRelay: false });
	let state1 = await scratch("chopin-p4-old-");
	let gitRoot = await scratch("chopin-p4-old-git-");
	let { commit } = await seedBareRepo(gitRoot, "org/repo.git");
	let noopAgent = join(state1, "noop.ts");
	await writeFile(
		noopAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
new AgentApp()
	.onRequest("initialize", async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "Noop" } }))
	.onRequest("session/new", async () => ({ sessionId: "s1" }))
	.onRequest("session/prompt", async () => ({ stopReason: "end_turn" as const }))
	.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let localRepo = await scratch("chopin-p4-local-");
	runGit(localRepo, ["clone", "-q", join(gitRoot, "org/repo.git"), "."]);
	let api = { call: async () => ({}) } as unknown as Parameters<typeof runWork>[0];
	let oldCaptured = join(state1, "old-captured.json");
	await writeFile(
		noopAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
new AgentApp()
	.onRequest("initialize", async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "Noop" } }))
	.onRequest("session/new", async () => ({ sessionId: "s1" }))
	.onRequest("session/prompt", async () => {
		writeFileSync(${JSON.stringify(oldCaptured)}, JSON.stringify(process.env));
		return { stopReason: "end_turn" as const };
	})
	.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	await runWork(
		api,
		"implementation",
		{
			documentId: "doc-1",
			build: { id: "build-old", repositoryId: "R_1", checkout: { repository: "org/repo", commit } },
			title: "Old server",
			runToken: "r-old",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: localCheckouts({ "org/repo": localRepo }),
			directory: state1,
			command: [process.execPath, noopAgent],
			url: oldServer.url,
			machine: MACHINE,
			uses: [RELAY_GIT],
			revokeGitHub: async () => {},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	expect(oldServer.tokenRequests.length).toBeGreaterThan(0);
	for (let req of oldServer.tokenRequests) expect("uses" in req).toBe(false);
	let oldEnv = JSON.parse(await readFile(oldCaptured, "utf8")) as Record<string, string>;
	expect(Object.values(oldEnv).some(value => value.includes("x-access-token"))).toBe(true);

	// Case 2: mid-mint server rollback (version said gitRelay: true, but narrowed mint returns 400) ->
	// fails closed and revokes the full token immediately!
	let rollingBack = fakeChopin({ gitRelay: true, failNarrow: true });
	let revoked: string[] = [];
	let state2 = await scratch("chopin-p4-rollback-");
	await runWork(
		api,
		"implementation",
		{
			documentId: "doc-1",
			build: { id: "build-rb", repositoryId: "R_1", checkout: { repository: "org/repo", commit } },
			title: "Rollback",
			runToken: "r-rb",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: checkouts(),
			directory: state2,
			command: [process.execPath, noopAgent],
			url: rollingBack.url,
			machine: MACHINE,
			uses: [RELAY_GIT],
			revokeGitHub: async token => {
				revoked.push(token);
			},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	let deadline = Date.now() + 5_000;
	while (!revoked.includes(FULL_TOKEN) && Date.now() < deadline) await Bun.sleep(10);
	expect(revoked).toContain(FULL_TOKEN);
});

for (let uses of [[RELAY_GIT], [RELAY_GIT, RELAY_GIT_HEADER]]) {
	test(`a Planner declaring ${uses.join(" and ")} keeps full token out of env and files (including CHOPIN_GITHUB_TOKEN) and pushes through the relay`, async () => {
		let gitRoot = await scratch("chopin-p4-planner-git-");
		let { bare } = await seedBareRepo(gitRoot, "org/repo.git");
		let upstream = await startGitHttpServer(gitRoot, FULL_TOKEN);
		let chopin = fakeChopin({ gitRelay: true });
		let state = await scratch("chopin-p4-planner-state-");
		let captureFile = join(state, "planner-captured.json");
		let plannerScript = join(state, "fake-planner.ts");
		await writeFile(
			plannerScript,
			`import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function readTree(dir: string): Record<string, string> {
	let out: Record<string, string> = {};
	for (let entry of readdirSync(dir)) {
		let full = join(dir, entry);
		let st = statSync(full);
		if (st.isDirectory()) Object.assign(out, readTree(full));
		else if (st.isFile()) out[full] = readFileSync(full, "utf8");
	}
	return out;
}

let cwd = process.cwd();
let tokenDir = join(process.env.CHOPIN_GITHUB_TOKEN_FILE!, "..");
let files = readTree(tokenDir);
writeFileSync(join(cwd, "from-planner.txt"), "pushed from declaring planner\\n");
for (let args of [
	["checkout", "-q", "-B", "chopin/planner-test"],
	["add", "from-planner.txt"],
	["commit", "-m", "commit from planner"],
	["push", "-q", "origin", "HEAD:refs/heads/chopin/planner-test"],
]) {
	let res = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
	if (res.status !== 0) throw new Error(\`git \${args.join(" ")} failed: \${res.stderr}\`);
}
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ env: process.env, files }));
process.exit(0);
`,
		);
		let aiRelay = startAiRelay();
		stops.push(() => aiRelay.close());
		let sandbox = hostSandbox({ aiRelay });
		let revoked: string[] = [];
		let stop = new AbortController();
		let planners = dispatchedPlanners({
			url: chopin.url,
			machine: MACHINE,
			command: [process.execPath, plannerScript],
			plannerUses: uses,
			gitUpstreamBase: upstream.origin,
			gitRedirectBase: upstream.origin,
			revokeGitHub: async token => {
				revoked.push(token);
			},
			checkouts: checkouts(),
			directory: state,
			output: createOutput({ write: () => {} }),
			signal: stop.signal,
			sandbox,
		});
		planners.assign([{ id: "doc-p1", url: `${chopin.url}/documents/doc-p1` }]);
		let deadline = Date.now() + 25_000;
		while (Date.now() < deadline) {
			try {
				await readFile(captureFile, "utf8");
				break;
			} catch {
				await Bun.sleep(50);
			}
		}
		stop.abort();
		await planners.stop();
		let revokeDeadline = Date.now() + 5_000;
		while (
			(!revoked.includes(FULL_TOKEN) || !revoked.includes(NARROW_TOKEN))
			&& Date.now() < revokeDeadline
		) {
			await Bun.sleep(20);
		}
		let captured = JSON.parse(await readFile(captureFile, "utf8")) as {
			env: Record<string, string>;
			files: Record<string, string>;
		};
		expect(captured.env.CHOPIN_GITHUB_TOKEN).toBe(NARROW_TOKEN);
		expect(JSON.stringify(captured.env)).not.toContain(FULL_TOKEN);
		expect(JSON.stringify(captured.files)).not.toContain(FULL_TOKEN);
		expect(JSON.stringify(captured.files)).toContain(NARROW_TOKEN);
		expect(Object.values(captured.env).some(value => value.includes("x-access-token"))).toBe(false);
		expect(runGit(bare, ["show", "refs/heads/chopin/planner-test:from-planner.txt"])).toBe(
			"pushed from declaring planner\n",
		);
		expect(revoked).toContain(FULL_TOKEN);
		expect(revoked).toContain(NARROW_TOKEN);
		let settings = Object.entries(captured.env).filter(([name]) =>
			/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)
		).map(([, value]) => value);
		let header = settings.map(value => /^x-chopin-relay-key: (.+)$/.exec(value)?.[1]).find(Boolean);
		if (uses.includes(RELAY_GIT_HEADER)) {
			expect(header).toBeDefined();
			expect(settings.filter(value => value.includes(header!))).toEqual([
				`x-chopin-relay-key: ${header}`,
			]);
		} else {
			expect(header).toBeUndefined();
		}
	});
}

test("serverGitRelay reads gitRelay from /api/connector/version, and non-declaring launches stay unchanged on a gitRelay server", async () => {
	let withRelay = fakeChopin({ gitRelay: true });
	let withoutRelay = fakeChopin({ gitRelay: false });
	expect(await serverGitRelay(withRelay.url, AbortSignal.timeout(5_000))).toBe(true);
	expect(await serverGitRelay(withoutRelay.url, AbortSignal.timeout(5_000))).toBe(false);

	// Non-declaring run on a gitRelay server sends NO `uses`, keeps full token and github.com helper.
	let gitRoot = await scratch("chopin-p4-nondecl-git-");
	let { commit } = await seedBareRepo(gitRoot, "org/repo.git");
	let state = await scratch("chopin-p4-nondecl-state-");
	let captureFile = join(state, "nondecl.json");
	let agentScript = join(state, "inspect-agent.ts");
	await writeFile(
		agentScript,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
new AgentApp()
	.onRequest("initialize", async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "Plain" } }))
	.onRequest("session/new", async () => ({ sessionId: "s1" }))
	.onRequest("session/prompt", async () => {
		writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.env));
		return { stopReason: "end_turn" as const };
	})
	.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	let localRepo = await scratch("chopin-p4-nondecl-local-");
	runGit(localRepo, ["clone", "-q", join(gitRoot, "org/repo.git"), "."]);
	let api = { call: async () => ({}) } as unknown as Parameters<typeof runWork>[0];
	await runWork(
		api,
		"implementation",
		{
			documentId: "doc-1",
			build: { id: "build-nd", repositoryId: "R_1", checkout: { repository: "org/repo", commit } },
			title: "Non-declaring",
			runToken: "r-nd",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: localCheckouts({ "org/repo": localRepo }),
			directory: state,
			command: [process.execPath, agentScript],
			url: withRelay.url,
			machine: MACHINE,
			uses: [],
			revokeGitHub: async () => {},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	expect(withRelay.tokenRequests).toHaveLength(1);
	expect("uses" in withRelay.tokenRequests[0]!).toBe(false);
	let capturedEnv = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, string>;
	expect(Object.values(capturedEnv).some(value => value.includes("x-access-token"))).toBe(true);
});

test("agentBinaryFingerprint changes when the agent binary or staged tools change", async () => {
	let dir = await scratch("chopin-p4-fp-");
	let bin = join(dir, "agent.sh");
	await writeFile(bin, "#!/bin/sh\necho v1\n");
	let fp1 = agentBinaryFingerprint([bin], HOST_SANDBOX);
	expect(fp1).toBeDefined();
	await writeFile(bin, "#!/bin/sh\necho version-2-longer\n");
	let fp2 = agentBinaryFingerprint([bin], HOST_SANDBOX);
	expect(fp2).not.toBe(fp1);
	let fpStaged = agentBinaryFingerprint([bin], {
		...HOST_SANDBOX,
		staged: { mxc: { version: "1", sha256: "a" }, tools: ["atomic-v2"] },
	});
	expect(fpStaged).not.toBe(fp2);
});

test("transient /api/connector/version failures retry and fail closed for declaring runs and Planners without minting a full token into the sandbox", async () => {
	// 1. serverGitRelay retries transient 503 and succeeds when the server recovers.
	let versionCalls = 0;
	let flaky = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname === "/api/connector/version") {
				versionCalls++;
				if (versionCalls < 3) return new Response("busy", { status: 503 });
				return Response.json({ protocol: { min: 2, max: 8 }, version: null, gitRelay: true });
			}
			return new Response(null, { status: 404 });
		},
	});
	stops.push(() => flaky.stop(true));
	expect(await serverGitRelay(`http://127.0.0.1:${flaky.port}`, AbortSignal.timeout(5_000), 10))
		.toBe(true);
	expect(versionCalls).toBe(3);

	// 2. Persistent 503 on /api/connector/version fails closed for BOTH a declaring run and a
	// declaring Planner: neither mints a full token into the sandbox.
	let tokenAsks = 0;
	let downVersion = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/version") return new Response("unavailable", { status: 503 });
			if (path === "/api/connector/github-token") {
				tokenAsks++;
				return Response.json({
					token: FULL_TOKEN,
					expiresAt: Date.now() + 3_600_000,
					kind: "installation",
					identity: BOT,
					starter: STARTER,
				});
			}
			if (path === "/api/connector/planner") {
				let body = await request.json() as { document: string };
				return Response.json({
					token: `chopin_p_${"P".repeat(36)}`,
					expiresAt: Date.now() + 900_000,
					document: { id: body.document, repository: "org/repo" },
					ai: "chopin",
					guest: true,
				});
			}
			return new Response(null, { status: 404 });
		},
	});
	stops.push(() => downVersion.stop(true));
	let downUrl = `http://127.0.0.1:${downVersion.port}`;

	// Declaring run fails closed and requests zero GitHub tokens.
	let runState = await scratch("chopin-p4-down-run-");
	let reported: Array<[string, Record<string, unknown>]> = [];
	let api = {
		call: async (name: string, args: Record<string, unknown> = {}) => {
			reported.push([name, args]);
			return {};
		},
	} as unknown as Parameters<typeof runWork>[0];
	await runWork(
		api,
		"implementation",
		{
			documentId: "doc-down",
			build: {
				id: "build-down",
				repositoryId: "R_1",
				checkout: { repository: "org/repo", commit: "a".repeat(40) },
			},
			title: "Down version",
			runToken: "r-down",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: checkouts(),
			directory: runState,
			command: [process.execPath, "-e", "process.exit(0)"],
			url: downUrl,
			machine: MACHINE,
			uses: [RELAY_GIT],
			gitRelay: signal => serverGitRelay(downUrl, signal, 5),
			revokeGitHub: async () => {},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	expect(tokenAsks).toBe(0);
	expect(
		reported.some(([name, args]) =>
			name === "report_implementation_build" && args.state === "failed"
		),
	)
		.toBe(true);

	// Declaring Planner also fails closed on persistent 503 without asking for a full token.
	let plannerState = await scratch("chopin-p4-down-planner-");
	let errors: string[] = [];
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: downUrl,
		machine: MACHINE,
		command: [process.execPath, "-e", "process.exit(0)"],
		plannerUses: [RELAY_GIT],
		gitRelay: signal => serverGitRelay(downUrl, signal, 5),
		checkouts: checkouts(),
		directory: plannerState,
		output: createOutput(
			{ write: () => {} },
			{
				write: text => {
					errors.push(text);
				},
			},
		),
		signal: stop.signal,
		sandbox: HOST_SANDBOX,
	});
	planners.assign([{ id: "doc-p-down", url: `${downUrl}/documents/doc-p-down` }]);
	let deadline = Date.now() + 10_000;
	while (
		!errors.some(line => line.includes("Can't check hosted capabilities")) && Date.now() < deadline
	) {
		await Bun.sleep(20);
	}
	stop.abort();
	await planners.stop();
	expect(errors.some(line => line.includes("Can't check hosted capabilities"))).toBe(true);
	expect(tokenAsks).toBe(0);

	// 3. Malformed, unreadable, captive-portal HTML, or non-version HTTP 200 /api/connector/version
	//    payloads throw (never silently treated as a confirmed older server).
	for (
		let [badBody, contentType] of [
			["<!doctype html><html><body>Sign in</body></html>", "text/html"],
			["not-json", "application/json"],
			["[]", "application/json"],
			["{}", "application/json"],
			[JSON.stringify({ ok: true }), "application/json"],
			[JSON.stringify({ protocol: [] }), "application/json"],
			[JSON.stringify({ protocol: [10] }), "application/json"],
			[JSON.stringify({ protocol: { min: 8, max: 2 }, version: null }), "application/json"],
			[JSON.stringify({ protocol: { min: "2", max: "8" }, version: null }), "application/json"],
			[JSON.stringify({ protocol: { min: 2, max: 8 }, version: 123 }), "application/json"],
			[
				JSON.stringify({ protocol: { min: 2, max: 8 }, version: null, gitRelay: "yes" }),
				"application/json",
			],
			[
				JSON.stringify({ protocol: { min: 2, max: 9 }, version: null, githubTools: "yes" }),
				"application/json",
			],
			[
				JSON.stringify({ protocol: { min: 2, max: 9 }, version: null, gitPush: 1 }),
				"application/json",
			],
			[
				JSON.stringify({ protocol: { min: 2, max: 9 }, version: null, githubTools: true }),
				"application/json",
			],
			[
				JSON.stringify({ protocol: { min: 2, max: 9 }, version: null, gitPush: true }),
				"application/json",
			],
		] as const
	) {
		let malformed = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				return new Response(badBody, {
					status: 200,
					headers: { "content-type": contentType },
				});
			},
		});
		stops.push(() => malformed.stop(true));
		await expect(
			serverGitRelay(`http://127.0.0.1:${malformed.port}`, AbortSignal.timeout(5_000), 5),
		).rejects.toThrow("Can't check hosted capabilities");
	}

	// 3b. Non-declaring runs and Planners ignore broken /api/connector/version and keep legacy behavior.
	let nonDeclGit = await scratch("chopin-p4-nd-broken-ver-git-");
	let { commit: ndCommit } = await seedBareRepo(nonDeclGit, "org/repo.git");
	let ndLocalRepo = await scratch("chopin-p4-nd-broken-ver-local-");
	runGit(ndLocalRepo, ["clone", "-q", join(nonDeclGit, "org/repo.git"), "."]);
	let versionHits = 0;
	let brokenVersionOkToken = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/version") {
				versionHits++;
				return Response.json({});
			}
			if (path === "/api/connector/github-token") {
				return Response.json({
					token: FULL_TOKEN,
					expiresAt: Date.now() + 3_600_000,
					kind: "installation",
					identity: BOT,
					starter: STARTER,
				});
			}
			if (path === "/api/connector/planner") {
				let body = await request.json() as { document: string };
				return Response.json({
					token: `chopin_p_${"P".repeat(36)}`,
					expiresAt: Date.now() + 900_000,
					document: { id: body.document, repository: "org/repo" },
					ai: "chopin",
					guest: true,
				});
			}
			if (path === "/api/connector/mcp-token") {
				return Response.json({
					token: `chopin_mcp_${"C".repeat(43)}`,
					expiresAt: Date.now() + 900_000,
				});
			}
			return new Response(null, { status: 404 });
		},
	});
	stops.push(() => brokenVersionOkToken.stop(true));
	let ndBrokenUrl = `http://127.0.0.1:${brokenVersionOkToken.port}`;
	let ndState = await scratch("chopin-p4-nd-broken-state-");
	let ndRan = join(ndState, "nd-ran.txt");
	let ndAgent = join(ndState, "nd-agent.ts");
	await writeFile(
		ndAgent,
		`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
new AgentApp()
	.onRequest("initialize", async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "Plain" } }))
	.onRequest("session/new", async () => ({ sessionId: "s1" }))
	.onRequest("session/prompt", async () => {
		writeFileSync(${JSON.stringify(ndRan)}, "ok");
		return { stopReason: "end_turn" as const };
	})
	.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
	);
	await runWork(
		{ call: async () => ({}) } as unknown as Parameters<typeof runWork>[0],
		"implementation",
		{
			documentId: "doc-nd-bv",
			build: {
				id: "build-nd-bv",
				repositoryId: "R_1",
				checkout: { repository: "org/repo", commit: ndCommit },
			},
			title: "Non-declaring broken version",
			runToken: "r-nd-bv",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: localCheckouts({ "org/repo": ndLocalRepo }),
			directory: ndState,
			command: [process.execPath, ndAgent],
			url: ndBrokenUrl,
			machine: MACHINE,
			uses: [],
			revokeGitHub: async () => {},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	expect(await readFile(ndRan, "utf8")).toBe("ok");
	let ndPlannerRan = join(ndState, "nd-planner-ran.txt");
	let ndStop = new AbortController();
	let ndPlanners = dispatchedPlanners({
		url: ndBrokenUrl,
		machine: MACHINE,
		command: [
			process.execPath,
			"-e",
			`require("node:fs").writeFileSync(${
				JSON.stringify(ndPlannerRan)
			}, process.env.CHOPIN_GITHUB_TOKEN ?? "")`,
		],
		checkouts: localCheckouts({ "org/repo": ndLocalRepo }),
		directory: ndState,
		output: createOutput({ write: () => {} }),
		signal: ndStop.signal,
		sandbox: HOST_SANDBOX,
	});
	ndPlanners.assign([{ id: "doc-nd-p", url: `${ndBrokenUrl}/documents/doc-nd-p` }]);
	let ndDeadline = Date.now() + 10_000;
	while (Date.now() < ndDeadline) {
		try {
			await readFile(ndPlannerRan, "utf8");
			break;
		} catch {
			await Bun.sleep(20);
		}
	}
	ndStop.abort();
	await ndPlanners.stop();
	expect(await readFile(ndPlannerRan, "utf8")).toBe(FULL_TOKEN);
	expect(versionHits).toBe(0);

	// 4. A failed run declaration probe fails closed without minting any GitHub token.
	let probeFailState = await scratch("chopin-p4-probe-fail-");
	let goodServer = fakeChopin({ gitRelay: true });
	let probeFailReported: Array<[string, Record<string, unknown>]> = [];
	await runWork(
		{
			call: async (name: string, args: Record<string, unknown> = {}) => {
				probeFailReported.push([name, args]);
				return {};
			},
		} as unknown as Parameters<typeof runWork>[0],
		"implementation",
		{
			documentId: "doc-probe-fail",
			build: {
				id: "build-probe-fail",
				repositoryId: "R_1",
				checkout: { repository: "org/repo", commit: "a".repeat(40) },
			},
			title: "Probe fail",
			runToken: "r-pf",
			modelChoice: {},
		},
		{
			sandbox: HOST_SANDBOX,
			checkouts: checkouts(),
			directory: probeFailState,
			command: [process.execPath, "-e", "process.exit(0)"],
			url: goodServer.url,
			machine: MACHINE,
			uses: async () => {
				throw new Error("Couldn't confirm which hosted services the agent declares (exit 1).");
			},
			revokeGitHub: async () => {},
			signal: new AbortController().signal,
			heartbeatMs: 60_000,
			ai: RUN_AI,
		},
	);
	expect(goodServer.tokenRequests).toEqual([]);
	expect(
		probeFailReported.some(([name, args]) =>
			name === "report_implementation_build" && args.state === "failed"
		),
	).toBe(true);
});

test("a declaring Planner revokes the full relay token on partial mint failure (server rollback 400)", async () => {
	let rolledBack = fakeChopin({ gitRelay: true, failNarrow: true });
	let state = await scratch("chopin-p4-planner-rollback-");
	let ranMarker = join(state, "should-not-run");
	let revoked: string[] = [];
	let errors: string[] = [];
	let fullRevoked = Promise.withResolvers<void>();
	let tokenErrorLogged = Promise.withResolvers<void>();
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: rolledBack.url,
		machine: MACHINE,
		command: [
			process.execPath,
			"-e",
			`require("node:fs").writeFileSync(${JSON.stringify(ranMarker)}, "ran")`,
		],
		plannerUses: [RELAY_GIT],
		revokeGitHub: async token => {
			revoked.push(token);
			if (token === FULL_TOKEN) fullRevoked.resolve();
		},
		checkouts: checkouts(),
		directory: state,
		output: createOutput(
			{ write: () => {} },
			{
				write: text => {
					errors.push(text);
					if (text.includes("Couldn't get a GitHub token")) tokenErrorLogged.resolve();
				},
			},
		),
		signal: stop.signal,
		sandbox: HOST_SANDBOX,
	});
	planners.assign([{ id: "doc-p-rb", url: `${rolledBack.url}/documents/doc-p-rb` }]);
	// Wait for both observables before aborting: `endGitRelay()` revokes FULL_TOKEN at the start of
	// `abandon()`, while the error line is logged only after `abandon()` finishes and `signal.aborted`
	// is still false.
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.all([fullRevoked.promise, tokenErrorLogged.promise]),
			new Promise<void>(resolve => {
				timer = setTimeout(resolve, 10_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	stop.abort();
	await planners.stop();
	expect(revoked).toContain(FULL_TOKEN);
	await expect(readFile(ranMarker, "utf8")).rejects.toThrow();
	expect(errors.some(line => line.includes("Couldn't get a GitHub token"))).toBe(true);
});

test.skipIf(process.platform !== "linux")(
	"a declaring Planner snapshot save scans sandbox credentials and excludes the full relay token from scan.json",
	async () => {
		let docId = "doc-p-snap";
		let snapRoot = await realpath(await scratch("chopin-p4-snap-"));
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

		let gitRoot = await scratch("chopin-p4-snap-git-");
		await seedBareRepo(gitRoot, "org/repo.git");
		let upstream = await startGitHttpServer(gitRoot, FULL_TOKEN);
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
		let chopin = fakeChopin({
			gitRelay: true,
			onRoute(path) {
				if (path === "/api/connector/snapshot-store") {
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

		let state = await scratch("chopin-p4-snap-state-");
		let saveReport = join(state, "save-report.json");
		let plannerScript = join(state, "snap-planner.ts");
		await writeFile(
			plannerScript,
			`import { writeFileSync } from "node:fs";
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
		let sandbox = hostSandbox({ aiRelay });
		let revoked: string[] = [];
		let stop = new AbortController();
		let planners = dispatchedPlanners({
			url: chopin.url,
			machine: MACHINE,
			command: [process.execPath, plannerScript],
			plannerUses: [RELAY_GIT],
			gitUpstreamBase: upstream.origin,
			gitRedirectBase: upstream.origin,
			revokeGitHub: async token => {
				revoked.push(token);
			},
			snapshot: paths,
			checkouts: checkouts(),
			directory: state,
			output: createOutput({ write: () => {} }),
			signal: stop.signal,
			sandbox,
		});
		planners.assign([{ id: docId, url: `${chopin.url}/documents/${docId}` }]);
		let deadline = Date.now() + 25_000;
		while (Date.now() < deadline) {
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
		let scanned = JSON.parse(
			await readFile(join(paths.staging, slot, "scanned.json"), "utf8"),
		) as { values: string[] };
		expect(scanned.values).toContain(NARROW_TOKEN);
		expect(scanned.values).not.toContain(FULL_TOKEN);
		expect(JSON.stringify(scanned)).not.toContain(FULL_TOKEN);
	},
);

test("createAgentUsesTracker discards an in-flight probe when the binary changes mid-initialization and re-probes", async () => {
	let dir = await scratch("chopin-p4-midprobe-");
	let currentFp = "bin:/agent:100:1";
	let probe1Started = Promise.withResolvers<void>();
	let probe1Release = Promise.withResolvers<void>();
	let probesRun = 0;

	let tracker = createAgentUsesTracker({
		command: ["/agent"],
		env: {},
		directory: dir,
		program: "/agent",
		sandbox: HOST_SANDBOX,
		url: "http://127.0.0.1:1",
		getToken: () => undefined,
		fingerprint: () => currentFp,
		report: async () => {},
		probe: async (_cmd, opts) => {
			let which = ++probesRun;
			if (which === 1) {
				probe1Started.resolve();
				await probe1Release.promise;
				// Old non-declaring binary finishes AFTER binary on disk was upgraded to fp2.
				opts.onInfo?.({ name: "OldAgent", version: "1.0.0" });
				opts.onUses?.([]);
				return undefined;
			}
			// Second probe sees the new declaring binary.
			opts.onInfo?.({ name: "NewAgent", version: "2.0.0", uses: [RELAY_GIT] });
			opts.onUses?.([RELAY_GIT]);
			return undefined;
		},
	});

	let resolvePromise = tracker.resolveUses(new AbortController().signal);
	await probe1Started.promise;
	// Swap binary while probe 1 is still inside ACP initialize.
	currentFp = "bin:/agent:200:2";
	probe1Release.resolve();

	let resolved = await resolvePromise;
	expect(resolved).toEqual([RELAY_GIT]);
	expect(probesRun).toBe(2);
	// Wait briefly for background rememberAgent config write to flush, then verify config.json
	// cached the new binary's declaration, never the stale probe's empty list under fp2.
	let deadline = Date.now() + 2_000;
	let cached = (await readConfig(dir)).agents?.["/agent"];
	while (cached?.binary !== "bin:/agent:200:2" && Date.now() < deadline) {
		await Bun.sleep(20);
		cached = (await readConfig(dir)).agents?.["/agent"];
	}
	expect(cached).toEqual({
		name: "NewAgent",
		version: "2.0.0",
		uses: [RELAY_GIT],
		binary: "bin:/agent:200:2",
	});

	// Binary changes while awaiting readConfig(): re-check after config read discards the stale
	// cached entry and probes the new binary instead of returning old empty uses.
	let configRaceDir = await scratch("chopin-p4-configrace-");
	await updateConfig(configRaceDir, value => {
		value.agents = {
			"/agent": { name: "OldAgent", version: "1.0.0", binary: "bin:/agent:100:1" },
		};
	});
	let fpReads = 0;
	let raceProbes = 0;
	let raceTracker = createAgentUsesTracker({
		command: ["/agent"],
		env: {},
		directory: configRaceDir,
		program: "/agent",
		sandbox: HOST_SANDBOX,
		url: "http://127.0.0.1:1",
		getToken: () => undefined,
		fingerprint: () => (++fpReads === 1 ? "bin:/agent:100:1" : "bin:/agent:200:2"),
		report: async () => {},
		probe: async (_cmd, opts) => {
			raceProbes++;
			opts.onInfo?.({ name: "NewAgent", version: "2.0.0", uses: [RELAY_GIT] });
			opts.onUses?.([RELAY_GIT]);
			return undefined;
		},
	});
	expect(await raceTracker.resolveUses(new AbortController().signal)).toEqual([RELAY_GIT]);
	expect(raceProbes).toBe(1);

	// Unknown fingerprint (`undefined`) never reuses confirmedProbe across launches: each launch
	// probes fresh so a non-declaring reply cannot hide a later declaring binary.
	let unknownDir = await scratch("chopin-p4-unknownfp-");
	let unknownProbes = 0;
	let unknownTracker = createAgentUsesTracker({
		command: ["agent-on-path"],
		env: {},
		directory: unknownDir,
		program: "agent-on-path",
		sandbox: HOST_SANDBOX,
		url: "http://127.0.0.1:1",
		getToken: () => undefined,
		fingerprint: () => undefined,
		report: async () => {},
		probe: async (_cmd, opts) => {
			let which = ++unknownProbes;
			let uses = which === 1 ? [] : [RELAY_GIT];
			opts.onInfo?.({ name: "Agent", version: String(which), ...(uses.length ? { uses } : {}) });
			opts.onUses?.(uses);
			return undefined;
		},
	});
	expect(await unknownTracker.resolveUses(new AbortController().signal)).toEqual([]);
	expect(await unknownTracker.resolveUses(new AbortController().signal)).toEqual([RELAY_GIT]);
	expect(unknownProbes).toBe(2);
});

test("phase 5: github-tools declarations require relay-git, serverHostedCapabilities reads all three flags, and protocol-8 agent caches re-probe", async () => {
	expect(parseHostedUses(["relay-git", "github-tools", "unknown-future"], "Atomic")).toEqual([
		GITHUB_TOOLS,
		RELAY_GIT,
	]);
	expect(() => parseHostedUses(["github-tools"], "Atomic")).toThrow(
		'Atomic declared "github-tools" in _meta["chopin/uses"] without "relay-git"',
	);
	expect(parsePlannerUses(["relay-git", "github-tools"], "init")).toEqual([
		GITHUB_TOOLS,
		RELAY_GIT,
	]);
	expect(() => parsePlannerUses(["github-tools"], "init")).toThrow(UsageError);
	expect(parsePlannerUses(["relay-git", "relay-git-header"], "init")).toEqual([
		"relay-git",
		"relay-git-header",
	]);
	expect(() => parsePlannerUses(["relay-git-header"], "init")).toThrow(
		"--planner-uses relay-git-header requires --planner-uses relay-git",
	);
	expect(() => parseHostedUses(["relay-git-header"], "Atomic")).toThrow(
		'Atomic declared "relay-git-header" in _meta["chopin/uses"] without "relay-git"',
	);
	expect(() =>
		COMMANDS.init.check!([
			"--agent",
			"atomic",
			"--planner-command",
			"my-planner",
			"--planner-uses",
			"github-tools",
		])
	).toThrow(UsageError);
	expect(() =>
		COMMANDS.init.check!([
			"--agent",
			"atomic",
			"--planner-command",
			"my-planner",
			"--planner-uses",
			"relay-git",
			"--planner-uses",
			"github-tools",
		])
	).not.toThrow();

	let allOn = fakeChopin({ gitRelay: true, githubTools: true, gitPush: true });
	expect(await serverHostedCapabilities(allOn.url, AbortSignal.timeout(5_000))).toEqual({
		gitRelay: true,
		githubTools: true,
		gitPush: true,
	});
	let onlyRelay = fakeChopin({ gitRelay: true });
	expect(await serverHostedCapabilities(onlyRelay.url, AbortSignal.timeout(5_000))).toEqual({
		gitRelay: true,
		githubTools: false,
		gitPush: false,
	});

	// Earlier cache entry (without services suffix in fingerprint) misses when HOSTED_SERVICES changes and re-probes.
	let dir = await scratch("chopin-p5-cache-");
	let bin = join(dir, "agent.sh");
	await writeFile(bin, "#!/bin/sh\necho v1\n");
	let fp = agentBinaryFingerprint([bin], HOST_SANDBOX)!;
	expect(fp).toContain("services:github-tools,relay-credentials,relay-git");
	let oldFp = fp.replace(/\|services:[^|]+$/, "");
	await updateConfig(dir, value => {
		value.agents = {
			[bin]: { name: "Atomic", version: "0.12.10", uses: [RELAY_GIT], binary: oldFp },
		};
	});
	let probes = 0;
	let tracker = createAgentUsesTracker({
		command: [bin],
		env: {},
		directory: dir,
		program: bin,
		sandbox: HOST_SANDBOX,
		url: "http://127.0.0.1:1",
		getToken: () => undefined,
		report: async () => {},
		probe: async (_cmd, opts) => {
			probes++;
			opts.onInfo?.({ name: "Atomic", version: "0.12.10", uses: [GITHUB_TOOLS, RELAY_GIT] });
			opts.onUses?.([GITHUB_TOOLS, RELAY_GIT]);
			return undefined;
		},
	});
	expect(await tracker.resolveUses(new AbortController().signal)).toEqual([
		GITHUB_TOOLS,
		RELAY_GIT,
	]);
	expect(probes).toBe(1);
});

test(
	"phase 5 activation: proxy-backed push records branch ownership and opens/reads/updates a draft PR via /mcp with zero App tokens, while keeping compatibility and fail-closed guards",
	async () => {
		let gitRoot = await scratch("chopin-p5-e2e-git-");
		let { commit } = await seedBareRepo(gitRoot, "org/repo.git");
		let upstream = await startGitHttpServer(gitRoot, FULL_TOKEN);
		let gitTokenValue = `chopin_git_${"G".repeat(43)}`;
		let mcpTokenValue = `chopin_mcp_${"C".repeat(43)}`;

		// Real production git-proxy + receive-pack + internal git routes + MemoryStorage document_refs.
		let proxySecret = "p".repeat(48);
		let opKey = new Uint8Array(32).fill(9);
		let machineTokenHash = new Uint8Array(32).fill(4);
		let github = fakeGitHub();
		let prodRepo = "org/repo";
		github.repository(REPOSITORY.id, prodRepo, 2);
		let prodCommit = github.rev(prodRepo, "refs/heads/main")!;
		// External branch pushed directly to GitHub (bypassing Chopin's proxy) must never be owned.
		github.push(prodRepo, 1, { branch: "outside-branch" });
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "p5-e2e", 60_000))!;
		await storage.users.put({ id: MONA.id, login: MONA.login, avatarUrl: "", now: new Date() });
		for (let docId of [DOCUMENT, "doc-p5-planner"]) {
			await storage.channels.create({
				id: docId,
				repositoryId: REPOSITORY.id,
				repositoryOwner: "org",
				repositoryName: "repo",
				title: `Plan ${docId}`,
				createdBy: MONA.id,
				now: new Date(),
			});
		}

		let gh = githubWorld();
		let forkPr = gh.outside.open("chopin/p5-e2e", FORK_ID, "forksha1");
		let prodRefs = storedPullRequestRefs(storage.documentRefs, () => lease, () => new Date());
		let prodActorRepo = { id: REPOSITORY.id, owner: "org", name: "repo" };
		let prodTools = gh.tools(
			{ repository: prodActorRepo },
			{
				refs: prodRefs,
				clock: () => Date.now(),
				api: {
					...gh.api,
					branchTip: async (_token, _repo, branch) => github.rev(prodRepo, `refs/heads/${branch}`),
					descends: async (_token, _repo, ancestor, sha) =>
						ancestor === sha || await gh.api.descends(_token, _repo, ancestor, sha),
					open: async (token, repo, input) => {
						let sha = github.rev(prodRepo, `refs/heads/${input.head}`);
						if (sha) gh.branches.set(input.head, sha);
						return gh.api.open(token, repo, input);
					},
				},
			},
		);
		let mcpEndpoint = mcpHandler({
			documents: { list: async () => [], read: async () => undefined },
			pullRequests: launchPullRequests(),
			caller: async request => {
				if (request.headers.get("authorization") !== `Bearer ${mcpTokenValue}`) return undefined;
				return {
					oauthToken: "",
					user: { id: MONA.id, login: MONA.login, avatarUrl: "" },
					launch: {
						repository: async () => ({
							id: REPOSITORY.id,
							owner: "org",
							name: "repo",
							fullName: prodRepo,
							private: true,
							url: `https://github.com/${prodRepo}`,
							defaultBranch: "main",
							permissions: { pull: true, push: true, admin: false },
						}),
						hasCommit: async () => false,
						allows: () => true,
						github: prodTools,
					},
				};
			},
		});

		let seenProxyAuth: string[] = [];
		let issuedGitTokens = new Set<string>();
		let proxyPort = 0;
		let mintGitToken: (kind: "run" | "planner") => string = () => {
			throw new Error("git proxy not initialized");
		};
		let chopinOn = fakeChopin({
			gitRelay: true,
			gitPush: true,
			githubTools: true,
			onRoute: (path, request) => {
				if (path === "/oauth/token" && request.method === "POST") {
					return (async () => {
						let params = Object.fromEntries(new URLSearchParams(await request.text()).entries());
						if (params.resource?.endsWith("/git")) {
							let kind: "run" | "planner" = params.subject_token_type?.includes("planner")
								? "planner"
								: "run";
							let issued = mintGitToken(kind);
							issuedGitTokens.add(issued);
							return Response.json({
								access_token: issued,
								token_type: "Bearer",
								expires_in: 3600,
								identity: BOT,
								starter: STARTER,
							});
						}
						return Response.json({
							access_token: mcpTokenValue,
							token_type: "Bearer",
							expires_in: 3600,
						});
					})();
				}
				if (path === "/mcp") return mcpEndpoint(request);
				if (path.startsWith("/git/org/repo/")) {
					return (async () => {
						let url = new URL(request.url);
						seenProxyAuth.push(request.headers.get("authorization") ?? "");
						let forwardedHeaders = new Headers(request.headers);
						forwardedHeaders.delete("host");
						return await fetch(
							`http://127.0.0.1:${proxyPort}${url.pathname}${url.search}`,
							{
								method: request.method,
								headers: forwardedHeaders,
								...(request.method === "POST" ? { body: await request.arrayBuffer() } : {}),
							},
						);
					})();
				}
				return undefined;
			},
		});

		let gitTokens = new McpTokens(new Uint8Array(32).fill(5), chopinOn.url);
		mintGitToken = kind =>
			kind === "planner"
				? gitTokens.mint(
					{
						kind: "planner",
						machineId: "M_1",
						documentId: "doc-p5-planner",
						credential: Buffer.from(credentialDigest("chopin_p_live")).toString("base64url"),
						userId: MONA.id,
						expiresAt: Date.now() + 900_000,
						machineToken: Buffer.from(machineTokenHash).toString("base64url"),
					},
					"git",
				)
				: gitTokens.mint(
					{
						kind: "run",
						runId: "build-p5-e2e-123",
						machineId: "M_1",
						documentId: DOCUMENT,
						userId: MONA.id,
						expiresAt: Date.now() + 900_000,
						machineToken: Buffer.from(machineTokenHash).toString("base64url"),
					},
					"git",
				);

		let sources: GitAccessSources = {
			tokens: gitTokens,
			now: () => Date.now(),
			machines: {
				async current(id) {
					if (id !== "M_1") throw new MachineError("machine-revoked");
					return {
						id,
						tokenHash: machineTokenHash,
						tokenIssuedAt: new Date(),
					} as StoredMachine;
				},
			},
			machineMay: async () => true,
			plannerCredential: async () => ({
				machineId: "M_1",
				channelId: "doc-p5-planner",
				expiresAt: new Date(Date.now() + 900_000),
				requester: MONA.id,
			}),
			run: async (_runId, documentId) => ({
				kind: "build",
				starter: MONA.id,
				documentId,
				machineId: "M_1",
			}),
			workflowEdits: () => false,
			channel: id => storage.channels.get(id),
			user: async id => ({ id, login: MONA.login }),
			admitted: async () => "admitted",
			role: async () => "push",
		};
		let internalRouter = new Router();
		registerGitProxyRoutes(internalRouter, {
			secret: proxySecret,
			keys: () => gitTokens.publicKeys("git"),
			access: tok => gitAccess(sources, tok),
			installations: {
				async mint() {
					return { token: github.token, expiresAt: Date.now() + 3_600_000 };
				},
			},
			refs: {
				store: storage.documentRefs,
				lease: () => lease,
				now: async () => new Date(),
				operationKey: opKey,
				sweep: opts =>
					sweepStaleStagingRefs(
						{
							refs: storage.documentRefs,
							lease: () => lease,
							now: async () => new Date(),
							deleteRemote: async staged => {
								let api = new RestGitHubPushApi({ apiBase: github.origin });
								await api.deleteStagingRef(prodRepo, staged.ref, github.token);
								return "deleted";
							},
						},
						opts,
					),
			},
		});
		let mainServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request =>
				(await internalRouter.handle(request)) ?? new Response("not found", { status: 404 }),
		});
		let internalClient = new InternalClient({
			base: `http://127.0.0.1:${mainServer.port}`,
			secret: proxySecret,
		});
		let proxyKeys = publicKeysOf((await internalClient.get("/api/internal/git/keys")).body);
		let proxyAccess = new RemoteGitAccess(internalClient);
		let proxyTokens = new ProxyInstallationTokens(internalClient);
		let proxyUpstream = new GitHubUpstream({ gitBase: github.origin, apiBase: github.origin });
		let proxyRefs = new RemoteDocumentRefs(internalClient);
		let pushApi = new RestGitHubPushApi({ apiBase: github.origin });
		let receivePack = createReceivePackHandlers({
			access: proxyAccess,
			tokens: proxyTokens,
			upstream: proxyUpstream,
			refs: proxyRefs,
			api: pushApi,
			pushLimits: new PushLimits(),
			log: () => {},
		});
		let prodProxy = createGitProxy({
			origin: chopinOn.url,
			keys: () => proxyKeys,
			access: proxyAccess,
			tokens: proxyTokens,
			upstream: proxyUpstream,
			write: receivePack,
			log: () => {},
		});
		let proxyServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: req => prodProxy.fetch(req),
		});
		proxyPort = proxyServer.port!;
		stops.push(async () => {
			void proxyServer.stop(true);
			void mainServer.stop(true);
			github.stop();
			await storage.close();
		});

		// Confirm ownership is absent before the agent pushes through the real git-proxy receive-pack.
		expect(
			await storage.documentRefs.owner({
				repositoryId: REPOSITORY.id,
				ref: "refs/heads/chopin/p5-e2e",
			}),
		).toBeUndefined();

		let stateOn = await scratch("chopin-p5-e2e-run-");
		let captureOn = join(stateOn, "captured.json");
		let agentScript = join(stateOn, "p5-e2e-agent.ts");
		await writeFile(
			agentScript,
			`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

function readTree(dir: string): Record<string, string> {
	let out: Record<string, string> = {};
	for (let entry of readdirSync(dir)) {
		let full = join(dir, entry);
		let st = statSync(full);
		if (st.isDirectory()) Object.assign(out, readTree(full));
		else if (st.isFile()) out[full] = readFileSync(full, "utf8");
	}
	return out;
}

let cwd = "";
let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "Phase5Agent", version: "1.0.0" },
		_meta: { "chopin/uses": ["relay-git", "github-tools"] },
	}))
	.onRequest("session/new", async ({ params }) => {
		cwd = params.cwd;
		return { sessionId: "s1" };
	})
	.onRequest("session/prompt", async ({ params }) => {
		let promptText = params.prompt.map(part => part.type === "text" ? part.text : "").join("\\n");
		let mcpToken = readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8").trim();
		let tokenDir = join(process.env.CHOPIN_MCP_TOKEN_FILE!, "..");
		let files = readTree(tokenDir);
		let outFile = process.env.P5_CAPTURE!;
		let mcpResults: Record<string, unknown> = {};
		if (process.env.P5_E2E_URL) {
			writeFileSync(join(cwd, "p5-e2e.txt"), "pushed via proxy for /mcp PR tool\\n");
			for (let args of [
				["add", "p5-e2e.txt"],
				["commit", "-m", "commit for phase 5 e2e"],
				["push", "-q", "origin", "HEAD:refs/heads/chopin/p5-e2e"],
			]) {
				let res = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
				if (res.status !== 0) throw new Error(\`git \${args.join(" ")} failed: \${res.stderr}\`);
			}
			let callMcp = async (name: string, args: Record<string, unknown>) => {
				let res = await fetch(\`\${process.env.P5_E2E_URL}/mcp\`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
						authorization: \`Bearer \${mcpToken}\`,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
				});
				return ((await res.json()) as { result: { isError?: boolean; structuredContent: unknown } }).result;
			};
			let opened = await callMcp("open_pull_request", {
				head: "chopin/p5-e2e",
				base: "main",
				title: "Phase 5 E2E",
				body: "<!-- task:t1 -->\\nv1\\n<!-- /task:t1 -->",
			});
			let outsideRefused = await callMcp("open_pull_request", {
				head: "outside-branch",
				base: "main",
				title: "Should fail",
				body: "pushed outside proxy",
			});
			let readOwn = await callMcp("read_pull_request", { pullNumber: (opened.structuredContent as { number: number }).number });
			let updatedBody = (readOwn.structuredContent as { body: string }).body.replace("v1", "v2");
			let updated = await callMcp("update_pull_request", {
				pullNumber: (opened.structuredContent as { number: number }).number,
				body: updatedBody,
			});
			let readAfter = await callMcp("read_pull_request", { pullNumber: (opened.structuredContent as { number: number }).number });
			let readFork = await callMcp("read_pull_request", { pullNumber: Number(process.env.P5_FORK_PR!) });
			mcpResults = { opened, outsideRefused, readOwn, updated, readAfter, readFork };
		}
		writeFileSync(outFile, JSON.stringify({ env: process.env, files, prompt: promptText, mcpResults }));
		return { stopReason: "end_turn" as const };
	});
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
`,
		);

		let aiRelay = startAiRelay();
		stops.push(() => aiRelay.close());
		let api = { call: async () => ({}) };
		await runWork(
			api as never,
			"implementation",
			{
				documentId: DOCUMENT,
				build: {
					id: "build-p5-e2e-123",
					repositoryId: REPOSITORY.id,
					checkout: { repository: prodRepo, commit: prodCommit },
				},
				title: "Phase 5 E2E run",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopinOn.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT, GITHUB_TOOLS],
				env: { P5_CAPTURE: captureOn, P5_E2E_URL: chopinOn.url, P5_FORK_PR: String(forkPr) },
				gitRedirectBase: github.origin,
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: stateOn,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay }),
				ai: RUN_AI,
			},
		);
		let runOn = JSON.parse(await readFile(captureOn, "utf8")) as {
			env: Record<string, string>;
			files: Record<string, string>;
			prompt: string;
			mcpResults: {
				opened: {
					isError?: boolean;
					structuredContent: { number: number; draft: boolean; recorded: boolean };
				};
				outsideRefused: {
					isError?: boolean;
					structuredContent: { code: string };
				};
				readOwn: { structuredContent: { headInRepository: boolean; body: string } };
				updated: { isError?: boolean };
				readAfter: { structuredContent: { body: string } };
				readFork: { structuredContent: { head: string; headInRepository: boolean } };
			};
		};
		// Zero /api/connector/github-token calls — neither sandbox nor relay minted a GitHub App token!
		expect(chopinOn.tokenRequests).toEqual([]);
		expect(seenProxyAuth.length).toBeGreaterThan(0);
		expect(
			seenProxyAuth.every(auth =>
				auth.startsWith("Bearer ") && issuedGitTokens.has(auth.slice("Bearer ".length))
			),
		).toBe(true);
		expect(runOn.env.CHOPIN_GITHUB_TOOLS).toBe("1");
		expect(runOn.env.CHOPIN_GITHUB_TOKEN_FILE).toBeUndefined();
		expect(runOn.env.CHOPIN_GITHUB_TOKEN).toBeUndefined();
		expect(runOn.env.GH_CONFIG_DIR).toBeUndefined();
		expect(runOn.env.GH_TOKEN).toBeUndefined();
		expect(runOn.env.GITHUB_TOKEN).toBeUndefined();
		expect(runOn.env.GIT_AUTHOR_NAME).toBe(BOT.name);
		expect(runOn.env.GIT_AUTHOR_EMAIL).toBe(BOT.email);
		expect(runOn.env.CHOPIN_STARTER_LOGIN).toBe(STARTER.login);
		expect(JSON.stringify(runOn.env)).not.toContain(FULL_TOKEN);
		expect(JSON.stringify(runOn.env)).not.toContain(NARROW_TOKEN);
		for (let issued of issuedGitTokens) expect(JSON.stringify(runOn.env)).not.toContain(issued);
		expect(Object.keys(runOn.files).some(p => p.endsWith("/github") || p.includes("/gh/"))).toBe(
			false,
		);
		expect(runOn.prompt).toContain("open_pull_request");
		expect(runOn.prompt).toContain("Do not run gh");
		expect(runOn.prompt).not.toContain("gh pr");
		// Production receive-pack recorded branch ownership in MemoryStorage.documentRefs, and /mcp read it!
		let pushedSha = github.rev(prodRepo, "refs/heads/chopin/p5-e2e");
		expect(pushedSha).toBeDefined();
		expect(
			await storage.documentRefs.owner({
				repositoryId: REPOSITORY.id,
				ref: "refs/heads/chopin/p5-e2e",
			}),
		).toMatchObject({ documentId: DOCUMENT, sha: pushedSha, epoch: 1 });
		expect(runOn.mcpResults.opened.isError).toBeUndefined();
		expect(runOn.mcpResults.opened.structuredContent).toMatchObject({
			draft: true,
			recorded: true,
		});
		expect(
			await storage.documentRefs.pullRequestBranch({
				documentId: DOCUMENT,
				repositoryId: REPOSITORY.id,
				pullRequest: runOn.mcpResults.opened.structuredContent.number,
			}),
		).toEqual({ ref: "refs/heads/chopin/p5-e2e" });
		// A branch pushed outside Chopin's git proxy has no document_refs owner and is refused.
		expect(runOn.mcpResults.outsideRefused.isError).toBe(true);
		expect(runOn.mcpResults.outsideRefused.structuredContent.code).toBe("branch-not-owned");
		expect(runOn.mcpResults.readOwn.structuredContent.headInRepository).toBe(true);
		expect(runOn.mcpResults.readOwn.structuredContent.body).toContain("<!-- task:t1 -->");
		expect(runOn.mcpResults.updated.isError).toBeUndefined();
		expect(runOn.mcpResults.readAfter.structuredContent.body).toContain("v2");
		expect(runOn.mcpResults.readAfter.structuredContent.body.match(/Requested by @mona/g))
			.toHaveLength(1);
		// Fork PR with the exact same branch name reports headInRepository: false.
		expect(runOn.mcpResults.readFork.structuredContent).toMatchObject({
			head: "chopin/p5-e2e",
			headInRepository: false,
		});

		// 2. Planner declaring [relay-git, github-tools] with gitPush + githubTools withholds App tokens and sets CHOPIN_GITHUB_TOOLS=1.
		let plannerState = await scratch("chopin-p5-planner-");
		let plannerCapture = join(plannerState, "planner-captured.json");
		let plannerScript = join(plannerState, "p5-planner.ts");
		await writeFile(
			plannerScript,
			`import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function readTree(dir: string): Record<string, string> {
	let out: Record<string, string> = {};
	for (let entry of readdirSync(dir)) {
		let full = join(dir, entry);
		let st = statSync(full);
		if (st.isDirectory()) Object.assign(out, readTree(full));
		else if (st.isFile()) out[full] = readFileSync(full, "utf8");
	}
	return out;
}

let cwd = process.cwd();
try {
	let tokenDir = join(process.env.CHOPIN_MCP_TOKEN_FILE!, "..");
	let files = readTree(tokenDir);
	writeFileSync(join(cwd, "p5-planner.txt"), "pushed from active p5 planner\\n");
	for (let args of [
		["checkout", "-q", "-B", "chopin/p5-planner"],
		["add", "p5-planner.txt"],
		["commit", "-m", "commit from active p5 planner"],
		["push", "-q", "origin", "HEAD:refs/heads/chopin/p5-planner"],
	]) {
		let res = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
		if (res.status !== 0) throw new Error(\`git \${args.join(" ")} failed: \${res.stderr}\`);
	}
	writeFileSync(${JSON.stringify(plannerCapture)}, JSON.stringify({ env: process.env, files }));
} catch (error) {
	writeFileSync(${
				JSON.stringify(plannerCapture)
			}, JSON.stringify({ error: String(error), env: process.env }));
}
process.exit(0);
`,
		);
		let stop = new AbortController();
		let plannerLogs: string[] = [];
		let planners = dispatchedPlanners({
			url: chopinOn.url,
			machine: MACHINE,
			command: [process.execPath, plannerScript],
			plannerUses: [RELAY_GIT, GITHUB_TOOLS],
			gitRedirectBase: github.origin,
			revokeGitHub: async () => {},
			checkouts: checkouts(),
			directory: plannerState,
			output: createOutput(
				{ write: text => plannerLogs.push(text) },
				{ write: text => plannerLogs.push(text) },
			),
			signal: stop.signal,
			sandbox: hostSandbox({ aiRelay }),
		});
		planners.assign([{ id: "doc-p5-planner", url: `${chopinOn.url}/documents/doc-p5-planner` }]);
		let deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			try {
				await readFile(plannerCapture, "utf8");
				break;
			} catch {
				await Bun.sleep(50);
			}
		}
		stop.abort();
		await planners.stop();
		let plannerOut = JSON.parse(await readFile(plannerCapture, "utf8")) as {
			error?: string;
			env: Record<string, string>;
			files: Record<string, string>;
		};
		expect(plannerOut.error).toBeUndefined();
		expect(chopinOn.tokenRequests).toEqual([]);
		expect(plannerOut.env.CHOPIN_GITHUB_TOOLS).toBe("1");
		expect(plannerOut.env.CHOPIN_GITHUB_TOKEN).toBeUndefined();
		expect(plannerOut.env.CHOPIN_GITHUB_TOKEN_FILE).toBeUndefined();
		expect(plannerOut.env.CHOPIN_GITHUB_TOKEN_EXPIRES_AT).toBeUndefined();
		expect(plannerOut.env.GH_CONFIG_DIR).toBeUndefined();
		expect(plannerOut.env.GIT_AUTHOR_NAME).toBe(BOT.name);
		expect(plannerOut.env.CHOPIN_STARTER_LOGIN).toBe(STARTER.login);
		expect(Object.keys(plannerOut.files).some(p => p.endsWith("/github") || p.includes("/gh/")))
			.toBe(false);
		let plannerSha = github.rev(prodRepo, "refs/heads/chopin/p5-planner");
		expect(plannerSha).toBeDefined();
		let plannerOwner = await storage.documentRefs.owner({
			repositoryId: REPOSITORY.id,
			ref: "refs/heads/chopin/p5-planner",
		});
		expect(plannerOwner).toMatchObject({ documentId: "doc-p5-planner", sha: plannerSha });
		expect(plannerOwner?.epoch).toBeGreaterThan(0);

		// 3. Compatibility: githubTools=false (flag off) keeps narrowed App token + gh prompt.
		let chopinOff = fakeChopin({
			gitRelay: true,
			gitPush: true,
			githubTools: false,
			onRoute: (path, request) => {
				if (path === "/oauth/token" && request.method === "POST") {
					return Response.json({
						access_token: gitTokenValue,
						token_type: "Bearer",
						expires_in: 3600,
						identity: BOT,
						starter: STARTER,
					});
				}
				if (path.startsWith("/git/org/repo/")) {
					return (async () => {
						let url = new URL(request.url);
						let suffix = url.pathname.slice("/git/org/repo/".length) + url.search;
						let forwardedHeaders = new Headers();
						for (let name of ["content-type", "content-encoding", "accept", "git-protocol"]) {
							let v = request.headers.get(name);
							if (v) forwardedHeaders.set(name, v);
						}
						forwardedHeaders.set(
							"authorization",
							`Basic ${Buffer.from(`x-access-token:${FULL_TOKEN}`).toString("base64")}`,
						);
						return await fetch(`${upstream.origin}/org/repo.git/${suffix}`, {
							method: request.method,
							headers: forwardedHeaders,
							...(request.method === "POST" ? { body: await request.arrayBuffer() } : {}),
						});
					})();
				}
				return undefined;
			},
		});
		let stateOff = await scratch("chopin-p5-off-");
		let captureOff = join(stateOff, "captured.json");
		await runWork(
			api as never,
			"implementation",
			{
				documentId: "doc-p5-off",
				build: {
					id: "build-p5-off-1",
					repositoryId: REPOSITORY.id,
					checkout: { repository: "org/repo", commit },
				},
				title: "Phase 5 off",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopinOff.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT, GITHUB_TOOLS],
				env: { P5_CAPTURE: captureOff },
				gitRedirectBase: upstream.origin,
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: stateOff,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay }),
				ai: RUN_AI,
			},
		);
		let runOff = JSON.parse(await readFile(captureOff, "utf8")) as {
			env: Record<string, string>;
			files: Record<string, string>;
			prompt: string;
		};
		expect(runOff.env.CHOPIN_GITHUB_TOOLS).toBeUndefined();
		expect(runOff.env.CHOPIN_GITHUB_TOKEN_FILE).toBeDefined();
		expect(JSON.stringify(runOff.files)).toContain(NARROW_TOKEN);
		expect(runOff.prompt).toContain("gh pr create --draft");

		// 4. Older client declaring only [relay-git] against githubTools=true server keeps narrowed App token.
		let stateOld = await scratch("chopin-p5-old-");
		let captureOld = join(stateOld, "captured.json");
		let chopinOld = fakeChopin({
			gitRelay: true,
			gitPush: true,
			githubTools: true,
			onRoute: (path, request) => {
				if (path === "/oauth/token" && request.method === "POST") {
					return Response.json({
						access_token: gitTokenValue,
						token_type: "Bearer",
						expires_in: 3600,
						identity: BOT,
						starter: STARTER,
					});
				}
				if (path.startsWith("/git/org/repo/")) {
					return (async () => {
						let url = new URL(request.url);
						let suffix = url.pathname.slice("/git/org/repo/".length) + url.search;
						let forwardedHeaders = new Headers();
						for (let name of ["content-type", "content-encoding", "accept", "git-protocol"]) {
							let v = request.headers.get(name);
							if (v) forwardedHeaders.set(name, v);
						}
						forwardedHeaders.set(
							"authorization",
							`Basic ${Buffer.from(`x-access-token:${FULL_TOKEN}`).toString("base64")}`,
						);
						return await fetch(`${upstream.origin}/org/repo.git/${suffix}`, {
							method: request.method,
							headers: forwardedHeaders,
							...(request.method === "POST" ? { body: await request.arrayBuffer() } : {}),
						});
					})();
				}
				return undefined;
			},
		});
		await runWork(
			api as never,
			"implementation",
			{
				documentId: "doc-p5-old",
				build: {
					id: "build-p5-old-1",
					repositoryId: REPOSITORY.id,
					checkout: { repository: "org/repo", commit },
				},
				title: "Phase 5 old client",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopinOld.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT],
				env: { P5_CAPTURE: captureOld },
				gitRedirectBase: upstream.origin,
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: stateOld,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay }),
				ai: RUN_AI,
			},
		);
		let runOld = JSON.parse(await readFile(captureOld, "utf8")) as {
			env: Record<string, string>;
			files: Record<string, string>;
			prompt: string;
		};
		expect(runOld.env.CHOPIN_GITHUB_TOOLS).toBeUndefined();
		expect(JSON.stringify(runOld.files)).toContain(NARROW_TOKEN);
		expect(runOld.prompt).toContain("gh pr create --draft");

		// 4b. Mixed-version compatibility: a pre-activation server advertising { gitRelay: true, githubTools: true }
		// without gitPush keeps ordinary relay-git working for both [relay-git] and [relay-git, github-tools] launches
		// without activating github-tools or withholding the narrowed App token.
		let chopinLegacyTools = fakeChopin({ gitRelay: true, gitPush: false, githubTools: true });
		expect(
			await serverHostedCapabilities(chopinLegacyTools.url, AbortSignal.timeout(5_000)),
		).toEqual({ gitRelay: true, githubTools: false, gitPush: false });
		for (
			let [tag, launchUses] of [
				["relay-only", [RELAY_GIT]],
				["both-uses", [RELAY_GIT, GITHUB_TOOLS]],
			] as const
		) {
			let stateMixed = await scratch(`chopin-p5-mixed-${tag}-`);
			let captureMixed = join(stateMixed, "captured.json");
			await runWork(
				api as never,
				"implementation",
				{
					documentId: `doc-p5-mixed-${tag}`,
					build: {
						id: `build-p5-mixed-${tag}`,
						repositoryId: REPOSITORY.id,
						checkout: { repository: "org/repo", commit },
					},
					title: `Phase 5 mixed ${tag}`,
					runToken: `chopin_r_${"R".repeat(36)}`,
					modelChoice: {},
				},
				{
					url: chopinLegacyTools.url,
					machine: MACHINE,
					command: [process.execPath, agentScript],
					uses: [...launchUses],
					env: { P5_CAPTURE: captureMixed },
					gitUpstreamBase: upstream.origin,
					gitRedirectBase: upstream.origin,
					revokeGitHub: async () => {},
					checkouts: checkouts(),
					directory: stateMixed,
					output: createOutput({ write: () => {} }),
					signal: new AbortController().signal,
					heartbeatMs: 60_000,
					sandbox: hostSandbox({ aiRelay }),
					ai: RUN_AI,
				},
			);
			let mixedOut = JSON.parse(await readFile(captureMixed, "utf8")) as {
				env: Record<string, string>;
				files: Record<string, string>;
				prompt: string;
			};
			expect(mixedOut.env.CHOPIN_GITHUB_TOOLS, tag).toBeUndefined();
			expect(JSON.stringify(mixedOut.files), tag).toContain(NARROW_TOKEN);
			expect(mixedOut.prompt, tag).toContain("gh pr create --draft");
		}
		expect(
			chopinLegacyTools.tokenRequests.some(req =>
				Array.isArray(req.uses) && req.uses.includes(GITHUB_TOOLS)
			),
		).toBe(false);
		let mixedPlannerState = await scratch("chopin-p5-mixed-planner-");
		let mixedPlannerCapture = join(mixedPlannerState, "planner-captured.json");
		let mixedPlannerScript = join(mixedPlannerState, "p5-mixed-planner.ts");
		await writeFile(
			mixedPlannerScript,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(mixedPlannerCapture)}, JSON.stringify({ env: process.env }));
process.exit(0);
`,
		);
		let mixedPlannerStop = new AbortController();
		let mixedPlanners = dispatchedPlanners({
			url: chopinLegacyTools.url,
			machine: MACHINE,
			command: [process.execPath, mixedPlannerScript],
			plannerUses: [RELAY_GIT],
			gitUpstreamBase: upstream.origin,
			gitRedirectBase: upstream.origin,
			revokeGitHub: async () => {},
			checkouts: checkouts(),
			directory: mixedPlannerState,
			output: createOutput({ write: () => {} }),
			signal: mixedPlannerStop.signal,
			sandbox: hostSandbox({ aiRelay }),
		});
		mixedPlanners.assign([
			{
				id: "doc-p5-mixed-planner",
				url: `${chopinLegacyTools.url}/documents/doc-p5-mixed-planner`,
			},
		]);
		let mixedDeadline = Date.now() + 10_000;
		while (Date.now() < mixedDeadline) {
			try {
				await readFile(mixedPlannerCapture, "utf8");
				break;
			} catch {
				await Bun.sleep(50);
			}
		}
		mixedPlannerStop.abort();
		await mixedPlanners.stop();
		let mixedPlannerOut = JSON.parse(await readFile(mixedPlannerCapture, "utf8")) as {
			env: Record<string, string>;
		};
		expect(mixedPlannerOut.env.CHOPIN_GITHUB_TOOLS).toBeUndefined();
		expect(mixedPlannerOut.env.CHOPIN_GITHUB_TOKEN_FILE).toBeDefined();

		// 5. Fail closed on missing commit identity or immediate /oauth/token git refusal on negotiated github-tools launches.
		for (
			let [label, server] of [
				[
					"githubTools without commit identity on /oauth/token",
					fakeChopin({
						gitRelay: true,
						gitPush: true,
						githubTools: true,
						onRoute: (path, request) =>
							path === "/oauth/token" && request.method === "POST"
								? Response.json({
									access_token: gitTokenValue,
									token_type: "Bearer",
									expires_in: 3600,
								})
								: undefined,
					}),
				],
				[
					"immediate /oauth/token git refusal on negotiated github-tools launch",
					fakeChopin({
						gitRelay: true,
						gitPush: true,
						githubTools: true,
						onRoute: (path, request) =>
							path === "/oauth/token" && request.method === "POST"
								? Response.json(
									{ error: "invalid_grant", chopin_error: "launch-ended" },
									{ status: 403 },
								)
								: undefined,
					}),
				],
			] as const
		) {
			let stateFail = await scratch("chopin-p5-fail-");
			let failCalls: Array<[string, Record<string, unknown>]> = [];
			await runWork(
				{
					call: async (name: string, args: Record<string, unknown> = {}) => {
						failCalls.push([name, args]);
						return {};
					},
				} as never,
				"implementation",
				{
					documentId: "doc-p5-fail",
					build: {
						id: "build-p5-fail-1",
						repositoryId: REPOSITORY.id,
						checkout: { repository: "org/repo", commit },
					},
					title: label,
					runToken: `chopin_r_${"R".repeat(36)}`,
					modelChoice: {},
				},
				{
					url: server.url,
					machine: MACHINE,
					command: [process.execPath, agentScript],
					uses: [RELAY_GIT, GITHUB_TOOLS],
					gitRedirectBase: upstream.origin,
					revokeGitHub: async () => {},
					checkouts: checkouts(),
					directory: stateFail,
					output: createOutput({ write: () => {} }),
					signal: new AbortController().signal,
					heartbeatMs: 60_000,
					sandbox: hostSandbox({ aiRelay }),
					ai: RUN_AI,
				},
			);
			expect(server.tokenRequests, label).toEqual([]);
			expect(
				failCalls.some(([name, args]) =>
					name === "report_implementation_build" && args.state === "failed"
				),
				label,
			).toBe(true);
		}

		// 6. Negotiated github-tools launch whose relay fails to confirm proxyPush fails closed (never mints a narrowed App token).
		let stateNoProxyRelay = await scratch("chopin-p5-noproxyrelay-");
		let noProxyRelayCalls: Array<[string, Record<string, unknown>]> = [];
		let chopinNoProxyRelay = fakeChopin({
			gitRelay: true,
			gitPush: true,
			githubTools: true,
			onRoute: (path, request) =>
				path === "/oauth/token" && request.method === "POST"
					? Response.json({
						access_token: gitTokenValue,
						token_type: "Bearer",
						expires_in: 3600,
						identity: BOT,
						starter: STARTER,
					})
					: undefined,
		});
		let nonProxyRelay: ReturnType<typeof startAiRelay> = {
			...aiRelay,
			openGit: opts => ({ ...aiRelay.openGit!(opts), proxyPush: false }),
		};
		await runWork(
			{
				call: async (name: string, args: Record<string, unknown> = {}) => {
					noProxyRelayCalls.push([name, args]);
					return {};
				},
			} as never,
			"implementation",
			{
				documentId: "doc-p5-noproxyrelay",
				build: {
					id: "build-p5-noproxyrelay-1",
					repositoryId: REPOSITORY.id,
					checkout: { repository: "org/repo", commit },
				},
				title: "Negotiated github-tools without proxyPush handle",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopinNoProxyRelay.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT, GITHUB_TOOLS],
				gitRedirectBase: upstream.origin,
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: stateNoProxyRelay,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay: nonProxyRelay }),
				ai: RUN_AI,
			},
		);
		expect(chopinNoProxyRelay.tokenRequests).toEqual([]);
		expect(
			noProxyRelayCalls.some(([name, args]) =>
				name === "report_implementation_build" && args.state === "failed"
			),
		).toBe(true);
		expect(useGitProxyPush(undefined)).toBe(false);
	},
	30_000,
);

test(
	"phase 3b: gitPush=true switches the relay upstream to ORIGIN/git with an exchanged git token, never mints a full GitHub token, and fails closed when exchange fails",
	async () => {
		let gitRoot = await scratch("chopin-p3b-run-git-");
		let { commit } = await seedBareRepo(gitRoot, "org/repo.git");
		let gitTokenValue = `chopin_git_${"G".repeat(43)}`;
		let seenProxyAuth: string[] = [];
		let seenProxyPaths: string[] = [];
		let oauthExchanges: Array<Record<string, string>> = [];
		let failExchange = false;
		let upstream = await startGitHttpServer(gitRoot, FULL_TOKEN);

		// Serve `/oauth/token` and `/git/org/repo/...` (proxying to git-http-backend after verifying Bearer!).
		let chopin = fakeChopin({
			gitRelay: true,
			gitPush: true,
			onRoute: (path, request) => {
				if (path === "/oauth/token" && request.method === "POST") {
					return (async () => {
						let params = Object.fromEntries(new URLSearchParams(await request.text()).entries());
						oauthExchanges.push(params);
						if (failExchange) {
							return Response.json(
								{
									error: "invalid_grant",
									chopin_error: "launch-ended",
									error_description: "Git exchange refused.",
								},
								{ status: 403 },
							);
						}
						return Response.json({
							access_token: gitTokenValue,
							token_type: "Bearer",
							expires_in: 3600,
						});
					})();
				}
				if (path.startsWith("/git/org/repo/")) {
					return (async () => {
						let url = new URL(request.url);
						seenProxyAuth.push(request.headers.get("authorization") ?? "");
						seenProxyPaths.push(url.pathname + url.search);
						let suffix = url.pathname.slice("/git/org/repo/".length) + url.search;
						let forwardedHeaders = new Headers();
						for (let name of ["content-type", "content-encoding", "accept", "git-protocol"]) {
							let v = request.headers.get(name);
							if (v) forwardedHeaders.set(name, v);
						}
						forwardedHeaders.set(
							"authorization",
							`Basic ${Buffer.from(`x-access-token:${FULL_TOKEN}`).toString("base64")}`,
						);
						return await fetch(`${upstream.origin}/org/repo.git/${suffix}`, {
							method: request.method,
							headers: forwardedHeaders,
							...(request.method === "POST" ? { body: await request.arrayBuffer() } : {}),
						});
					})();
				}
				return undefined;
			},
		});

		let state = await scratch("chopin-p3b-run-state-");
		let capture = join(state, "captured.json");
		let agentScript = join(state, "p3b-agent.ts");
		await writeFile(
			agentScript,
			`import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

function readTree(dir: string): Record<string, string> {
	let out: Record<string, string> = {};
	for (let entry of readdirSync(dir)) {
		let full = join(dir, entry);
		let st = statSync(full);
		if (st.isDirectory()) Object.assign(out, readTree(full));
		else if (st.isFile()) out[full] = readFileSync(full, "utf8");
	}
	return out;
}

let cwd = "";
let app = new AgentApp()
	.onRequest("initialize", async () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "Phase3bAgent", version: "1.0.0" },
		_meta: { "chopin/uses": ["relay-git"] },
	}))
	.onRequest("session/new", async ({ params }) => {
		cwd = params.cwd;
		return { sessionId: "s-p3b" };
	})
	.onRequest("session/prompt", async () => {
		writeFileSync(join(cwd, "p3b.txt"), "pushed via git proxy\\n");
		spawnSync("git", ["add", "p3b.txt"], { cwd });
		spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-m", "p3b"], { cwd });
		let push = spawnSync("git", ["push", "origin", "HEAD:refs/heads/chopin/p3b-branch"], {
			cwd,
			encoding: "utf8",
			env: process.env,
		});
		let tokenDir = process.env.CHOPIN_MCP_TOKEN_FILE
			? join(process.env.CHOPIN_MCP_TOKEN_FILE, "..")
			: "";
		writeFileSync(
			${JSON.stringify(capture)},
			JSON.stringify({
				pushCode: push.status,
				pushErr: push.stderr,
				env: process.env,
				files: tokenDir ? readTree(tokenDir) : {},
			}),
		);
		return { stopReason: "end_turn" as const };
	});
app.connect(
	ndJsonStream(
		Writable.toWeb(process.stdout),
		Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
	),
);
`,
		);

		let aiRelay = startAiRelay();
		stops.push(() => void aiRelay.close());
		let calls: Array<[string, Record<string, unknown>]> = [];
		let api = {
			call: async (name: string, args: Record<string, unknown> = {}) => {
				calls.push([name, args]);
				return {};
			},
		};
		await runWork(
			api as never,
			"implementation",
			{
				documentId: "doc-p3b",
				build: {
					id: "build-p3b-1",
					repositoryId: "R_p3b",
					checkout: { repository: "org/repo", commit },
				},
				title: "Phase 3b run",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopin.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT],
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: state,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay }),
				ai: RUN_AI,
			},
		);

		expect(
			calls.find(([name]) => name === "report_implementation_build"),
			JSON.stringify(calls),
		).toBeDefined();
		let captured = JSON.parse(await readFile(capture, "utf8")) as {
			pushCode: number;
			pushErr: string;
			env: Record<string, string>;
			files: Record<string, string>;
		};
		expect(captured.pushCode, captured.pushErr).toBe(0);
		// Every request to `/api/connector/github-token` MUST be narrowed (`uses: ["relay-git"]`);
		// NO full write GitHub App token was ever minted!
		expect(chopin.tokenRequests.length).toBeGreaterThanOrEqual(1);
		expect(
			chopin.tokenRequests.every(req => Array.isArray(req.uses) && req.uses.includes(RELAY_GIT)),
		)
			.toBe(true);
		// Exchanged `ORIGIN/git` token reached the git proxy with Bearer auth, and NEVER leaked to
		// sandbox env or token files!
		expect(oauthExchanges.some(ex => ex.resource === `${chopin.url}/git`)).toBe(true);
		expect(seenProxyAuth.length).toBeGreaterThanOrEqual(2);
		expect(seenProxyAuth.every(h => h === `Bearer ${gitTokenValue}`)).toBe(true);
		expect(seenProxyPaths.some(p => p.endsWith("/git-receive-pack"))).toBe(true);
		expect(JSON.stringify(captured.env)).not.toContain(gitTokenValue);
		expect(JSON.stringify(captured.files)).not.toContain(gitTokenValue);
		expect(JSON.stringify(captured.env)).not.toContain(FULL_TOKEN);
		expect(JSON.stringify(captured.files)).not.toContain(FULL_TOKEN);

		// Initial exchange failure MUST fail closed (no fallback to full GitHub token!).
		failExchange = true;
		let beforeReqs = chopin.tokenRequests.length;
		let stateFail = await scratch("chopin-p3b-fail-");
		let failCalls: Array<[string, Record<string, unknown>]> = [];
		await runWork(
			{
				call: async (name: string, args: Record<string, unknown> = {}) => {
					failCalls.push([name, args]);
					return {};
				},
			} as never,
			"implementation",
			{
				documentId: "doc-p3b-fail",
				build: {
					id: "build-p3b-fail-1",
					repositoryId: "R_p3b",
					checkout: { repository: "org/repo", commit },
				},
				title: "Phase 3b fail closed",
				runToken: `chopin_r_${"R".repeat(36)}`,
				modelChoice: {},
			},
			{
				url: chopin.url,
				machine: MACHINE,
				command: [process.execPath, agentScript],
				uses: [RELAY_GIT],
				revokeGitHub: async () => {},
				checkouts: checkouts(),
				directory: stateFail,
				output: createOutput({ write: () => {} }),
				signal: new AbortController().signal,
				heartbeatMs: 60_000,
				sandbox: hostSandbox({ aiRelay }),
				ai: RUN_AI,
			},
		);
		let newReqs = chopin.tokenRequests.slice(beforeReqs);
		expect(newReqs.every(req => Array.isArray(req.uses) && req.uses.includes(RELAY_GIT))).toBe(
			true,
		);
		expect(
			failCalls.some(([name, args]) =>
				name === "report_implementation_build" && args.state === "failed"
			),
		).toBe(true);
	},
	30_000,
);

test(
	"phase 3b: a terminal Planner decision closes the git relay and stops git token renewal synchronously before backend exit (both relay-credentials and file-token Planners)",
	async () => {
		let gitRoot = await scratch("chopin-p3b-term-git-");
		await seedBareRepo(gitRoot, "org/repo.git");
		let localRepo = await scratch("chopin-p3b-term-local-");
		runGit(localRepo, ["clone", "-q", join(gitRoot, "org/repo.git"), "."]);

		// Case 1: Declaring Planner with BOTH relay-git and relay-credentials on guest-kind flip.
		let plannerAsks = 0;
		let oauthExchanges = 0;
		let proxyCallsBeforeFlip = 0;
		let proxyCallsAfterFlip = 0;
		let flipped = false;
		let releaseFlip = Promise.withResolvers<void>();
		let chopin1 = Bun.serve<{ auth: string | null }>({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request, bunServer): Promise<Response | undefined> {
				let url = new URL(request.url);
				let path = url.pathname;
				if (path === "/api/connector/version") {
					return Response.json({
						protocol: { min: 2, max: 9 },
						version: "0.0.77",
						gitRelay: true,
						gitPush: true,
					});
				}
				if (path === "/api/connector/planner") {
					let body = await request.json().catch(() => ({})) as { document?: string };
					plannerAsks++;
					if (plannerAsks === 1) {
						return Response.json({
							token: `chopin_p_${"A".repeat(36)}`,
							// Due immediately on first renewal so renewal waits on releaseFlip.
							expiresAt: Date.now() + 1000,
							document: { id: body.document ?? "doc-p3b-flip", repository: "org/repo" },
							ai: "chopin",
							guest: true,
						});
					}
					await releaseFlip.promise;
					flipped = true;
					return Response.json({
						token: `chopin_p_${"B".repeat(36)}`,
						expiresAt: Date.now() + 15 * 60_000,
						document: { id: body.document ?? "doc-p3b-flip", repository: "org/repo" },
						ai: "chopin",
					});
				}
				if (path === "/api/connector/mcp-token") {
					return Response.json({
						token: `chopin_mcp_${"M".repeat(36)}`,
						expiresAt: Date.now() + 60 * 60_000,
					});
				}
				if (path === "/api/connector/github-token") {
					return Response.json({
						token: NARROW_TOKEN,
						expiresAt: Date.now() + 60 * 60_000,
						kind: "installation",
						permissions: { contents: "read", pull_requests: "write", metadata: "read" },
						identity: BOT,
						starter: STARTER,
					});
				}
				if (path === "/oauth/token" && request.method === "POST") {
					oauthExchanges++;
					return Response.json({
						access_token: `chopin_git_${"G".repeat(40)}_${oauthExchanges}`,
						token_type: "Bearer",
						expires_in: 3600,
					});
				}
				if (path.startsWith("/git/org/repo/")) {
					if (flipped) proxyCallsAfterFlip++;
					else proxyCallsBeforeFlip++;
					return new Response("001e# service=git-upload-pack\n0000", {
						status: 200,
						headers: { "content-type": "application/x-git-upload-pack-advertisement" },
					});
				}
				if (path === "/mcp") {
					return Response.json({ ok: true });
				}
				if (path === "/api/v1/agent") {
					if (
						bunServer.upgrade(request, { data: { auth: request.headers.get("authorization") } })
					) {
						return undefined;
					}
					return new Response("upgrade required", { status: 426 });
				}
				return new Response(null, { status: 404 });
			},
			websocket: {
				open() {},
				message() {},
				close() {},
			},
		});
		stops.push(() => chopin1.stop(true));

		let state1 = await scratch("chopin-p3b-flip-state-");
		let readyFile1 = join(state1, "ready.json");
		let resultFile1 = join(state1, "result.json");
		let script1 = join(state1, "stubborn-flip-planner.ts");
		await writeFile(
			script1,
			`import { readFileSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
let mcp = JSON.parse(readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8"));
let planner = JSON.parse(readFileSync(process.env.CHOPIN_PLANNER_TOKEN_FILE!, "utf8"));
let gitMatch = Object.values(process.env).join("\\n").match(/(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/[A-Za-z0-9_-]+\\/git\\/org\\/repo)/);
let gitRepoUrl = gitMatch?.[1] ?? "";
let ws = new WebSocket(planner.url.replace(/^http:/, "ws:"), {
	protocols: ["chopin.agent.v1"],
	headers: { Authorization: "Bearer " + planner.token },
});
ws.addEventListener("close", async () => {
	// Still running (trapping SIGTERM): verify git route closed synchronously alongside Planner/MCP.
	let [mcpAfter, plannerAfter, gitAfter] = await Promise.all([
		fetch(mcp.url, {
			method: "POST",
			headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
			body: "{}",
		}),
		fetch(planner.url, { headers: { authorization: "Bearer " + planner.token } }),
		fetch(gitRepoUrl + "/info/refs?service=git-upload-pack"),
	]);
	writeFileSync(${JSON.stringify(resultFile1)}, JSON.stringify({
		mcpStatusAfterFlip: mcpAfter.status,
		plannerStatusAfterFlip: plannerAfter.status,
		gitStatusAfterFlip: gitAfter.status,
	}));
	process.exit(0);
});
ws.addEventListener("open", async () => {
	let [mcpBefore, gitBefore] = await Promise.all([
		fetch(mcp.url, {
			method: "POST",
			headers: { authorization: "Bearer " + mcp.token, "content-type": "application/json" },
			body: "{}",
		}),
		fetch(gitRepoUrl + "/info/refs?service=git-upload-pack"),
	]);
	writeFileSync(${JSON.stringify(readyFile1)}, JSON.stringify({
		gitRepoUrl,
		mcpBefore: mcpBefore.status,
		gitBefore: gitBefore.status,
	}));
});
setInterval(() => {}, 1000);
`,
		);
		let aiRelay1 = startAiRelay();
		stops.push(() => aiRelay1.close());
		let stop1 = new AbortController();
		let planners1 = dispatchedPlanners({
			url: `http://127.0.0.1:${chopin1.port}`,
			machine: MACHINE,
			command: [process.execPath, script1],
			plannerUses: [RELAY_GIT, RELAY_CREDENTIALS],
			revokeGitHub: async () => {},
			checkouts: localCheckouts({ "org/repo": localRepo }),
			directory: state1,
			output: createOutput({ write: () => {} }, { write: () => {} }),
			signal: stop1.signal,
			sandbox: hostSandbox({ aiRelay: aiRelay1 }),
		});
		planners1.assign([
			{ id: "doc-p3b-flip", url: `http://127.0.0.1:${chopin1.port}/documents/doc-p3b-flip` },
		]);
		for (let i = 0; i < 300; i++) {
			try {
				await readFile(readyFile1, "utf8");
				break;
			} catch {
				await Bun.sleep(25);
			}
		}
		let ready1 = JSON.parse(await readFile(readyFile1, "utf8")) as {
			gitRepoUrl: string;
			mcpBefore: number;
			gitBefore: number;
		};
		expect(ready1.mcpBefore).toBe(200);
		expect(ready1.gitBefore).toBe(200);
		expect(proxyCallsBeforeFlip).toBeGreaterThanOrEqual(1);
		expect(oauthExchanges).toBe(1);

		releaseFlip.resolve();
		for (let i = 0; i < 300; i++) {
			try {
				await readFile(resultFile1, "utf8");
				break;
			} catch {
				await Bun.sleep(25);
			}
		}
		let result1 = JSON.parse(await readFile(resultFile1, "utf8")) as {
			mcpStatusAfterFlip: number;
			plannerStatusAfterFlip: number;
			gitStatusAfterFlip: number;
		};
		expect(result1.mcpStatusAfterFlip).toBe(404);
		expect(result1.plannerStatusAfterFlip).toBe(404);
		expect(result1.gitStatusAfterFlip).toBe(404);
		expect(proxyCallsAfterFlip).toBe(0);
		expect(oauthExchanges).toBe(1);

		stop1.abort();
		await planners1.stop();

		// Case 2: Declaring Planner with ONLY relay-git (file-token path) on terminal 403 refusal.
		let plannerAsks2 = 0;
		let oauthExchanges2 = 0;
		let refused2 = false;
		let proxyCallsAfterRefusal2 = 0;
		let releaseRefuse2 = Promise.withResolvers<void>();
		let chopin2 = fakeChopin({
			gitRelay: true,
			gitPush: true,
			onRoute: (path, request) => {
				if (path === "/api/connector/planner") {
					return (async () => {
						let body = await request.json().catch(() => ({})) as { document?: string };
						plannerAsks2++;
						if (plannerAsks2 === 1) {
							return Response.json({
								token: `chopin_p_${"C".repeat(36)}`,
								expiresAt: Date.now() + 1000,
								document: { id: body.document ?? "doc-p3b-refuse", repository: "org/repo" },
								ai: "chopin",
								guest: true,
							});
						}
						await releaseRefuse2.promise;
						refused2 = true;
						return Response.json({ error: "document-archived", message: "archived" }, {
							status: 403,
						});
					})();
				}
				if (path === "/oauth/token" && request.method === "POST") {
					oauthExchanges2++;
					return Response.json({
						access_token: `chopin_git_${"H".repeat(40)}_${oauthExchanges2}`,
						token_type: "Bearer",
						expires_in: 3600,
					});
				}
				if (path.startsWith("/git/org/repo/")) {
					if (refused2) proxyCallsAfterRefusal2++;
					return new Response("001e# service=git-upload-pack\n0000", {
						status: 200,
						headers: { "content-type": "application/x-git-upload-pack-advertisement" },
					});
				}
				return undefined;
			},
		});
		let state2 = await scratch("chopin-p3b-refuse-state-");
		let readyFile2 = join(state2, "ready.json");
		let resultFile2 = join(state2, "result.json");
		let script2 = join(state2, "stubborn-refuse-planner.ts");
		await writeFile(
			script2,
			`import { writeFileSync } from "node:fs";
let gitMatch = Object.values(process.env).join("\\n").match(/(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/[A-Za-z0-9_-]+\\/git\\/org\\/repo)/);
let gitRepoUrl = gitMatch?.[1] ?? "";
process.on("SIGTERM", async () => {
	// Still alive when SIGTERM arrives after terminal refusal: git relay must already be closed.
	let gitAfter = await fetch(gitRepoUrl + "/info/refs?service=git-upload-pack");
	writeFileSync(${JSON.stringify(resultFile2)}, JSON.stringify({
		sigtermReceived: true,
		gitStatusBeforeExit: gitAfter.status,
	}));
	process.exit(0);
});
let gitBefore = await fetch(gitRepoUrl + "/info/refs?service=git-upload-pack");
writeFileSync(${JSON.stringify(readyFile2)}, JSON.stringify({ gitBefore: gitBefore.status }));
setInterval(() => {}, 1000);
`,
		);
		let aiRelay2 = startAiRelay();
		stops.push(() => aiRelay2.close());
		let stop2 = new AbortController();
		let planners2 = dispatchedPlanners({
			url: chopin2.url,
			machine: MACHINE,
			command: [process.execPath, script2],
			plannerUses: [RELAY_GIT],
			revokeGitHub: async () => {},
			checkouts: localCheckouts({ "org/repo": localRepo }),
			directory: state2,
			output: createOutput({ write: () => {} }, { write: () => {} }),
			signal: stop2.signal,
			sandbox: hostSandbox({ aiRelay: aiRelay2 }),
		});
		planners2.assign([{ id: "doc-p3b-refuse", url: `${chopin2.url}/documents/doc-p3b-refuse` }]);
		for (let i = 0; i < 300; i++) {
			try {
				await readFile(readyFile2, "utf8");
				break;
			} catch {
				await Bun.sleep(25);
			}
		}
		expect((JSON.parse(await readFile(readyFile2, "utf8")) as { gitBefore: number }).gitBefore)
			.toBe(
				200,
			);
		expect(oauthExchanges2).toBe(1);

		releaseRefuse2.resolve();
		for (let i = 0; i < 300; i++) {
			try {
				await readFile(resultFile2, "utf8");
				break;
			} catch {
				await Bun.sleep(25);
			}
		}
		let result2 = JSON.parse(await readFile(resultFile2, "utf8")) as {
			sigtermReceived: boolean;
			gitStatusBeforeExit: number;
		};
		expect(result2.sigtermReceived).toBe(true);
		expect(result2.gitStatusBeforeExit).toBe(404);
		expect(proxyCallsAfterRefusal2).toBe(0);
		expect(oauthExchanges2).toBe(1);

		stop2.abort();
		await planners2.stop();
	},
	30_000,
);
