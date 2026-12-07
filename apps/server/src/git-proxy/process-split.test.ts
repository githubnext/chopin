import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MachineError } from "../auth/machines";
import { gitAccess, type GitAccessSources } from "../experiments/git-access";
import { registerGitProxyRoutes } from "../experiments/git-routes";
import { credentialDigest, McpTokens } from "../experiments/mcp-token";
import { Router } from "../http/router";
import { RemoteGitAccess } from "./access";
import { type FakeGitHub, fakeGitHub } from "./fake-github.test-fixtures";
import { ProxyInstallationTokens } from "./installation-tokens";
import { InternalClient } from "./internal";
import { proxyServeOptions, proxySettings, publicKeysOf, readGitKeys } from "./main";
import { createGitProxy } from "./server";
import { GitHubUpstream } from "./upstream";
import type { StoredMachine } from "../storage/model";

/**
 * The proxy and Chopin's server as two processes would run them: the server's internal routes
 * over HTTP with the shared secret, the proxy reading its keys and asking access and tokens there,
 * and a real git client cloning through it.
 */

const ORIGIN = "https://chopin.example";
const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN_HASH = new Uint8Array(32).fill(3);

let github: FakeGitHub;
let mainServer: ReturnType<typeof Bun.serve>;
let proxyServer: ReturnType<typeof Bun.serve>;
let work: string;
let live = { planner: true, machine: true, push: true };
let mints = 0;
let tokens = new McpTokens(new Uint8Array(32).fill(5), ORIGIN);
let gitToken: string;

beforeAll(async () => {
	github = fakeGitHub();
	github.repository("R_kgDOscore", "octo-org/score", 3);
	work = mkdtempSync(join(tmpdir(), "chopin-git-split-"));
	let sources: GitAccessSources = {
		tokens,
		now: () => Date.now(),
		machines: {
			async current(id) {
				if (!live.machine) throw new MachineError("machine-revoked");
				return { id, tokenHash: TOKEN_HASH, tokenIssuedAt: new Date() } as StoredMachine;
			},
		},
		machineMay: async () => true,
		plannerCredential: async () =>
			live.planner
				? {
					machineId: "M_1",
					channelId: "D_1",
					expiresAt: new Date(Date.now() + 900_000),
					requester: "U_bob",
				}
				: undefined,
		run: async () => undefined,
		channel: async () => ({
			repositoryId: "R_kgDOscore",
			repositoryOwner: "octo-org",
			repositoryName: "score",
		}),
		user: async id => ({ id, login: "bob" }),
		admitted: async () => "admitted",
		role: async () => (live.push ? "push" : "no-push"),
	};
	let router = new Router();
	registerGitProxyRoutes(router, {
		secret: SECRET,
		keys: () => tokens.publicKeys("git"),
		access: token => gitAccess(sources, token),
		installations: {
			async mint() {
				mints++;
				return { token: github.token, expiresAt: Date.now() + 3_600_000 };
			},
		},
	});
	mainServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async request => (await router.handle(request)) ?? new Response("no", { status: 404 }),
	});
	let settings = proxySettings({
		APP_ORIGIN: ORIGIN,
		GIT_PROXY_SERVER: `http://127.0.0.1:${mainServer.port}`,
		GIT_PROXY_SECRET: SECRET,
	});
	let client = new InternalClient({ base: settings.server, secret: settings.secret });
	let keys = publicKeysOf((await client.get("/api/internal/git/keys")).body);
	let proxy = createGitProxy({
		origin: settings.origin,
		keys: () => keys,
		access: new RemoteGitAccess(client),
		tokens: new ProxyInstallationTokens(client),
		upstream: new GitHubUpstream({ gitBase: github.origin, apiBase: github.origin }),
		log: () => {},
	});
	proxyServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: request => proxy.fetch(request),
	});
	gitToken = tokens.mint({
		kind: "planner",
		machineId: "M_1",
		documentId: "D_1",
		credential: Buffer.from(credentialDigest("chopin_p_live")).toString("base64url"),
		userId: "U_bob",
		expiresAt: Date.now() + 900_000,
		machineToken: Buffer.from(TOKEN_HASH).toString("base64url"),
	}, "git");
});

