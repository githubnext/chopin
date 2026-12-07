import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentInfo, checkAgent, parseHostedUses, RELAY_GIT } from "./acp";
import { startAiRelay } from "./ai-relay";
import { UsageError } from "./args";
import { checkouts } from "./checkouts";
import { githubEnvironment, memoryGitHubToken } from "./github-token";
import { agentBinaryFingerprint, COMMANDS, parsePlannerUses } from "./main";
import { serverGitRelay } from "./machine";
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
	failNarrow?: boolean;
}) {
	let tokenRequests: Array<Record<string, unknown>> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/api/connector/version") {
				return Response.json({
					protocol: [10],
					...(options.gitRelay ? { gitRelay: true } : {}),
				});
			}
			if (path === "/api/connector/github-token") {
				let body = await request.json() as Record<string, unknown>;
				tokenRequests.push(body);
				if ("uses" in body) {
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

test("agentInfo and checkAgent extract _meta['chopin/uses'] and ignore malformed values", async () => {
	expect(agentInfo({
		agentInfo: { name: "Atomic", version: "0.11.0" },
		_meta: { "chopin/uses": ["relay-git", "unknown-future"] },
	})).toEqual({ name: "Atomic", version: "0.11.0", uses: ["relay-git"] });
	expect(agentInfo({
		agentInfo: { name: "Atomic" },
		_meta: { "chopin/uses": [123, null, "../bad"] },
	})).toEqual({ name: "Atomic" });
	expect(parseHostedUses("relay-git")).toEqual([]);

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
});

test("parsePlannerUses and CLI checks validate --planner-uses and require --planner-command", () => {
	expect(parsePlannerUses(["relay-git"], "init")).toEqual(["relay-git"]);
	expect(parsePlannerUses([" relay-git ", "relay-git"], "connect")).toEqual(["relay-git"]);
	expect(() => parsePlannerUses(["bogus"], "init")).toThrow(UsageError);
	expect(() => parsePlannerUses(["relay-git,"], "init")).toThrow(UsageError);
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

test("a declaring Planner keeps full token out of env and files (including CHOPIN_GITHUB_TOKEN) and pushes through the relay", async () => {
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
	let stop = new AbortController();
	let planners = dispatchedPlanners({
		url: chopin.url,
		machine: MACHINE,
		command: [process.execPath, plannerScript],
		plannerUses: [RELAY_GIT],
		gitUpstreamBase: upstream.origin,
		gitRedirectBase: upstream.origin,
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
});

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
