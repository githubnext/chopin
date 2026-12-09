import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAiRelay, useGitProxyPush } from "./ai-relay";
import type { AiRelay } from "./ai-relay";
import { createHeldGit, handleGitRelayRequest } from "./git-relay";
import { gitRelayCredentials } from "./github-token";
import { HOST_NAME } from "./sandbox-policy";
import { startProxy } from "./sandbox-proxy";

const FULL_TOKEN = `ghs_${"F".repeat(36)}`;
const SECOND_TOKEN = `ghs_${"S".repeat(36)}`;

let stops: Array<() => unknown> = [];
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

async function scratch(prefix = "chopin-git-relay-") {
	let dir = await mkdtemp(join(tmpdir(), prefix));
	stops.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function runGit(
	cwd: string,
	args: string[],
	env: Record<string, string | undefined> = {},
): Promise<string> {
	let child = spawn("git", args, {
		cwd,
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
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", chunk => stdout += String(chunk));
	child.stderr.on("data", chunk => stderr += String(chunk));
	let code = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	if (code !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
	}
	return stdout;
}

/**
 * Starts a real git smart-HTTP server backed by `git http-backend` for bare repositories under
 * `root`, optionally requiring a Basic token and recording every request it sees.
 */
async function startGitHttpServer(options: {
	root: string;
	requireToken?: string;
}) {
	let seen: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let url = new URL(request.url);
			let headers = Object.fromEntries(request.headers);
			seen.push({ method: request.method, path: `${url.pathname}${url.search}`, headers });
			if (options.requireToken) {
				let expected = `Basic ${
					Buffer.from(`x-access-token:${options.requireToken}`).toString("base64")
				}`;
				if (request.headers.get("authorization") !== expected) {
					return new Response("unauthorized\n", { status: 401 });
				}
			}
			let body = request.method === "POST"
				? Buffer.from(await request.arrayBuffer())
				: Buffer.alloc(0);
			let child = spawn("git", ["http-backend"], {
				env: {
					PATH: process.env.PATH,
					GIT_PROJECT_ROOT: options.root,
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
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
			child.stderr.on("data", (chunk: Buffer) => stderr += chunk.toString("utf8"));
			if (body.byteLength) child.stdin.write(body);
			child.stdin.end();
			let code = await new Promise<number | null>(resolve => child.once("close", resolve));
			if (code !== 0) return new Response(`http-backend failed: ${stderr}`, { status: 500 });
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
			let outHeaders = new Headers();
			for (let line of headText.split(/\r?\n/)) {
				let idx = line.indexOf(":");
				if (idx < 0) continue;
				let name = line.slice(0, idx).trim();
				let value = line.slice(idx + 1).trim();
				if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]) || 200;
				else outHeaders.append(name, value);
			}
			return new Response(payload, { status, headers: outHeaders });
		},
	});
	stops.push(() => server.stop(true));
	return { origin: `http://127.0.0.1:${server.port}`, seen };
}

async function seedBareRepo(root: string, repoPath: string, fileName: string, content: string) {
	let bare = join(root, repoPath);
	await mkdir(bare, { recursive: true });
	await runGit(bare, ["init", "--bare", "-b", "main"]);
	await runGit(bare, ["config", "http.receivepack", "true"]);
	let seed = await scratch("chopin-git-seed-");
	await runGit(seed, ["init", "-b", "main"]);
	await writeFile(join(seed, fileName), content);
	await runGit(seed, ["add", fileName]);
	await runGit(seed, ["commit", "-m", "initial"]);
	await runGit(seed, ["remote", "add", "origin", bare]);
	await runGit(seed, ["push", "-q", "origin", "main"]);
	return bare;
}

function relay(options: { reachedAs?: string; fetch?: typeof fetch } = {}): AiRelay {
	let started = startAiRelay(options);
	stops.push(() => started.close());
	return started;
}

test("real git clone, fetch and push succeed through the relay with HTTPS and SSH forms, without any github.com credential helper", async () => {
	let root = await scratch("chopin-git-root-");
	let bare = await seedBareRepo(root, "Octo-Org/Score.git", "README.md", "hello\n");
	let upstream = await startGitHttpServer({ root, requireToken: FULL_TOKEN });
	let started = relay();
	let gitRelay = started.openGit!({
		repository: "Octo-Org/Score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: upstream.origin,
		redirectBase: upstream.origin,
	});
	let env = gitRelayCredentials(gitRelay.baseUrl, "Octo-Org/Score");
	// Every HTTPS and SSH form (with and without .git, both original and lowercase) rewrites to the relay.
	let probeDir = await scratch("chopin-git-probe-");
	for (
		let [given, expected] of [
			["https://github.com/Octo-Org/Score", `${gitRelay.baseUrl}/Octo-Org/Score`],
			["https://github.com/Octo-Org/Score.git", `${gitRelay.baseUrl}/Octo-Org/Score.git`],
			["https://github.com/Octo-Org/Score/", `${gitRelay.baseUrl}/Octo-Org/Score/`],
			["https://github.com/octo-org/score.git", `${gitRelay.baseUrl}/octo-org/score.git`],
			["git@github.com:Octo-Org/Score", `${gitRelay.baseUrl}/Octo-Org/Score`],
			["git@github.com:Octo-Org/Score.git", `${gitRelay.baseUrl}/Octo-Org/Score.git`],
			["ssh://git@github.com/Octo-Org/Score.git", `${gitRelay.baseUrl}/Octo-Org/Score.git`],
			["ssh://git@github.com/octo-org/score", `${gitRelay.baseUrl}/octo-org/score`],
		]
	) {
		expect((await runGit(probeDir, ["ls-remote", "--get-url", given], env)).trim()).toBe(expected);
	}
	// Clone using the HTTPS URL without .git and trailing / both work, then push a branch.
	let work = await scratch("chopin-git-work-");
	await runGit(work, ["clone", "-q", "https://github.com/Octo-Org/Score", "repo"], env);
	let repo = join(work, "repo");
	expect(await readFile(join(repo, "README.md"), "utf8")).toBe("hello\n");
	// Also test trailing slash fetch against the relay directly.
	await runGit(repo, ["fetch", "-q", "https://github.com/Octo-Org/Score/"], env);
	// Push a new branch through the relay (using SSH remote form too).
	await runGit(repo, ["checkout", "-q", "-b", "chopin/relay-push"], env);
	await writeFile(join(repo, "pushed.txt"), "via relay\n");
	await runGit(repo, ["add", "pushed.txt"], env);
	await runGit(repo, ["commit", "-q", "-m", "push via relay"], env);
	await runGit(repo, [
		"push",
		"-q",
		"git@github.com:Octo-Org/Score.git",
		"HEAD:refs/heads/chopin/relay-push",
	], env);
	// Confirm the commit reached the bare repository and upstream saw the full Basic token.
	expect(await runGit(bare, ["show", "refs/heads/chopin/relay-push:pushed.txt"])).toBe(
		"via relay\n",
	);
	expect(upstream.seen.some(item => item.path.includes("git-receive-pack"))).toBe(true);
	expect(upstream.seen.some(item => item.path.includes("git-upload-pack"))).toBe(true);
	// Confirm no secret appears in the generated git config env.
	expect(JSON.stringify(env)).not.toContain(FULL_TOKEN);
	expect(Object.values(env).some(value => value.includes("x-access-token"))).toBe(false);
});

/** Runs git and gives back what it printed on stderr, with every command it ran traced there, whether it failed or not. */
async function tracedGit(
	cwd: string,
	args: string[],
	env: Record<string, string>,
): Promise<string> {
	let child = spawn("git", args, {
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_TRACE: "1",
			...env,
		},
	});
	let stderr = "";
	child.stderr.on("data", chunk => stderr += String(chunk));
	await new Promise(resolve => child.once("close", resolve));
	return stderr;
}

