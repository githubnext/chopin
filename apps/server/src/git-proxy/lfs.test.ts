import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { MachineError } from "../auth/machines";
import { gitAccess, type GitAccessSources } from "../experiments/git-access";
import { registerGitProxyRoutes } from "../experiments/git-routes";
import { McpTokens } from "../experiments/mcp-token";
import { Router } from "../http/router";
import type { StoredMachine } from "../storage/model";
import { RemoteGitAccess } from "./access";
import { type FakeGitHub, fakeGitHub } from "./fake-github.test-fixtures";
import { ProxyInstallationTokens } from "./installation-tokens";
import { InternalClient } from "./internal";
import { createLfsBatchHandler } from "./lfs";
import { publicKeysOf } from "./main";
import { createGitProxy } from "./server";
import { GitHubUpstream } from "./upstream";

const ORIGIN = "https://chopin.example";
const SECRET = "s".repeat(48);
const TOKEN_HASH = new Uint8Array(32).fill(3);
const REPO_ID = "R_kgDOscore";
const REPO_NAME = "octo-org/score";
const OID_1 = "a".repeat(64);

describe("git proxy LFS batch endpoint", () => {
	let github: FakeGitHub;
	let mainServer: ReturnType<typeof Bun.serve>;
	let proxyServer: ReturnType<typeof Bun.serve>;
	let tokens = new McpTokens(new Uint8Array(32).fill(5), ORIGIN);
	let mintedPermissions: string[] = [];
	let launchLive = true;
	let lfsResponse: { status: number; body: unknown; headers?: Record<string, string> } = {
		status: 200,
		body: {
			transfer: "basic",
			objects: [
				{
					oid: OID_1,
					size: 123,
					actions: { download: { href: "https://objects.github.test/a", expires_in: 3600 } },
				},
			],
		},
	};
	let seenLfsRequests: Array<{ headers: Record<string, string>; body: unknown }> = [];
	let onUpstreamLfs: ((headers: Record<string, string>) => Response | undefined | void) | undefined;

	function mintToken(): string {
		return tokens.mint(
			{
				kind: "run",
				runId: "R_lfs",
				machineId: "M_1",
				documentId: "D_1",
				userId: "U_alice",
				expiresAt: Date.now() + 900_000,
				machineToken: Buffer.from(TOKEN_HASH).toString("base64url"),
			},
			"git",
		);
	}

	beforeAll(async () => {
		github = fakeGitHub();
		github.repository(REPO_ID, REPO_NAME, 1);
		github.intercept = async (request, url) => {
			if (
				request.method === "POST" && url.pathname === `/${REPO_NAME}.git/info/lfs/objects/batch`
			) {
				let headers: Record<string, string> = {};
				request.headers.forEach((v, k) => {
					headers[k] = v;
				});
				let body = await request.json();
				seenLfsRequests.push({ headers, body });
				let custom = onUpstreamLfs?.(headers);
				if (custom) return custom;
				return Response.json(lfsResponse.body, {
					status: lfsResponse.status,
					headers: {
						"content-type": "application/vnd.git-lfs+json",
						...lfsResponse.headers,
					},
				});
			}
			return undefined;
		};

		let sources: GitAccessSources = {
			tokens,
			now: () => Date.now(),
			machines: {
				async current(id) {
					if (id !== "M_1") throw new MachineError("machine-revoked");
					return { id, tokenHash: TOKEN_HASH, tokenIssuedAt: new Date() } as StoredMachine;
				},
			},
			machineMay: async () => true,
			plannerCredential: async () => undefined,
			run: async () =>
				launchLive
					? { kind: "spike", starter: "U_alice", documentId: "D_1", machineId: "M_1" }
					: undefined,
			channel: async () => ({
				repositoryId: REPO_ID,
				repositoryOwner: "octo-org",
				repositoryName: "score",
			}),
			user: async id => ({ id, login: "alice" }),
			admitted: async () => "admitted",
			role: async () => "push",
		};

		let router = new Router();
		registerGitProxyRoutes(router, {
			secret: SECRET,
			keys: () => tokens.publicKeys("git"),
			access: tok => gitAccess(sources, tok),
			installations: {
				async mint(req) {
					mintedPermissions.push(req.permissions.contents ?? "none");
					return { token: github.token, expiresAt: Date.now() + 3_600_000 };
				},
			},
		});
		mainServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async request => (await router.handle(request)) ?? new Response("no", { status: 404 }),
		});
		let client = new InternalClient({
			base: `http://127.0.0.1:${mainServer.port}`,
			secret: SECRET,
		});
		let keys = publicKeysOf((await client.get("/api/internal/git/keys")).body);
		let access = new RemoteGitAccess(client);
		let proxyTokens = new ProxyInstallationTokens(client);
		let upstream = new GitHubUpstream({ gitBase: github.origin, apiBase: github.origin });
		let proxy = createGitProxy({
			origin: ORIGIN,
			keys: () => keys,
			access,
			tokens: proxyTokens,
			upstream,
			lfs: {
				batch: createLfsBatchHandler({
					access,
					tokens: proxyTokens,
					upstream,
					maxBodyBytes: 4096,
					log: () => {},
				}),
			},
			log: () => {},
		});
		proxyServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: req => proxy.fetch(req),
		});
	});

	afterAll(() => {
		void proxyServer.stop(true);
		void mainServer.stop(true);
		github.stop();
	});

	async function postBatch(
		body: unknown,
		options: { path?: string; contentType?: string; extraHeaders?: Record<string, string> } = {},
	) {
		let raw = typeof body === "string" ? body : JSON.stringify(body);
		return await fetch(
			`http://127.0.0.1:${proxyServer.port}${
				options.path ?? `/git/${REPO_NAME}.git/info/lfs/objects/batch`
			}`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${mintToken()}`,
					"content-type": options.contentType ?? "application/vnd.git-lfs+json",
					...options.extraHeaders,
				},
				body: raw,
			},
		);
	}

	it("forwards sanitized operation=download with a read-only installation token and never forwards client auth or cookies", async () => {
		seenLfsRequests.length = 0;
		mintedPermissions.length = 0;
		let res = await postBatch(
			{
				operation: "download",
				transfers: ["basic"],
				ref: { name: "refs/heads/main" },
				objects: [{ oid: OID_1, size: 123 }],
				unexpectedClientField: "should-be-stripped",
			},
			{ extraHeaders: { cookie: "secret=1" } },
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/vnd.git-lfs+json");
		expect(await res.json()).toEqual(lfsResponse.body);
		expect(mintedPermissions).toEqual(["read"]);
		expect(seenLfsRequests).toHaveLength(1);
		expect(seenLfsRequests[0]!.body).toEqual({
			operation: "download",
			transfers: ["basic"],
			ref: { name: "refs/heads/main" },
			objects: [{ oid: OID_1, size: 123 }],
		});
		expect(seenLfsRequests[0]!.headers.cookie).toBeUndefined();
		expect(seenLfsRequests[0]!.headers.authorization).toStartWith("Basic ");
	});

	it("refuses operation=upload and unknown operations with 403 before reaching GitHub", async () => {
		seenLfsRequests.length = 0;
		for (let op of ["upload", "verify", "delete"]) {
			let res = await postBatch({
				operation: op,
				objects: [{ oid: OID_1, size: 123 }],
			});
			expect(res.status, op).toBe(403);
			expect(res.headers.get("content-type")).toContain("application/vnd.git-lfs+json");
			let json = (await res.json()) as { message: string };
			expect(json.message).toContain("LFS downloads only");
		}
		expect(seenLfsRequests).toHaveLength(0);
	});

	it("refuses bad content-type (415), invalid JSON/objects (400), oversized bodies (413), wrong repo (404), and upstream 503 with Retry-After", async () => {
		seenLfsRequests.length = 0;
		expect(
			(await postBatch({ operation: "download", objects: [] }, { contentType: "text/plain" }))
				.status,
		)
			.toBe(415);
		expect((await postBatch("not json")).status).toBe(400);
		expect((await postBatch({ operation: "download", objects: [{ oid: "bad", size: 1 }] })).status)
			.toBe(400);
		expect(
			(await postBatch({
				operation: "download",
				objects: Array.from({ length: 100 }, () => ({ oid: OID_1, size: 1 })),
			})).status,
		).toBe(413);
		expect(
			(await postBatch(
				{ operation: "download", objects: [{ oid: OID_1, size: 1 }] },
				{ path: "/git/octo-org/other.git/info/lfs/objects/batch" },
			)).status,
		).toBe(404);
		expect(seenLfsRequests).toHaveLength(0);

		// Upstream 503 propagates 503 with Retry-After.
		let previous = lfsResponse;
		lfsResponse = { status: 503, body: { message: "busy" }, headers: { "retry-after": "12" } };
		let busy = await postBatch({ operation: "download", objects: [{ oid: OID_1, size: 1 }] });
		expect(busy.status).toBe(503);
		expect(busy.headers.get("retry-after")).toBe("12");
		lfsResponse = previous;
	});

	it("withholds LFS download grants when launch access ends while GitHub's reply is in flight", async () => {
		seenLfsRequests.length = 0;
		launchLive = true;
		onUpstreamLfs = () => {
			launchLive = false;
		};
		try {
			let res = await postBatch({
				operation: "download",
				transfers: ["basic"],
				objects: [{ oid: OID_1, size: 123 }],
			});
			expect(seenLfsRequests).toHaveLength(1);
			expect(res.status).toBe(403);
			let text = await res.text();
			expect(text).not.toContain("objects.github.test");
			expect(text).toContain("no longer runs");
		} finally {
			onUpstreamLfs = undefined;
			launchLive = true;
		}
	});

	it("refuses with 502 if GitHub's LFS answer echoes the installation token in body, query encoding, or actions.*.header.Authorization", async () => {
		for (
			let mode of [
				"echo-basic-auth",
				"echo-bearer",
				"plaintext-href",
				"base64-token-href",
				"base64url-token-href",
				"base64-token-with-bare-percent",
				"adjacent-invalid-utf8-percent",
			] as const
		) {
			let b64 = Buffer.from(github.token).toString("base64");
			let b64url = Buffer.from(github.token).toString("base64url");
			let hexEncodedToken = [...Buffer.from(github.token, "utf8")]
				.map(byte => `%${byte.toString(16).padStart(2, "0")}`)
				.join("");
			onUpstreamLfs = headers =>
				Response.json(
					{
						transfer: "basic",
						...(mode === "base64-token-with-bare-percent" ? { note: "100% %ZZ unrelated" } : {}),
						objects: [
							{
								oid: OID_1,
								size: 123,
								actions: {
									download: {
										href: mode === "plaintext-href"
											? `https://objects.github.test/a?t=${github.token}`
											: mode === "base64-token-href"
													|| mode === "base64-token-with-bare-percent"
											? `https://objects.github.test/a?t=${encodeURIComponent(b64)}`
											: mode === "adjacent-invalid-utf8-percent"
											? `https://objects.github.test/a?t=%FF${hexEncodedToken}`
											: mode === "base64url-token-href"
											? `https://objects.github.test/a?t=${b64url}`
											: "https://objects.github.test/a",
										...(mode === "echo-basic-auth"
											? { header: { Authorization: headers.authorization } }
											: mode === "echo-bearer"
											? { header: { authorization: `Bearer ${github.token}` } }
											: {}),
									},
								},
							},
						],
					},
					{
						status: 200,
						headers: { "content-type": "application/vnd.git-lfs+json" },
					},
				);
			try {
				let res = await postBatch({
					operation: "download",
					transfers: ["basic"],
					objects: [{ oid: OID_1, size: 123 }],
				});
				expect(res.status, mode).toBe(502);
				let text = await res.text();
				expect(text, mode).not.toContain(github.token);
				expect(text, mode).not.toContain("objects.github.test");
			} finally {
				onUpstreamLfs = undefined;
			}
		}
	});
});