afterAll(() => {
	void proxyServer.stop(true);
	void mainServer.stop(true);
	github.stop();
	rmSync(work, { recursive: true, force: true });
});

async function clone(name: string): Promise<{ code: number; err: string }> {
	let child = Bun.spawn([
		"git",
		"-c",
		`http.extraHeader=Authorization: Bearer ${gitToken}`,
		"clone",
		"-q",
		`http://127.0.0.1:${proxyServer.port}/git/octo-org/score`,
		join(work, name),
	], {
		cwd: work,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: work,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		},
		stderr: "pipe",
	});
	let err = await new Response(child.stderr).text();
	return { code: await child.exited, err };
}

test("a live launch clones through the proxy, which reads its keys and asks Chopin's server", async () => {
	expect(await clone("first")).toEqual({ code: 0, err: "" });
	expect(mints).toBe(1);
	expect(await clone("second")).toEqual({ code: 0, err: "" });
	// One installation token serves the person's fetches until it nears its expiry.
	expect(mints).toBe(1);
});

test("an ended launch's next fetch is refused, though its installation token is still kept", async () => {
	live.planner = false;
	let ended = await clone("after-end");
	expect(ended.code).not.toBe(0);
	expect(ended.err).toContain("Chopin no longer runs the launch this git token is for.");
	live.planner = true;
	live.machine = false;
	let revoked = await clone("after-revoke");
	expect(revoked.err).toContain("This launch's machine is no longer Chopin's.");
	live.machine = true;
});

test("a person who loses push access is refused at the next fetch, though their installation token is kept", async () => {
	let before = mints;
	expect((await clone("before-removal")).code).toBe(0);
	live.push = false;
	let removed = await clone("after-removal");
	expect(removed.code).not.toBe(0);
	expect(removed.err).toContain(
		"bob can't push to octo-org/score, so their launch reaches it no more.",
	);
	live.push = true;
	expect(mints).toBe(before);
});

test("the proxy refuses to start with any of the server's secrets, or without its own settings", () => {
	let base = {
		APP_ORIGIN: ORIGIN,
		GIT_PROXY_SERVER: "http://chopin:8787",
		GIT_PROXY_SECRET: SECRET,
	};
	expect(proxySettings(base)).toMatchObject({ host: "127.0.0.1", port: 8788, drainMs: 300_000 });
	for (
		let name of [
			"SESSION_ENCRYPTION_KEY",
			"DATABASE_URL",
			"GITHUB_APP_PRIVATE_KEY",
			"GITHUB_APP_PRIVATE_KEY_FILE",
			"GITHUB_APP_CLIENT_SECRET",
			"POOL_SIGNING_KEY",
			"POOL_SIGNING_KEY_FILE",
		]
	) {
		expect(() => proxySettings({ ...base, [name]: "anything" })).toThrow(
			`must not be given ${name}`,
		);
	}
	// GIT_PROXY is removed: any value but empty is refused, an old off included, so it never runs unsaid.
	for (let flag of ["off", "on"]) {
		expect(() => proxySettings({ ...base, GIT_PROXY: flag }), flag).toThrow(
			"GIT_PROXY is removed: give the git proxy GIT_PROXY_SECRET and start it, or don't start it. Remove GIT_PROXY.",
		);
	}
	expect(() => proxySettings({ ...base, GIT_PROXY: "" })).not.toThrow();
	expect(() => proxySettings({ ...base, GIT_PROXY_SECRET: "short" })).toThrow("at least 32");
	expect(() => proxySettings({ ...base, GIT_PROXY_SERVER: "chopin:8787" })).toThrow(
		"GIT_PROXY_SERVER",
	);
	// An address with credentials, a query or a fragment, which a log line would repeat, is refused.
	for (
		let address of [
			"http://user:pass@chopin:8787",
			"http://chopin:8787/?token=x",
			"http://chopin:8787/#x",
			"ftp://chopin:8787",
		]
	) {
		expect(() => proxySettings({ ...base, GIT_PROXY_SERVER: address })).toThrow("GIT_PROXY_SERVER");
		expect(() => proxySettings({ ...base, GIT_PROXY_SIGNER: address })).toThrow("GIT_PROXY_SIGNER");
	}
	expect(proxySettings({ ...base, GIT_PROXY_SIGNER: "http://signer:8789" }).signer).toBe(
		"http://signer:8789",
	);
	expect(() => proxySettings({ ...base, APP_ORIGIN: "https://chopin.example/path" })).toThrow(
		"APP_ORIGIN",
	);
});