test("with the key in a header, git clones and pushes through the relay with no URL naming the key, so no git command line holds it", async () => {
	let root = await scratch("chopin-git-header-root-");
	let bare = await seedBareRepo(root, "octo-org/score.git", "README.md", "hello\n");
	let upstream = await startGitHttpServer({ root, requireToken: FULL_TOKEN });
	let gitRelay = relay().openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: upstream.origin,
		redirectBase: upstream.origin,
	});
	expect(gitRelay.headerBaseUrl).not.toContain(gitRelay.key);
	let env = gitRelayCredentials(gitRelay.headerBaseUrl, "octo-org/score", [], gitRelay.key);
	let probe = await scratch("chopin-git-header-probe-");
	expect(
		(await runGit(probe, ["ls-remote", "--get-url", "https://github.com/octo-org/score.git"], env))
			.trim(),
	)
		.toBe(`${gitRelay.headerBaseUrl}/octo-org/score.git`);

	let work = await scratch("chopin-git-header-work-");
	let traced = await tracedGit(
		work,
		["clone", "-q", "https://github.com/octo-org/score", "repo"],
		env,
	);
	expect(traced).toContain("remote-http");
	expect(traced).not.toContain(gitRelay.key);
	let repo = join(work, "repo");
	expect(await readFile(join(repo, "README.md"), "utf8")).toBe("hello\n");
	await runGit(repo, ["checkout", "-q", "-b", "chopin/header-push"], env);
	await writeFile(join(repo, "pushed.txt"), "via header\n");
	await runGit(repo, ["add", "pushed.txt"], env);
	await runGit(repo, ["commit", "-q", "-m", "push with the key in a header"], env);
	expect(await tracedGit(repo, ["push", "-q", "origin", "HEAD:refs/heads/chopin/header-push"], env))
		.not.toContain(gitRelay.key);
	expect(await runGit(bare, ["show", "refs/heads/chopin/header-push:pushed.txt"])).toBe(
		"via header\n",
	);
	expect(upstream.seen.every(item => !JSON.stringify(item).includes(gitRelay.key))).toBe(true);
});

test("the keyless relay route answers a missing key and a wrong key alike, and sends a sibling repository no redirect", async () => {
	let mainRoot = await scratch("chopin-git-header-main-");
	await seedBareRepo(mainRoot, "octo-org/score.git", "main.txt", "main\n");
	let siblingRoot = await scratch("chopin-git-header-sibling-");
	await seedBareRepo(siblingRoot, "octo-org/score-tools.git", "tool.txt", "sibling\n");
	let mainUpstream = await startGitHttpServer({ root: mainRoot, requireToken: FULL_TOKEN });
	let publicGitHub = await startGitHttpServer({ root: siblingRoot });
	let gitRelay = relay().openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: mainUpstream.origin,
		redirectBase: publicGitHub.origin,
	});
	let refs = (repository: string) =>
		`${gitRelay.headerBaseUrl}/${repository}.git/info/refs?service=git-upload-pack`;
	let missing = await fetch(refs("octo-org/score"), { redirect: "manual" });
	let wrong = await fetch(refs("octo-org/score"), {
		redirect: "manual",
		headers: { "x-chopin-relay-key": `${gitRelay.key}x` },
	});
	expect([missing.status, await missing.text()]).toEqual([404, '{"code":"no-launch"}']);
	expect([wrong.status, await wrong.text()]).toEqual([404, '{"code":"no-launch"}']);
	expect(mainUpstream.seen).toEqual([]);
	let right = await fetch(refs("octo-org/score"), {
		redirect: "manual",
		headers: { "x-chopin-relay-key": gitRelay.key },
	});
	expect(right.status).toBe(200);
	await right.body?.cancel();

	let sibling = await fetch(refs("octo-org/score-tools"), {
		redirect: "manual",
		headers: { "x-chopin-relay-key": gitRelay.key },
	});
	expect(sibling.status).toBe(404);
	expect(sibling.headers.get("location")).toBeNull();
	await sibling.body?.cancel();
	let work = await scratch("chopin-git-header-sibling-work-");
	let env = gitRelayCredentials(gitRelay.headerBaseUrl, "octo-org/score", [], gitRelay.key);
	await expect(
		runGit(work, ["clone", "-q", "https://github.com/octo-org/score-tools.git", "tools"], env),
	).rejects.toThrow();
	expect(publicGitHub.seen).toEqual([]);
});

test("the connector's own clone reaches a relay on loopback straight, never through a proxy the environment names", async () => {
	let root = await scratch("chopin-git-header-direct-root-");
	await seedBareRepo(root, "octo-org/score.git", "README.md", "direct\n");
	let upstream = await startGitHttpServer({ root, requireToken: FULL_TOKEN });
	let gitRelay = relay().openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: upstream.origin,
		redirectBase: upstream.origin,
	});
	let proxied: string[] = [];
	let proxy = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			proxied.push(`${request.url} ${JSON.stringify(Object.fromEntries(request.headers))}`);
			return new Response(null, { status: 502 });
		},
	});
	stops.push(() => proxy.stop(true));
	let ambient = `http://127.0.0.1:${proxy.port}`;
	let env = {
		...gitRelayCredentials(gitRelay.hostHeaderBaseUrl, "octo-org/score", [], gitRelay.key),
		http_proxy: ambient,
		HTTP_PROXY: ambient,
		ALL_PROXY: ambient,
		all_proxy: ambient,
		NO_PROXY: "",
		no_proxy: "",
	};
	let work = await scratch("chopin-git-header-direct-work-");
	await runGit(work, ["clone", "-q", "https://github.com/octo-org/score", "repo"], env);
	expect(await readFile(join(work, "repo", "README.md"), "utf8")).toBe("direct\n");
	expect(proxied).toEqual([]);
});

test("git sends the relay key header to the relay's URLs alone, and follows no redirect from them", async () => {
	let elsewhere: Array<Record<string, string>> = [];
	let other = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			elsewhere.push(Object.fromEntries(request.headers));
			return new Response("not here\n", { status: 404 });
		},
	});
	stops.push(() => other.stop(true));
	let atRelay: Array<Record<string, string>> = [];
	let redirecting = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			atRelay.push(Object.fromEntries(request.headers));
			let url = new URL(request.url);
			return new Response(null, {
				status: 302,
				headers: { location: `http://127.0.0.1:${other.port}${url.pathname}${url.search}` },
			});
		},
	});
	stops.push(() => redirecting.stop(true));
	let key = "k".repeat(43);
	let env = gitRelayCredentials(
		`http://127.0.0.1:${redirecting.port}/git`,
		"octo-org/score",
		[],
		key,
	);
	let work = await scratch("chopin-git-header-scope-");
	await tracedGit(work, ["ls-remote", "https://github.com/octo-org/score.git"], env);
	expect(atRelay.length).toBeGreaterThan(0);
	expect(atRelay.every(headers => headers["x-chopin-relay-key"] === key)).toBe(true);
	expect(elsewhere).toEqual([]);
	await tracedGit(
		work,
		["ls-remote", `http://127.0.0.1:${other.port}/git/octo-org/score.git`],
		env,
	);
	expect(elsewhere.length).toBeGreaterThan(0);
	expect(elsewhere.some(headers => "x-chopin-relay-key" in headers)).toBe(false);
});