test("the proxy's first read of its keys says what to change when the server won't give them", async () => {
	let base = `http://127.0.0.1:${mainServer.port}`;
	expect((await readGitKeys(new InternalClient({ base, secret: SECRET }), base)).size).toBe(1);
	await expect(readGitKeys(new InternalClient({ base, secret: "x".repeat(48) }), base)).rejects
		.toThrow("GIT_PROXY_SECRET doesn't match the server's");
	// A server without the git proxy turned on has no such route.
	let plain = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(null, { status: 404 }),
	});
	try {
		let at = `http://127.0.0.1:${plain.port}`;
		await expect(readGitKeys(new InternalClient({ base: at, secret: SECRET }), at)).rejects.toThrow(
			"doesn't serve the git proxy's routes. Set GIT_PROXY_SECRET on the server",
		);
	} finally {
		void plain.stop(true);
	}
	// Nothing listens there.
	let gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	let at = `http://127.0.0.1:${gone.port}`;
	await gone.stop(true);
	await expect(readGitKeys(new InternalClient({ base: at, secret: SECRET }), at)).rejects.toThrow(
		`can't reach Chopin's server at ${at} (GIT_PROXY_SERVER)`,
	);
	// What it says repeats only the address's scheme, host and port, and no error's own words.
	let given = `http://user:sekret@${new URL(at).host}/base?token=sekret`;
	let said = await readGitKeys(new InternalClient({ base: given, secret: SECRET }), given).then(
		() => "",
		(error: Error) => error.message,
	);
	expect(said).toStartWith(`can't reach Chopin's server at ${at} (GIT_PROXY_SERVER): `);
	expect(said).not.toContain("sekret");
});

test("a key whose ID doesn't match it is refused", () => {
	let [key] = tokens.publicKeys("git");
	expect(publicKeysOf({ keys: [key] }).size).toBe(1);
	expect(() => publicKeysOf({ keys: [{ ...key!, id: "0000000000000000" }] })).toThrow(
		"doesn't match",
	);
	expect(() => publicKeysOf({})).toThrow();
});

test("proxyServeOptions lets requests above Bun's 128 MiB default reach the proxy handler", async () => {
	let seenLength: string | null = null;
	let server = Bun.serve(
		proxyServeOptions({ host: "127.0.0.1", port: 0 }, async request => {
			seenLength = request.headers.get("content-length");
			return new Response("handler-reached", { status: 413 });
		}),
	);
	try {
		let aboveDefault = 128 * 1024 * 1024 + 1;
		let reply = await new Promise<string>((resolve, reject) => {
			let chunks = "";
			void Bun.connect({
				hostname: "127.0.0.1",
				port: server.port!,
				socket: {
					open(sock) {
						sock.write(
							`POST /git/octo-org/score/git-receive-pack HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${aboveDefault}\r\nConnection: close\r\n\r\n`,
						);
					},
					data(sock, data) {
						chunks += new TextDecoder().decode(data);
						if (chunks.includes("handler-reached")) {
							sock.end();
							resolve(chunks);
						}
					},
					close() {
						resolve(chunks);
					},
					error(_sock, err) {
						reject(err);
					},
				},
			});
		});
		expect(seenLength as string | null).toBe(String(aboveDefault));
		expect(reply).toContain("handler-reached");
	} finally {
		await server.stop(true);
	}
});