test("sandboxed git reaches the relay via host.chopin.internal through the allowlist proxy", async () => {
	let root = await scratch("chopin-git-proxy-root-");
	await seedBareRepo(root, "octo-org/score.git", "hello.txt", "sandboxed\n");
	let upstream = await startGitHttpServer({ root, requireToken: FULL_TOKEN });
	let started = relay({ reachedAs: HOST_NAME });
	let proxy = await startProxy({ hosts: [started.host] });
	stops.push(() => proxy.close());
	let gitRelay = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: upstream.origin,
		redirectBase: upstream.origin,
	});
	expect(gitRelay.baseUrl).toStartWith(`http://${HOST_NAME}:`);
	let work = await scratch("chopin-git-proxy-work-");
	let env = {
		...gitRelayCredentials(gitRelay.baseUrl, "octo-org/score"),
		HTTP_PROXY: proxy.url,
		http_proxy: proxy.url,
		NO_PROXY: "localhost,127.0.0.1",
	};
	await runGit(work, ["clone", "-q", "https://github.com/octo-org/score.git", "cloned"], env);
	expect(await readFile(join(work, "cloned", "hello.txt"), "utf8")).toBe("sandboxed\n");
});

test("a sibling repository redirects on the first request with no credentials and zero upstream requests", async () => {
	let mainRoot = await scratch("chopin-git-main-root-");
	await seedBareRepo(mainRoot, "octo-org/score.git", "main.txt", "main\n");
	let siblingRoot = await scratch("chopin-git-sib-root-");
	await seedBareRepo(siblingRoot, "octo-org/score-tools.git", "tool.txt", "sibling\n");
	let mainUpstream = await startGitHttpServer({ root: mainRoot, requireToken: FULL_TOKEN });
	let publicGitHub = await startGitHttpServer({ root: siblingRoot });
	let started = relay();
	let gitRelay = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: mainUpstream.origin,
		redirectBase: publicGitHub.origin,
	});
	// Direct HTTP check: 302 with Location and zero credentials.
	let probe = await fetch(
		`${gitRelay.baseUrl}/octo-org/score-tools.git/info/refs?service=git-upload-pack`,
		{ redirect: "manual" },
	);
	expect(probe.status).toBe(302);
	expect(probe.headers.get("location")).toBe(
		`${publicGitHub.origin}/octo-org/score-tools.git/info/refs?service=git-upload-pack`,
	);
	expect(mainUpstream.seen).toEqual([]);
	// Real git follows the redirect and clones the sibling repo with no credentials sent to publicGitHub.
	let work = await scratch("chopin-git-sib-work-");
	let env = gitRelayCredentials(gitRelay.baseUrl, "octo-org/score");
	await runGit(work, ["clone", "-q", "https://github.com/octo-org/score-tools.git", "tools"], env);
	expect(await readFile(join(work, "tools", "tool.txt"), "utf8")).toBe("sibling\n");
	expect(mainUpstream.seen).toEqual([]);
	expect(publicGitHub.seen.length).toBeGreaterThan(0);
	for (let req of publicGitHub.seen) {
		expect(req.headers.authorization).toBeUndefined();
	}
});

test("LFS batch downloads forward re-serialized JSON and uploads are refused with zero upstream calls", async () => {
	let seen: Array<{ path: string; auth: string | null; body: string }> = [];
	let upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			seen.push({
				path: new URL(request.url).pathname,
				auth: request.headers.get("authorization"),
				body: await request.text(),
			});
			return new Response(
				JSON.stringify({ transfer: "basic", objects: [{ oid: "abc", size: 4 }] }),
				{ headers: { "content-type": "application/vnd.git-lfs+json" } },
			);
		},
	});
	stops.push(() => upstream.stop(true));
	let started = relay();
	let gitRelay = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	// Upload is refused.
	let upload = await fetch(`${gitRelay.url}.git/info/lfs/objects/batch`, {
		method: "POST",
		headers: { "content-type": "application/vnd.git-lfs+json" },
		body: JSON.stringify({ operation: "upload", objects: [{ oid: "abc", size: 4 }] }),
	});
	expect(upload.status).toBe(403);
	expect(seen).toEqual([]);
	// Duplicate JSON key where last wins as upload is refused.
	let dupUpload = await fetch(`${gitRelay.url}.git/info/lfs/objects/batch`, {
		method: "POST",
		headers: { "content-type": "application/vnd.git-lfs+json" },
		body: '{"operation":"download","operation":"upload","objects":[]}',
	});
	expect(dupUpload.status).toBe(403);
	expect(seen).toEqual([]);
	// Duplicate JSON key where last wins as download forwards ONLY re-serialized download (no "upload").
	let dupDownload = await fetch(`${gitRelay.url}.git/info/lfs/objects/batch`, {
		method: "POST",
		headers: { "content-type": "application/vnd.git-lfs+json" },
		body: '{"operation":"upload","operation":"download","objects":[{"oid":"abc","size":4}]}',
	});
	expect(dupDownload.status).toBe(200);
	expect(seen).toHaveLength(1);
	expect(seen[0]!.path).toBe("/octo-org/score.git/info/lfs/objects/batch");
	expect(seen[0]!.auth).toBe(
		`Basic ${Buffer.from(`x-access-token:${FULL_TOKEN}`).toString("base64")}`,
	);
	expect(seen[0]!.body).not.toContain('"upload"');
	expect(JSON.parse(seen[0]!.body)).toEqual({
		operation: "download",
		objects: [{ oid: "abc", size: 4 }],
	});
	// Oversized LFS body is refused with 413.
	let tinyRelay = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
		maxLfsBodyBytes: 32,
	});
	let big = await fetch(`${tinyRelay.url}/info/lfs/objects/batch`, {
		method: "POST",
		headers: { "content-type": "application/vnd.git-lfs+json" },
		body: JSON.stringify({ operation: "download", objects: [{ oid: "a".repeat(64), size: 1 }] }),
	});
	expect(big.status).toBe(413);
	expect(seen).toHaveLength(1);
});

test("isolates launches, blocks traversal/non-git paths, strips client auth, refuses upstream redirects, and enforces token expiry/close/concurrency", async () => {
	let seen: Array<{ path: string; headers: Record<string, string> }> = [];
	let mode: "ok" | "redirect" | "401" | "429" | "slow" = "ok";
	let slowStarted = Promise.withResolvers<void>();
	let slowRelease = Promise.withResolvers<void>();
	let upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			seen.push({
				path: `${new URL(request.url).pathname}${new URL(request.url).search}`,
				headers: Object.fromEntries(request.headers),
			});
			if (mode === "redirect") {
				return new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } });
			}
			if (mode === "401") return new Response("bad token", { status: 401 });
			if (mode === "429") {
				return new Response("slow down", { status: 429, headers: { "retry-after": "17" } });
			}
			if (mode === "slow") {
				slowStarted.resolve();
				await slowRelease.promise;
			}
			return new Response("ok", {
				headers: {
					"content-type": "application/x-git-upload-pack-advertisement",
					"set-cookie": "session=secret",
				},
			});
		},
	});
	stops.push(() => upstream.stop(true));
	let currentToken: { token: string; expiresAt: number } | undefined = {
		token: FULL_TOKEN,
		expiresAt: Date.now() + 3_600_000,
	};
	let started = relay();
	let ai = started.open("chopin_launch_ai", [{
		provider: "openai",
		baseUrl: `http://127.0.0.1:${upstream.port}/ai`,
		placeholder: "chopin_ai_x",
		keyVariable: "OPENAI_API_KEY",
	}]);
	let r1 = started.openGit!({
		repository: "octo-org/repo-a",
		token: () => currentToken,
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
		maxConcurrent: 1,
	});
	let r2 = started.openGit!({
		repository: "octo-org/repo-b",
		token: () => ({ token: SECOND_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	// Unknown key and AI launch key cannot reach /git.
	let aiKey = new URL(ai.catalogUrl).pathname.split("/")[1]!;
	let host = started.host;
	expect(
		(await fetch(`http://${host}/bogus-key/git/octo-org/repo-a/info/refs?service=git-upload-pack`))
			.status,
	).toBe(404);
	expect(
		(await fetch(`http://${host}/${aiKey}/git/octo-org/repo-a/info/refs?service=git-upload-pack`))
			.status,
	).toBe(404);
	// Launch 2's relay redirects repo-a without credentials, never touching upstream.
	let cross = await fetch(`${r2.baseUrl}/octo-org/repo-a/info/refs?service=git-upload-pack`, {
		redirect: "manual",
	});
	expect(cross.status).toBe(302);
	expect(cross.headers.get("location")).toBe(
		"https://github.com/octo-org/repo-a/info/refs?service=git-upload-pack",
	);
	expect(seen).toEqual([]);
	// Malformed / traversal / open-redirect attempts are refused (never redirected or forwarded).
	for (
		let bad of [
			`${r1.baseUrl}//evil.invalid/octo-org/repo-a/info/refs?service=git-upload-pack`,
			`${r1.baseUrl}/octo-org/repo-a/..%2fsecret/info/refs?service=git-upload-pack`,
			`${r1.baseUrl}/octo-org/repo-a/settings`,
			`${r1.baseUrl}/octo-org/repo-a/info/refs`,
			`${r1.baseUrl}/octo-org/repo-a/info/refs?service=evil`,
		]
	) {
		let answer = await fetch(bad, { redirect: "manual" });
		expect(answer.status, bad).toBeGreaterThanOrEqual(400);
		expect(answer.headers.get("location"), bad).toBeNull();
	}
	// Raw un-normalized dot-segment traversal reaching the handler directly is refused with 400.
	let held = createHeldGit({
		repository: "octo-org/repo-a",
		token: () => currentToken,
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	let rawTraversal = await handleGitRelayRequest(
		new Request("http://127.0.0.1/k/git/octo-org/repo-a/info/refs?service=git-upload-pack"),
		new URL("http://127.0.0.1/k/git/octo-org/repo-a/info/refs?service=git-upload-pack"),
		"/octo-org/repo-a/../other/info/refs",
		held,
		fetch,
	);
	expect(rawTraversal.status).toBe(400);
	expect(rawTraversal.headers.get("location")).toBeNull();
	expect(seen).toEqual([]);
	// Client Authorization and Cookie are stripped; Set-Cookie from upstream is dropped.
	let good = await fetch(`${r1.url}/info/refs?service=git-upload-pack`, {
		headers: {
			authorization: "Bearer client-forged",
			cookie: "a=b",
			"git-protocol": "version=2",
		},
	});
	expect(good.status).toBe(200);
	expect(good.headers.get("set-cookie")).toBeNull();
	expect(seen).toHaveLength(1);
	expect(seen[0]!.headers.authorization).toBe(
		`Basic ${Buffer.from(`x-access-token:${FULL_TOKEN}`).toString("base64")}`,
	);
	expect(seen[0]!.headers.cookie).toBeUndefined();
	expect(seen[0]!.headers["git-protocol"]).toBe("version=2");
	// Renewed token is picked up immediately.
	currentToken = { token: SECOND_TOKEN, expiresAt: Date.now() + 3_600_000 };
	expect((await fetch(`${r1.url}/info/refs?service=git-upload-pack`)).status).toBe(200);
	expect(seen[1]!.headers.authorization).toBe(
		`Basic ${Buffer.from(`x-access-token:${SECOND_TOKEN}`).toString("base64")}`,
	);
	// Upstream redirect -> 502; 401 -> 503 Retry-After 1; 429 -> 503 Retry-After 17.
	mode = "redirect";
	expect((await fetch(`${r1.url}/info/refs?service=git-upload-pack`)).status).toBe(502);
	mode = "401";
	let unauth = await fetch(`${r1.url}/info/refs?service=git-upload-pack`);
	expect(unauth.status).toBe(503);
	expect(unauth.headers.get("retry-after")).toBe("1");
	mode = "429";
	let limited = await fetch(`${r1.url}/info/refs?service=git-upload-pack`);
	expect(limited.status).toBe(503);
	expect(limited.headers.get("retry-after")).toBe("17");
	// Concurrency cap returns 429 while in-flight, and releases after completion.
	mode = "slow";
	let firstSlow = fetch(`${r1.url}/info/refs?service=git-upload-pack`);
	await slowStarted.promise;
	let secondBusy = await fetch(`${r1.url}/info/refs?service=git-upload-pack`);
	expect(secondBusy.status).toBe(429);
	slowRelease.resolve();
	expect((await firstSlow).status).toBe(200);
	mode = "ok";
	// Expired token -> 503 without calling upstream.
	let countBefore = seen.length;
	currentToken = { token: SECOND_TOKEN, expiresAt: Date.now() - 1000 };
	expect((await fetch(`${r1.url}/info/refs?service=git-upload-pack`)).status).toBe(503);
	expect(seen.length).toBe(countBefore);
	// Closed launch -> 404 without calling upstream.
	r1.close();
	expect((await fetch(`${r1.url}/info/refs?service=git-upload-pack`)).status).toBe(404);
	expect(seen.length).toBe(countBefore);
});

test("forwards gzip-encoded git-upload-pack and git-receive-pack bodies and refuses unknown encodings", async () => {
	let seen: Array<{ path: string; encoding: string | null; body: Uint8Array }> = [];
	let upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			seen.push({
				path: new URL(request.url).pathname,
				encoding: request.headers.get("content-encoding"),
				body: new Uint8Array(await request.arrayBuffer()),
			});
			return new Response("0000", {
				headers: { "content-type": "application/x-git-upload-pack-result" },
			});
		},
	});
	stops.push(() => upstream.stop(true));
	let started = relay();
	let gitRelay = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	let payload = Bun.gzipSync(new TextEncoder().encode("0000"));
	let ok = await fetch(`${gitRelay.url}/git-upload-pack`, {
		method: "POST",
		headers: {
			"content-type": "application/x-git-upload-pack-request",
			"content-encoding": "gzip",
		},
		body: payload,
	});
	expect(ok.status).toBe(200);
	expect(seen).toHaveLength(1);
	expect(seen[0]!.encoding).toBe("gzip");
	expect(Buffer.from(seen[0]!.body).equals(Buffer.from(payload))).toBe(true);
	let bad = await fetch(`${gitRelay.url}/git-upload-pack`, {
		method: "POST",
		headers: {
			"content-type": "application/x-git-upload-pack-request",
			"content-encoding": "br",
		},
		body: "0000",
	});
	expect(bad.status).toBe(415);
	expect(seen).toHaveLength(1);
});

test("closing a launch git relay aborts in-flight upstream header waits and mid-stream downloads", async () => {
	// 1. In-flight while awaiting upstream headers.
	let headerStarted = Promise.withResolvers<void>();
	let headerAborted = Promise.withResolvers<void>();
	let streamChunkSent = Promise.withResolvers<void>();
	let streamCancelled = Promise.withResolvers<void>();
	let mode: "hang-headers" | "hang-stream" = "hang-headers";
	let upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (mode === "hang-headers") {
				headerStarted.resolve();
				return new Promise<Response>(() => {
					request.signal.addEventListener("abort", () => headerAborted.resolve(), { once: true });
				});
			}
			let body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("0008#ok\n"));
					streamChunkSent.resolve();
				},
				cancel() {
					streamCancelled.resolve();
				},
			});
			request.signal.addEventListener("abort", () => streamCancelled.resolve(), { once: true });
			return new Response(body, {
				status: 200,
				headers: { "content-type": "application/x-git-upload-pack-advertisement" },
			});
		},
	});
	stops.push(() => upstream.stop(true));
	let started = relay();

	// Case A: close while waiting for upstream headers -> 403 promptly and upstream aborted.
	let r1 = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	let pendingHeader = fetch(`${r1.url}/info/refs?service=git-upload-pack`);
	await headerStarted.promise;
	r1.close();
	let headerAnswer = await pendingHeader;
	expect(headerAnswer.status).toBe(403);
	await expect(
		Promise.race([
			headerAborted.promise.then(() => "aborted"),
			Bun.sleep(3_000).then(() => "timeout"),
		]),
	).resolves.toBe("aborted");

	// Case B: close mid-stream after upstream headers + first chunk -> client stream ends promptly
	// and upstream stream is cancelled.
	mode = "hang-stream";
	let r2 = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
	});
	let streamResp = await fetch(`${r2.url}/info/refs?service=git-upload-pack`);
	expect(streamResp.status).toBe(200);
	let reader = streamResp.body!.getReader();
	let first = await reader.read();
	expect(first.done).toBe(false);
	expect(new TextDecoder().decode(first.value)).toBe("0008#ok\n");
	await streamChunkSent.promise;
	r2.close();
	let nextOutcome = await Promise.race([
		reader.read().then(
			step => (step.done ? "ended" : "more"),
			() => "errored",
		),
		Bun.sleep(3_000).then(() => "timeout"),
	]);
	// Ended, never errored: Bun reports a response body that errors while its server sends it as an
	// unhandled rejection, which fails the test run it lands in.
	expect(nextOutcome).toBe("ended");
	await expect(
		Promise.race([
			streamCancelled.promise.then(() => "cancelled"),
			Bun.sleep(3_000).then(() => "timeout"),
		]),
	).resolves.toBe("cancelled");
});

test("a download whose upstream connection breaks part way ends the client's body, never errors it", async () => {
	// GitHub's side says 100 bytes, sends 8 and hangs up only after the client has read those 8
	// bytes: ending in the same tick as write lets Bun's fetch client error and clear its unread
	// stream buffer before the relay's first pull.
	let prefix = "0008#ok\n";
	let connections = 0;
	let firstSocket = Promise.withResolvers<{ end(): void }>();
	let upstream = Bun.listen<{ req: string; sent: boolean; which: number }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				connections++;
				socket.data = { req: "", sent: false, which: connections };
			},
			data(socket, chunk) {
				if (socket.data.sent) return;
				socket.data.req += Buffer.from(chunk).toString("latin1");
				if (!socket.data.req.includes("\r\n\r\n")) return;
				socket.data.sent = true;
				if (socket.data.which === 1) {
					socket.write(
						"HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-advertisement\r\n"
							+ `content-length: 100\r\n\r\n${prefix}`,
					);
					firstSocket.resolve(socket);
				} else {
					socket.write(
						"HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-advertisement\r\n"
							+ "content-length: 4\r\nconnection: close\r\n\r\n0000",
					);
					socket.end();
				}
			},
		},
	});
	stops.push(() => upstream.stop(true));
	let started = relay();
	let held = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${upstream.port}`,
		maxConcurrent: 1,
	});
	let answer = await fetch(`${held.url}/info/refs?service=git-upload-pack`);
	expect(answer.status).toBe(200);
	let reader = answer.body!.getReader();
	let decoder = new TextDecoder();
	let received = "";
	let gotPrefix = await Promise.race([
		(async () => {
			while (received.length < prefix.length) {
				let step = await reader.read();
				if (step.done) return "ended-early";
				received += decoder.decode(step.value, { stream: true });
			}
			return "prefix";
		})().catch(() => "errored"),
		Bun.sleep(3_000).then(() => "timeout"),
	]);
	expect(gotPrefix).toBe("prefix");
	expect(received).toBe(prefix);
	// Break the upstream connection mid-stream with 92 bytes still missing.
	(await firstSocket.promise).end();
	let outcome = await Promise.race([
		(async () => {
			for (;;) {
				let step = await reader.read();
				if (step.done) {
					received += decoder.decode();
					return "ended";
				}
				received += decoder.decode(step.value, { stream: true });
			}
		})().catch(() => "errored"),
		Bun.sleep(3_000).then(() => "timeout"),
	]);
	expect(outcome).toBe("ended");
	// Confirm the broken download released the launch's concurrency slot.
	let followUp = await fetch(`${held.url}/info/refs?service=git-upload-pack`);
	expect(followUp.status).toBe(200);
	expect(await followUp.text()).toBe("0000");
	// git finds the advertisement cut short itself: it has no flush packet.
	expect(received).toBe("0008#ok\n");
});

test("proxyPush mode authenticates with Bearer, triggers onUnauthorized on 401, preserves proxy refusal wording, and exposes useGitProxyPush", async () => {
	let seenAuth: string[] = [];
	let seenPaths: string[] = [];
	let mode: "ok" | "401" | "403" | "429" = "ok";
	let proxyUpstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let url = new URL(request.url);
			seenPaths.push(url.pathname + url.search);
			seenAuth.push(request.headers.get("authorization") ?? "");
			if (mode === "401") return new Response("token expired\n", { status: 401 });
			if (mode === "403") {
				return new Response("A prototype run only reads its repository, so it can't push.\n", {
					status: 403,
				});
			}
			if (mode === "429") {
				return new Response("This launch reached its push rate limit.\n", {
					status: 429,
					headers: { "retry-after": "15" },
				});
			}
			return new Response("0000", {
				headers: { "content-type": "application/x-git-receive-pack-advertisement" },
			});
		},
	});
	stops.push(() => proxyUpstream.stop(true));
	let started = relay();
	let phase4 = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: FULL_TOKEN, expiresAt: Date.now() + 3_600_000 }),
		upstreamBase: `http://127.0.0.1:${proxyUpstream.port}`,
	});
	expect(useGitProxyPush(undefined)).toBe(false);
	expect(useGitProxyPush(phase4)).toBe(false);

	let unauthorizedCalls = 0;
	let proxyRelayed = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: "chopin_git_secret", expiresAt: Date.now() + 3_600_000 }),
		authScheme: "bearer",
		proxyPush: true,
		onUnauthorized: () => {
			unauthorizedCalls++;
		},
		upstreamBase: `http://127.0.0.1:${proxyUpstream.port}/git`,
		redirectBase: "https://github.com",
	});
	expect(useGitProxyPush(proxyRelayed)).toBe(true);

	let ok = await fetch(`${proxyRelayed.url}/info/refs?service=git-receive-pack`);
	expect(ok.status).toBe(200);
	expect(seenPaths[0]).toBe("/git/octo-org/score/info/refs?service=git-receive-pack");
	expect(seenAuth[0]).toBe("Bearer chopin_git_secret");

	// Sibling repository still redirects credential-free to github.com.
	let sibling = await fetch(
		`${proxyRelayed.baseUrl}/octo-org/other.git/info/refs?service=git-upload-pack`,
		{
			redirect: "manual",
		},
	);
	expect(sibling.status).toBe(302);
	expect(sibling.headers.get("location")).toBe(
		"https://github.com/octo-org/other.git/info/refs?service=git-upload-pack",
	);

	// 401 from git proxy triggers onUnauthorized and answers 503 Retry-After: 1.
	mode = "401";
	let unauth = await fetch(`${proxyRelayed.url}/info/refs?service=git-receive-pack`);
	expect(unauth.status).toBe(503);
	expect(unauth.headers.get("retry-after")).toBe("1");
	expect(unauthorizedCalls).toBe(1);

	// 403 and 429 preserve the git proxy's own readable message.
	mode = "403";
	let spike = await fetch(`${proxyRelayed.url}/info/refs?service=git-receive-pack`);
	expect(spike.status).toBe(403);
	expect(await spike.text()).toContain("prototype run only reads");

	mode = "429";
	let limited = await fetch(`${proxyRelayed.url}/info/refs?service=git-receive-pack`);
	expect(limited.status).toBe(429);
	expect(limited.headers.get("retry-after")).toBe("15");
	expect(await limited.text()).toContain("push rate limit");

	// An older fetch-only proxy's 403 refusal (if GIT_PROXY_PUSH=on was set too early) passes its
	// readable text straight through the relay so git displays it instead of falling back.
	let fetchOnlyUpstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let url = new URL(request.url);
			if (
				url.searchParams.get("service") === "git-receive-pack"
				|| url.pathname.endsWith("/git-receive-pack")
			) {
				return new Response("Chopin's git proxy doesn't serve pushes yet.\n", {
					status: 403,
					headers: { "content-type": "text/plain; charset=utf-8" },
				});
			}
			return new Response("0000", {
				headers: { "content-type": "application/x-git-upload-pack-advertisement" },
			});
		},
	});
	stops.push(() => fetchOnlyUpstream.stop(true));
	let fetchOnlyRelayed = started.openGit!({
		repository: "octo-org/score",
		token: () => ({ token: "chopin_git_secret", expiresAt: Date.now() + 3_600_000 }),
		authScheme: "bearer",
		proxyPush: true,
		upstreamBase: `http://127.0.0.1:${fetchOnlyUpstream.port}/git`,
		redirectBase: "https://github.com",
	});
	let refusedAdvert = await fetch(`${fetchOnlyRelayed.url}/info/refs?service=git-receive-pack`);
	expect(refusedAdvert.status).toBe(403);
	expect(await refusedAdvert.text()).toBe("Chopin's git proxy doesn't serve pushes yet.\n");
});
