import { describe, expect, it, spyOn } from "bun:test";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import { SQL } from "bun";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";
import { parse } from "parse5";

import type { DefaultTreeAdapterTypes } from "parse5";

import { registerAuthRoutes } from "../auth/routes";
import { Router } from "../http/router";
import { registerMcpRoutes } from "../mcp/routes";
import { decrypted, imported } from "../auth/session";
import { MemoryStorage } from "../storage/memory/adapter";
import { PostgresStorage } from "../storage/postgres/adapter";
import { AdmissionDenied } from "../auth/admission";
import { GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { OAUTH_GRANT_IDLE_MS, OAUTH_GRANT_MAX_MS } from "../storage/model";
import { CODE_MS, codeHash, DEVICE_GRANT, OAuthTokens, REFRESH_GRACE_MS } from "./tokens";
import {
	AI_LAUNCH_CREDENTIAL_TYPE,
	MACHINE_TOKEN_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "./exchange";
import type { ExchangeAnswer, ExchangeAsked } from "./exchange";

import type { JWK } from "jose";
import type { AuthConfig } from "../auth/config";
import type { DocumentFetching } from "./client-document";
import type { StorageAdapter } from "../storage/port";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";

/** Hidden `<input>` fields from an HTML form, decoded once by the HTML5 parser. */
function hiddenFormFields(html: string): Record<string, string> {
	let fields: Record<string, string> = {};
	let visit = (node: DefaultTreeAdapterTypes.Node) => {
		if ("tagName" in node && node.tagName === "input") {
			let type = node.attrs.find(attr => attr.name === "type")?.value.toLowerCase();
			let name = node.attrs.find(attr => attr.name === "name")?.value;
			if (type === "hidden" && name) {
				Object.defineProperty(fields, name, {
					value: node.attrs.find(attr => attr.name === "value")?.value ?? "",
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		if ("childNodes" in node) {
			for (let child of node.childNodes) visit(child);
		}
	};
	visit(parse(html));
	return fields;
}

const ORIGIN = "https://chopin.test";
const RESOURCE = `${ORIGIN}/mcp`;
const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const REDIRECT = "http://127.0.0.1/callback";
const CONFIG: AuthConfig = {
	origin: ORIGIN,
	appSlug: "chopin-test",
	clientId: "client-id",
	clientSecret: "client-secret",
	encryptionKey: new Uint8Array(32).fill(9),
};
const VERIFIER = "verifier-verifier-verifier-verifier-verifier-0123";

type ProofKey = { privateKey: CryptoKey; jwk: JWK; alg: string };

async function proofKey(alg: "ES256" | "Ed25519" | "EdDSA" = "ES256"): Promise<ProofKey> {
	let { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
	return { privateKey, jwk: await exportJWK(publicKey), alg };
}

/** A DPoP proof for a token request at `now`, signed by `key`; `claims` and `header` override. */
async function proof(
	key: ProofKey,
	now: Date,
	claims: Record<string, unknown> = {},
	header: Record<string, unknown> = {},
): Promise<string> {
	return new SignJWT({
		jti: crypto.randomUUID(),
		htm: "POST",
		htu: `${ORIGIN}/oauth/token`,
		iat: Math.floor(now.getTime() / 1_000),
		...claims,
	})
		.setProtectedHeader({ alg: key.alg, typ: "dpop+jwt", jwk: key.jwk, ...header })
		.sign(key.privateKey);
}

async function challengeOf(verifier: string): Promise<string> {
	let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return Buffer.from(digest).toString("base64url");
}

/** GitHub as Chopin sees it: whoever `account` names signs in, and every header it was sent. */
class FakeGitHub implements GitHub {
	account: GitHubUser = { id: "U_alice", login: "alice", avatarUrl: "" };
	/** Every token Chopin sent GitHub. */
	seen: string[] = [];
	#issued = 0;

	authorize(input: Parameters<GitHub["authorize"]>[0]): string {
		let url = new URL("https://github.test/authorize");
		url.searchParams.set("state", input.state);
		return url.href;
	}
	async exchange(): Promise<GitHubTokenGrant> {
		this.#issued++;
		return {
			accessToken: `ghu_${this.account.login}_${this.#issued}`,
			accessExpiresIn: 28_800,
			refreshToken: `ghr_${this.account.login}_${this.#issued}`,
			refreshExpiresIn: 15_897_600,
		};
	}
	async refresh(): Promise<GitHubTokenGrant> {
		return this.exchange();
	}
	/** While set, every question about an account fails as GitHub being down does. */
	down = false;

	async user(token: string): Promise<GitHubUser> {
		this.seen.push(token);
		if (this.down) throw new GitHubError("GitHub is unavailable", 503);
		let login = token.split("_")[1];
		return login === "bob"
			? { id: "U_bob", login: "bob", avatarUrl: "" }
			: this.account.login === login
			? this.account
			: { id: `U_${login}`, login: login!, avatarUrl: "" };
	}
	async organizationMembership() {
		return undefined;
	}
	async teamMembership() {
		return undefined;
	}
	async repositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}
	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}
	async installationRepositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}
	async repository(token: string, owner: string, name: string): Promise<Repository> {
		this.seen.push(token);
		return {
			id: "R_score",
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: true, admin: false },
		};
	}
	async repositoryAccess(): Promise<Repository | undefined> {
		return undefined;
	}
	invalidate(): void {}
}

function cookies(response: Response): string[] {
	return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
		.map(cookie => cookie.split(";", 1)[0]!);
}

function form(values: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
		body: new URLSearchParams(values).toString(),
	};
}

function setup<Storage extends MemoryStorage | PostgresStorage = MemoryStorage>(
	config: AuthConfig = CONFIG,
	documents?: DocumentFetching,
	storage: Storage = new MemoryStorage() as Storage,
	start = new Date("2026-09-01T09:00:00.000Z"),
	/** How long OAuth waits on storage before it answers 503; the server's own by default. */
	deadlineMs?: number,
) {
	let now = start;
	let github = new FakeGitHub();
	let router = new Router();
	let lease = { writing: true };
	let auth = registerAuthRoutes(router, {
		config,
		storage,
		github,
		clock: () => now,
		writer: () => lease.writing,
		...(documents ? { clientDocuments: documents } : {}),
		...(deadlineMs ? { oauthStorageDeadlineMs: deadlineMs } : {}),
	});
	registerMcpRoutes(router, auth);
	let handle = async (path: string, init: RequestInit = {}) =>
		(await router.handle(new Request(new URL(path, ORIGIN), init)))!;
	let clock = {
		get now() {
			return now;
		},
		advance(ms: number) {
			now = new Date(now.getTime() + ms);
		},
	};

	async function register(redirect = REDIRECT): Promise<string> {
		let response = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "Atomic", redirect_uris: [redirect] }),
		});
		expect(response.status).toBe(201);
		return ((await response.json()) as { client_id: string }).client_id;
	}

	function authorizePath(clientId: string, values: Record<string, string> = {}, challenge = "") {
		let url = new URL("/oauth/authorize", ORIGIN);
		for (
			let [name, value] of Object.entries({
				response_type: "code",
				client_id: clientId,
				redirect_uri: "http://127.0.0.1:43123/callback",
				code_challenge: challenge,
				code_challenge_method: "S256",
				resource: RESOURCE,
				scope: "documents:read documents:write",
				state: "client-state",
				...values,
			})
		) url.searchParams.set(name, value);
		return url.pathname + url.search;
	}

	/** Signs in through GitHub as `github.account`, coming back to `path` with a fresh login. */
	/**
	 * Signs in through GitHub as `github.account` from `path`: the login the browser holds after it,
	 * the cookie keeping the request meanwhile, and where GitHub's answer sends the browser.
	 */
	async function signIn(
		path: string,
		cookie = "",
	): Promise<{ cookie: string; resume: string; response: Response }> {
		let started = await handle(path, { headers: { cookie } });
		expect(started.status).toBe(302);
		let state = new URL(started.headers.get("location")!).searchParams.get("state")!;
		let attempt = cookies(started).find(value => value.startsWith("__Host-chopin_oauth_state="))!;
		let resume = cookies(started).find(value => value.startsWith("__Host-chopin_oauth_resume="))!;
		let back = await handle(`/auth/github/callback?code=code&state=${state}`, {
			headers: { cookie: attempt },
		});
		let session = cookies(back).find(value => value.startsWith("__Host-chopin_session="));
		return { cookie: session ?? cookie, resume, response: back };
	}

	/** The consent page's form, as the browser would submit it. */
	async function consent(path: string, cookie: string): Promise<Record<string, string>> {
		let page = await handle(path, { headers: { cookie } });
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		return hiddenFormFields(await page.text());
	}

	/** A person approves `clientId` and the app redeems the code: its tokens. */
	async function connect(
		clientId: string,
		scope = "documents:read documents:write",
		headers: Record<string, string> = {},
	) {
		let challenge = await challengeOf(VERIFIER);
		let path = authorizePath(clientId, { scope }, challenge);
		let { cookie, resume, response } = await signIn(path);
		let returned = response.headers.get("location")!;
		expect(returned).toStartWith("/oauth/authorize?resume=");
		let fields = await consent(returned, `${cookie}; ${resume}`);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(approved.status).toBe(303);
		let back = new URL(approved.headers.get("location")!);
		expect(back.origin + back.pathname).toBe("http://127.0.0.1:43123/callback");
		expect(back.searchParams.get("iss")).toBe(ORIGIN);
		expect(back.searchParams.get("state")).toBe("client-state");
		let code = back.searchParams.get("code")!;
		let token = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
				resource: RESOURCE,
			}, headers),
		);
		expect(token.status).toBe(200);
		let tokens = (await token.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
			token_type: string;
			expires_in: number;
		};
		return { ...tokens, cookie, code };
	}

	async function mcp(token: string, body: unknown): Promise<Response> {
		return handle("/mcp", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function refresh(
		clientId: string,
		refreshToken: string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: refreshToken,
			}, headers),
		);
	}

	return {
		auth,
		storage,
		github,
		lease,
		router,
		handle,
		clock,
		register,
		authorizePath,
		signIn,
		consent,
		connect,
		mcp,
		refresh,
	};
}

/** An answer's status and how long it says to wait before asking again. */
function held(answer: Response) {
	return { status: answer.status, retryAfter: answer.headers.get("retry-after") };
}

/**
 * Takes PostgreSQL away from the `at`-th call a request makes to the stores OAuth reads (1 is the
 * first from now on) until `restore`: that call and every later one fail as an unreachable
 * database's do. Counts the calls either way, so `outage(storage)` counts those a request makes when
 * nothing fails. A store's own calls to another store are one statement in PostgreSQL, so they pass.
 */
function outage(storage: MemoryStorage, at = Infinity) {
	let calls = 0;
	let names = ["oauth", "githubRefusals", "sessions", "users"] as const;
	let held = storage as unknown as Record<string, object>;
	let real = names.map(name => held[name]!);
	names.forEach((name, index) => {
		let store = real[index]!;
		held[name] = new Proxy(store, {
			get(target, property) {
				let value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) =>
					++calls >= at
						? Promise.reject(new StorageError("unavailable", "cannot reach PostgreSQL"))
						: value.apply(target, args);
			},
		});
	});
	return {
		get calls() {
			return calls;
		},
		restore: () => names.forEach((name, index) => (held[name] = real[index]!)),
	};
}

/**
 * PostgreSQL stops answering from the `at`-th call a request makes to the stores OAuth reads (1 is
 * the first from now on): that call, and any later one, waits until `answer`, and then is made, so
 * a write lands after the request has answered, as one on a connection that hung does.
 */
function hang(storage: MemoryStorage, at: number) {
	let calls = 0;
	let answered = Promise.withResolvers<void>();
	let names = ["oauth", "githubRefusals", "sessions", "users"] as const;
	let held = storage as unknown as Record<string, object>;
	let real = names.map(name => held[name]!);
	let late: Promise<unknown>[] = [];
	names.forEach((name, index) => {
		let store = real[index]!;
		held[name] = new Proxy(store, {
			get(target, property) {
				let value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (++calls < at) return value.apply(target, args);
					let made = answered.promise.then(() => value.apply(target, args));
					late.push(made.catch(() => {}));
					return made;
				};
			},
		});
	});
	return {
		/** PostgreSQL answers again: what hung is made now, and storage is as before. */
		async answer() {
			names.forEach((name, index) => (held[name] = real[index]!));
			answered.resolve();
			await Promise.all(late);
		},
	};
}

/** How long OAuth waits on a storage that hangs, in these tests. */
const DEADLINE_MS = 20;

const LIST = {
	jsonrpc: "2.0",
	id: 1,
	method: "tools/call",
	params: { name: "list_documents", arguments: { repository: "octo-org/score" } },
};
const INVOKE = {
	jsonrpc: "2.0",
	id: 2,
	method: "tools/call",
	params: { name: "invoke_planner", arguments: { id: "doc", instruction: "go" } },
};

describe("Chopin's OAuth authorization server for /mcp", () => {
	it("describes /mcp and its authorization server at the well-known addresses", async () => {
		let { handle } = setup();
		for (
			let path of [
				"/.well-known/oauth-protected-resource/mcp",
				"/.well-known/oauth-protected-resource",
			]
		) {
			let response = await handle(path);
			expect(response.headers.get("access-control-allow-origin")).toBe("*");
			expect(await response.json()).toEqual({
				resource: "https://chopin.test/mcp",
				authorization_servers: ["https://chopin.test"],
				scopes_supported: ["documents:read", "documents:write"],
				bearer_methods_supported: ["header"],
				resource_name: "Chopin",
			});
		}
		let server = await (await handle("/.well-known/oauth-authorization-server")).json();
		expect(server).toMatchObject({
			issuer: "https://chopin.test",
			authorization_endpoint: "https://chopin.test/oauth/authorize",
			token_endpoint: "https://chopin.test/oauth/token",
			registration_endpoint: "https://chopin.test/oauth/register",
			revocation_endpoint: "https://chopin.test/oauth/revoke",
			device_authorization_endpoint: "https://chopin.test/oauth/device_authorization",
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
			authorization_response_iss_parameter_supported: true,
			client_id_metadata_document_supported: true,
			dpop_signing_alg_values_supported: ["ES256", "Ed25519", "EdDSA"],
			scopes_supported: [
				"documents:read",
				"documents:write",
				"work:start",
				"planner:attach",
				"offline_access",
			],
		});
	});

	it("challenges a request with no token with where to sign in and the scopes to ask for", async () => {
		let { handle } = setup();
		let response = await handle("/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(LIST),
		});
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe(
			`Bearer realm="${ORIGIN}", resource_metadata="${METADATA}", scope="documents:read documents:write"`,
		);
	});

	it("registers loopback and HTTPS redirects only", async () => {
		let { handle } = setup();
		for (
			let [uri, status] of [
				["http://127.0.0.1/callback", 201],
				["http://[::1]:9000/cb", 201],
				["http://localhost:8080/callback", 201],
				["https://app.example/callback", 201],
				["http://app.example/callback", 400],
				["https://app.example/callback#fragment", 400],
				["custom-scheme:/callback", 400],
			] as const
		) {
			let response = await handle("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					redirect_uris: [uri],
					token_endpoint_auth_method: "client_secret_basic",
				}),
			});
			expect([uri, response.status]).toEqual([uri, status]);
			if (status === 201) {
				expect(await response.json()).toMatchObject({
					redirect_uris: [uri],
					token_endpoint_auth_method: "none",
					grant_types: ["authorization_code", "refresh_token"],
				});
			}
		}
	});

	it("connects an app after a fresh GitHub sign-in and consent, and its token reaches /mcp", async () => {
		let { register, connect, mcp, github } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		expect(tokens.token_type).toBe("Bearer");
		expect(tokens.expires_in).toBe(3_600);
		expect(tokens.scope).toBe("documents:read documents:write");
		expect(tokens.access_token).toStartWith("chopin_at_");
		expect(tokens.refresh_token).toStartWith("chopin_rt_");

		let listed = await mcp(tokens.access_token, LIST);
		expect(listed.status).toBe(200);
		expect(await listed.json()).toMatchObject({ result: { content: [{ type: "text" }] } });
		// Chopin's GitHub reads for the person use their own login's token, never the app's bearer.
		expect(github.seen).not.toContain(tokens.access_token);
		expect(github.seen.at(-1)).toStartWith("ghu_alice_");
	});

	it("refuses a tool the token's scopes don't cover, naming the scope to ask for", async () => {
		let { register, connect, mcp } = setup();
		let tokens = await connect(await register());
		let refused = await mcp(tokens.access_token, INVOKE);
		expect(refused.status).toBe(403);
		expect(refused.headers.get("www-authenticate")).toStartWith(
			`Bearer realm="${ORIGIN}", resource_metadata="${METADATA}", error="insufficient_scope", scope="work:start"`,
		);
		expect(await refused.json()).toEqual({
			error: "insufficient_scope",
			error_description:
				"This call needs the scopes work:start, which this app's sign-in doesn't all hold.",
		});
	});

	it("answers a body that isn't one call, or a tool call without its params, as any MCP request, whatever the token's scopes", async () => {
		let { register, connect, handle } = setup();
		let tokens = await connect(await register());
		let post = (body: string) =>
			handle("/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${tokens.access_token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body,
			});
		let notOne = await post('"hello"');
		expect([notOne.status, await notOne.json()]).toEqual([200, {
			jsonrpc: "2.0",
			id: null,
			error: { code: -32600, message: "invalid request" },
		}]);
		let noParams = await post(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call" }));
		expect([noParams.status, await noParams.json()]).toEqual([200, {
			jsonrpc: "2.0",
			id: 4,
			error: { code: -32602, message: "invalid tool arguments" },
		}]);
	});

	it("sends a person whose sign-in is older than ten minutes through GitHub again", async () => {
		let { register, signIn, consent, authorizePath, handle, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		expect(Object.keys(await consent(path, cookie))).toContain("consent");
		clock.advance(11 * 60_000);
		let again = await handle(path, { headers: { cookie } });
		expect(again.status).toBe(302);
		expect(again.headers.get("location")).toStartWith("https://github.test/authorize");
	});

	it("takes a sign-in made just now as fresh, and one 11 minutes old as not, though this process's clock is 11 minutes off the database's", async () => {
		for (let skew of [-11 * 60_000, 11 * 60_000]) {
			let storage = new MemoryStorage();
			// The database's clock, `skew` off this process's.
			let processClock: { now: Date } | undefined;
			let adapter: StorageAdapter = storage;
			adapter.now = async () => new Date((processClock?.now ?? new Date()).getTime() + skew);
			let { register, signIn, consent, authorizePath, handle, clock } = setup(
				CONFIG,
				undefined,
				storage,
			);
			processClock = clock;
			let clientId = await register();
			let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
			let { cookie } = await signIn(path);
			expect({ skew, fields: Object.keys(await consent(path, cookie)) }).toMatchObject({
				skew,
				fields: expect.arrayContaining(["consent"]),
			});
			clock.advance(11 * 60_000);
			let again = await handle(path, { headers: { cookie } });
			expect({ skew, status: again.status }).toEqual({ skew, status: 302 });
			expect(again.headers.get("location")).toStartWith("https://github.test/authorize");
		}
	});

	it("refuses consent when GitHub returns another account than the person signed in", async () => {
		let { register, signIn, authorizePath, github, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let first = await signIn(path);
		clock.advance(11 * 60_000);
		github.account = { id: "U_mallory", login: "mallory", avatarUrl: "" };
		let { response, cookie } = await signIn(path, first.cookie);
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("You signed in to GitHub as mallory");
		// Nobody was signed in by it: the browser keeps its own login.
		expect(cookie).toBe(first.cookie);
	});

	it("never redirects for an unknown client or an unregistered redirect", async () => {
		let { register, handle, authorizePath } = setup();
		let clientId = await register();
		for (
			let path of [
				authorizePath("unknown-client"),
				authorizePath(clientId, { redirect_uri: "https://evil.example/callback" }),
				authorizePath(clientId, { redirect_uri: "http://127.0.0.1:43123/other" }),
				authorizePath(clientId, { redirect_uri: "http://localhost:43123/callback" }),
			]
		) {
			let response = await handle(path);
			expect(response.status).toBe(400);
			expect(response.headers.get("location")).toBeNull();
		}
	});

	it("answers bad requests at the redirect, always naming the issuer", async () => {
		let { register, handle, authorizePath } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		for (
			let [values, error] of [
				[{ resource: "https://chopin.test/other" }, "invalid_target"],
				[{ code_challenge_method: "plain" }, "invalid_request"],
				[{ response_type: "token" }, "unsupported_response_type"],
			] as [Record<string, string>, string][]
		) {
			let response = await handle(authorizePath(clientId, values, challenge));
			expect(response.status).toBe(303);
			let back = new URL(response.headers.get("location")!);
			expect(back.searchParams.get("error")).toBe(error);
			expect(back.searchParams.get("iss")).toBe(ORIGIN);
			expect(back.searchParams.get("state")).toBe("client-state");
		}
	});

	it("refuses an approval from another origin, or whose request changed after consent", async () => {
		let { register, signIn, consent, authorizePath, handle, storage } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let foreign = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: "https://evil.example" }),
		);
		expect(foreign.status).toBe(403);
		let widened = await handle(
			"/oauth/authorize",
			form({ ...fields, scope: "documents:read documents:write work:start", decision: "approve" }, {
				cookie,
				origin: ORIGIN,
			}),
		);
		expect(widened.status).toBe(403);
		expect(widened.headers.get("location")).toBeNull();
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("redeems a code once, with its verifier, redirect and resource", async () => {
		let { register, connect, handle, mcp } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let again = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code: tokens.code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
			}),
		);
		expect(again.status).toBe(400);
		expect(await again.json()).toMatchObject({ error: "invalid_grant" });
		// The second redemption ended the grant, so the first answer's token stops working too.
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
	});

	it("refuses a code with the wrong verifier, redirect, resource or client, or once a minute passed", async () => {
		let { register, signIn, consent, authorizePath, handle, clock } = setup();
		let clientId = await register();
		let other = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let base = {
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			code_verifier: VERIFIER,
			redirect_uri: "http://127.0.0.1:43123/callback",
		};
		for (
			let [changed, error] of [
				[{ code_verifier: `${VERIFIER}x` }, "invalid_grant"],
				[{ redirect_uri: "http://127.0.0.1:43124/callback" }, "invalid_grant"],
				[{ resource: "https://chopin.test/git" }, "invalid_target"],
				[{ client_id: other }, "invalid_grant"],
			] as [Record<string, string>, string][]
		) {
			let response = await handle("/oauth/token", form({ ...base, ...changed }));
			expect([changed, ((await response.json()) as { error: string }).error]).toEqual([
				changed,
				error,
			]);
		}
		clock.advance(61_000);
		let late = await handle("/oauth/token", form(base));
		expect(await late.json()).toMatchObject({ error: "invalid_grant" });
	});

	it("rotates refresh tokens, gives a lost answer's retry the same successor, and ends a grant on reuse", async () => {
		let { register, connect, refresh, mcp, clock } = setup();
		let clientId = await register();
		let first = await connect(clientId);

		let rotated = await refresh(clientId, first.refresh_token);
		expect(rotated.status).toBe(200);
		let second = (await rotated.json()) as { refresh_token: string; access_token: string };
		expect(second.refresh_token).not.toBe(first.refresh_token);

		// The answer was lost: the client sends the same token again within a minute.
		clock.advance(REFRESH_GRACE_MS - 1_000);
		let retried = (await (await refresh(clientId, first.refresh_token)).json()) as {
			refresh_token: string;
		};
		expect(retried.refresh_token).toBe(second.refresh_token);

		// Two refreshes at once with the same token both succeed, with one successor.
		let [a, b] = await Promise.all([
			refresh(clientId, second.refresh_token),
			refresh(clientId, second.refresh_token),
		]);
		let [third, alsoThird] = await Promise.all([a.json(), b.json()]) as { refresh_token: string }[];
		expect(third!.refresh_token).toBe(alsoThird!.refresh_token);

		// The oldest token comes back: it was stolen, or the client lost track. The grant ends.
		let reused = await refresh(clientId, first.refresh_token);
		expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
		expect((await refresh(clientId, third!.refresh_token)).status).toBe(400);
		expect((await mcp(second.access_token, LIST)).status).toBe(401);
	});

	it("ends a grant when its predecessor comes back more than a minute after rotating", async () => {
		let { register, connect, refresh, clock } = setup();
		let clientId = await register();
		let first = await connect(clientId);
		let second = (await (await refresh(clientId, first.refresh_token)).json()) as {
			refresh_token: string;
		};
		clock.advance(REFRESH_GRACE_MS + 1_000);
		expect(await (await refresh(clientId, first.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});
		expect(await (await refresh(clientId, second.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});
	});

	it("refuses a refresh by another client, or for another resource or more scopes", async () => {
		let { register, connect, handle } = setup();
		let clientId = await register();
		let other = await register();
		let tokens = await connect(clientId);
		for (
			let [values, error] of [
				[{ client_id: other }, "invalid_grant"],
				[{ resource: "https://chopin.test/git" }, "invalid_target"],
				[{ scope: "work:start" }, "invalid_scope"],
			] as [Record<string, string>, string][]
		) {
			let response = await handle(
				"/oauth/token",
				form({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: tokens.refresh_token,
					...values,
				}),
			);
			expect([values, ((await response.json()) as { error: string }).error]).toEqual([
				values,
				error,
			]);
		}
		let still = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
			}),
		);
		expect(still.status).toBe(200);
	});

	it("ends every token of a grant at once when the app revokes it", async () => {
		let { register, connect, handle, mcp, refresh } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let revoked = await handle(
			"/oauth/revoke",
			form({ client_id: clientId, token: tokens.refresh_token }),
		);
		expect(revoked.status).toBe(200);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
	});

	it("disconnects every app of a person GitHub says revoked the App, signed in again or not", async () => {
		let secret = "webhook-secret";
		let { register, connect, handle, mcp, refresh, clock } = setup({
			...CONFIG,
			webhookSecret: secret,
		});
		let clientId = await register();
		let first = await connect(clientId);
		let second = await connect(clientId);
		let body = JSON.stringify({
			action: "revoked",
			sender: { login: "alice", node_id: "U_alice" },
		});
		let delivered = await handle("/api/github/webhook", {
			method: "POST",
			headers: {
				"x-github-event": "github_app_authorization",
				"x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
				"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
			},
			body,
		});
		expect(delivered.status).toBe(200);
		// Signing in again authorizes the App anew, and brings back no app it disconnected.
		clock.advance(60_000);
		let again = await connect(clientId);
		expect((await mcp(again.access_token, LIST)).status).toBe(200);
		for (let tokens of [first, second]) {
			expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
			expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
		}
	});

	it("disconnects the apps a browser login approved when it signs out, and only those", async () => {
		let { register, connect, handle, mcp } = setup();
		let clientId = await register();
		let here = await connect(clientId);
		let elsewhere = await connect(clientId);
		let out = await handle("/auth/logout", {
			method: "POST",
			headers: { cookie: here.cookie, origin: ORIGIN },
		});
		expect(out.status).toBe(204);
		expect((await mcp(here.access_token, LIST)).status).toBe(401);
		expect((await mcp(elsewhere.access_token, LIST)).status).toBe(200);
	});

	it("refuses a token issued for another resource, or a forged one", async () => {
		let { register, connect, mcp } = setup();
		let tokens = await connect(await register());
		let payload = tokens.access_token.slice("chopin_at_".length, -44);
		let signature = tokens.access_token.slice(-43);
		let claims = JSON.parse(Buffer.from(payload, "base64url").toString());
		let moved = Buffer.from(JSON.stringify({ ...claims, aud: `${ORIGIN}/git` })).toString(
			"base64url",
		);
		// One character of the MAC changed, always to another canonical spelling: changing its last two
		// to "AA" left it as it was whenever the MAC already ended so.
		let altered = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
		for (let forged of [`chopin_at_${moved}_${signature}`, `chopin_at_${payload}_${altered}`]) {
			let response = await mcp(forged, LIST);
			expect(response.status).toBe(401);
			expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
			expect(response.headers.get("www-authenticate")).not.toContain(forged.slice(10, 30));
		}
	});

	it("refuses a person's GitHub token at /mcp once GITHUB_BEARER is deny", async () => {
		let { mcp } = setup({ ...CONFIG, refuseGitHubBearer: true });
		expect((await mcp("ghu_alice_1", LIST)).status).toBe(401);
		let allowed = setup();
		expect((await allowed.mcp("ghu_alice_1", LIST)).status).toBe(200);
	});

	it("disconnects a login's apps even when its sign-out has to be asked again", async () => {
		let { register, connect, handle, mcp, lease } = setup();
		let tokens = await connect(await register());
		lease.writing = false;
		let refused = await handle("/auth/logout", {
			method: "POST",
			headers: { cookie: tokens.cookie, origin: ORIGIN },
		});
		expect(refused.status).toBe(503);
		// The login stays until the next writer's sign-out, but its apps are already disconnected.
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
		lease.writing = true;
		let out = await handle("/auth/logout", {
			method: "POST",
			headers: { cookie: tokens.cookie, origin: ORIGIN },
		});
		expect(out.status).toBe(204);
	});

	it("answers 503 while GitHub can't confirm the person, and keeps their grant", async () => {
		let { register, connect, mcp, refresh, github, auth, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		// The person's admission is checked again once its cache lapses.
		clock.advance(60_000);
		auth.admission.invalidate([...github.seen].at(-1)!);
		github.down = true;
		let response = await mcp(tokens.access_token, LIST);
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("5");
		github.down = false;
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
	});

	it("keeps a grant whose person has no sign-in left after the approving one expired, and tells its app where to sign in", async () => {
		let { register, connect, mcp, refresh, auth, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		clock.advance(20 * 24 * 60 * 60_000);
		let renewed = (await (await refresh(clientId, tokens.refresh_token)).json()) as {
			access_token: string;
			refresh_token: string;
		};
		clock.advance(11 * 24 * 60 * 60_000);
		await auth.sessions.cleanupExpired();
		expect(await auth.sessions.forUser("U_alice")).toBeUndefined();
		let refused = await mcp(renewed.access_token, LIST);
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain(`Sign in at ${ORIGIN}`);
		// The grant stands: a refresh still works, and the next sign-in makes its tokens work again.
		expect((await refresh(clientId, renewed.refresh_token)).status).toBe(200);
	});

	it("ends a grant when the login that approved it ends other than by its expiry, as when it is ended alone", async () => {
		let { register, connect, mcp, refresh, auth, storage } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let login = await auth.sessions.forUser("U_alice");
		await auth.sessions.end(login!.session.id);
		expect(await storage.oauth.list("U_alice")).toEqual([]);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
	});

	it("offers no authorization server under local sign-in", async () => {
		let { handle } = setup({
			...CONFIG,
			local: { installation: "test", credentialsDir: "/nonexistent", port: 8787 },
		});
		expect((await handle("/.well-known/oauth-protected-resource/mcp")).status).toBe(404);
		expect((await handle("/oauth/authorize")).status).toBe(404);
		let unauthorized = await handle("/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(LIST),
		});
		expect(unauthorized.headers.get("www-authenticate")).toBe(`Bearer realm="${ORIGIN}"`);
	});

	it("keeps an app connected when the login that approved it expires rather than signs out", async () => {
		let { register, connect, refresh, storage, auth, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		clock.advance(20 * 24 * 60 * 60_000);
		let renewed = (await (await refresh(clientId, tokens.refresh_token)).json()) as {
			refresh_token: string;
		};
		clock.advance(11 * 24 * 60 * 60_000);
		await auth.sessions.cleanupExpired();
		expect(await storage.oauth.list("U_alice")).toHaveLength(1);
		expect((await refresh(clientId, renewed.refresh_token)).status).toBe(200);
	});

	it("stores no usable grant when the approving login signs out while the approval is recorded", async () => {
		let { register, signIn, consent, authorizePath, handle, storage } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approve = storage.oauth.approve.bind(storage.oauth);
		storage.oauth.approve = async (grant, client) => {
			let out = await handle("/auth/logout", {
				method: "POST",
				headers: { cookie, origin: ORIGIN },
			});
			expect(out.status).toBe(204);
			return approve(grant, client);
		};
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let back = new URL(approved.headers.get("location")!);
		expect(back.searchParams.get("error")).toBe("access_denied");
		expect(back.searchParams.get("code")).toBeNull();
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("stores no usable grant when GitHub refuses the person while the approval is recorded", async () => {
		let { register, signIn, consent, authorizePath, handle, storage, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approve = storage.oauth.approve.bind(storage.oauth);
		storage.oauth.approve = async (grant, client) => {
			await storage.githubRefusals.refuse("U_alice", clock.now, clock.now);
			return approve(grant, client);
		};
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(new URL(approved.headers.get("location")!).searchParams.get("error")).toBe(
			"access_denied",
		);
		// Signing in again later brings nothing back.
		await storage.githubRefusals.signedIn("U_alice", new Date(clock.now.getTime() + 1));
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("holds a person's apps while GitHub's refusal of them is pending, and lets them go on once it clears", async () => {
		let {
			register,
			connect,
			signIn,
			consent,
			authorizePath,
			handle,
			refresh,
			mcp,
			storage,
			clock,
		} = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		// An approval made before the refusal was pending, whose code isn't redeemed yet.
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approve = () =>
			handle(
				"/oauth/authorize",
				form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
			);
		let code = new URL((await approve()).headers.get("location")!).searchParams.get("code")!;
		let redeem = () =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: VERIFIER,
					redirect_uri: "http://127.0.0.1:43123/callback",
					resource: RESOURCE,
				}),
			);
		clock.advance(1_000);
		await storage.githubRefusals.pend("U_alice", clock.now, "check-failed");
		let wait = { status: 503, retryAfter: "60" };
		let refreshed = await refresh(clientId, tokens.refresh_token);
		expect(held(refreshed)).toEqual(wait);
		expect((await refreshed.json()).error).toBe("temporarily_unavailable");
		expect(held(await redeem())).toEqual(wait);
		expect(held(await mcp(tokens.access_token, LIST))).toEqual(wait);
		// A new approval waits for GitHub as well, and nothing of theirs ended.
		let refused = new URL((await approve()).headers.get("location")!).searchParams;
		expect([refused.get("error"), refused.get("code")]).toEqual(["temporarily_unavailable", null]);
		expect(await storage.oauth.list("U_alice")).toHaveLength(1);

		clock.advance(1_000);
		await storage.githubRefusals.settle("U_alice", clock.now);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);
		expect((await redeem()).status).toBe(200);
	});

	it("consumes no code and moves no refresh token on when a pending refusal lands while one is redeemed or refreshed", async () => {
		let { register, connect, signIn, consent, authorizePath, handle, refresh, storage, clock } =
			setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let redeem = () =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: VERIFIER,
					redirect_uri: "http://127.0.0.1:43123/callback",
					resource: RESOURCE,
				}),
			);
		clock.advance(1_000);
		// The refusal becomes pending after the endpoint read the grant, just before it writes.
		let pendFirst =
			<T extends unknown[], R>(write: (...args: T) => Promise<R>) => async (...args: T) => {
				await storage.githubRefusals.pend("U_alice", clock.now, "check-failed");
				return write(...args);
			};
		let { redeem: redeemCode, rotate } = storage.oauth;
		storage.oauth.redeem = pendFirst(redeemCode.bind(storage.oauth));
		storage.oauth.rotate = pendFirst(rotate.bind(storage.oauth));
		expect(held(await redeem())).toEqual({ status: 503, retryAfter: "60" });
		expect(held(await refresh(clientId, tokens.refresh_token))).toEqual({
			status: 503,
			retryAfter: "60",
		});
		storage.oauth.redeem = redeemCode;
		storage.oauth.rotate = rotate;

		clock.advance(1_000);
		await storage.githubRefusals.settle("U_alice", clock.now);
		expect((await redeem()).status).toBe(200);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
	});

	it("finds a code redeemed twice though a pending refusal landed between them, and ends its grant", async () => {
		let { register, signIn, consent, authorizePath, handle, storage, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let redeem = () =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: VERIFIER,
					redirect_uri: "http://127.0.0.1:43123/callback",
					resource: RESOURCE,
				}),
			);
		// Both read the unused code; the first redeems it, then the refusal becomes pending.
		let read = storage.oauth.byCode.bind(storage.oauth);
		let bothRead = Promise.withResolvers<void>();
		let reads = 0;
		storage.oauth.byCode = async hash => {
			let found = await read(hash);
			if (++reads === 2) bothRead.resolve();
			await bothRead.promise;
			return found;
		};
		let write = storage.oauth.redeem.bind(storage.oauth);
		let pended = Promise.withResolvers<void>();
		let writes = 0;
		storage.oauth.redeem = async (id, at) => {
			if (++writes > 1) {
				await pended.promise;
				return write(id, at);
			}
			let redeemed = await write(id, at);
			clock.advance(1);
			await storage.githubRefusals.pend("U_alice", clock.now, "check-failed");
			pended.resolve();
			return redeemed;
		};
		let [first, second] = await Promise.all([redeem(), redeem()]);
		expect([first.status, second.status].toSorted()).toEqual([200, 400]);
		expect((await (first.status === 400 ? first : second).json()).error).toBe("invalid_grant");
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("answers no lost refresh again once the person's refusal is recorded while it is read", async () => {
		let { register, connect, refresh, storage, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
		// The client lost that answer and asks again; as its grant is read, GitHub's refusal of the
		// person becomes pending and is then recorded, which ends the grant.
		let read = storage.oauth.grant.bind(storage.oauth);
		let refused = false;
		storage.oauth.grant = async id => {
			let found = await read(id);
			if (!refused) {
				refused = true;
				clock.advance(1);
				await storage.githubRefusals.pend("U_alice", clock.now, "check-failed");
				expect(await storage.githubRefusals.refusePending("U_alice", clock.now, clock.now)).toBe(
					true,
				);
			}
			return found;
		};
		let again = await refresh(clientId, tokens.refresh_token);
		expect([again.status, (await again.json()).error]).toEqual([400, "invalid_grant"]);
	});

	it("ends a grant whose earlier refresh token comes back past its grace, even while a refusal is pending", async () => {
		let { register, connect, refresh, storage, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let rotated = await refresh(clientId, tokens.refresh_token);
		expect(rotated.status).toBe(200);
		clock.advance(REFRESH_GRACE_MS + 1_000);
		await storage.githubRefusals.pend("U_alice", clock.now, "check-failed");
		let replayed = await refresh(clientId, tokens.refresh_token);
		expect([replayed.status, (await replayed.json()).error]).toEqual([400, "invalid_grant"]);
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("keeps an app disconnected after the signed-out login's own expiry would have passed", async () => {
		let { register, connect, handle, refresh, mcp, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		await handle("/auth/logout", {
			method: "POST",
			headers: { cookie: tokens.cookie, origin: ORIGIN },
		});
		clock.advance(31 * 24 * 60 * 60_000);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
	});

	it("ends no grant for a reused code that can't prove its verifier, redirect and resource", async () => {
		let { register, connect, handle, mcp } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let base = {
			grant_type: "authorization_code",
			client_id: clientId,
			code: tokens.code,
			code_verifier: VERIFIER,
			redirect_uri: "http://127.0.0.1:43123/callback",
		};
		for (
			let changed of [
				{ code_verifier: `${VERIFIER}x` },
				{ redirect_uri: "http://127.0.0.1:43124/callback" },
				{ resource: "https://chopin.test/git" },
			] as Record<string, string>[]
		) {
			expect((await handle("/oauth/token", form({ ...base, ...changed }))).status).toBe(400);
		}
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);
		// The code's own client, proving all of it, redeeming it again ends the grant.
		expect((await handle("/oauth/token", form(base))).status).toBe(400);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
	});

	it("needs both documents:write and work:start to answer a decision", async () => {
		let { register, connect, mcp } = setup();
		let tokens = await connect(await register(), "documents:read documents:write");
		let refused = await mcp(tokens.access_token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "answer_decision", arguments: {} },
		});
		expect(refused.status).toBe(403);
		expect(refused.headers.get("www-authenticate")).toContain('scope="documents:write work:start"');
	});

	it("grants what an explicit scope names, and the baseline only when none is asked for", async () => {
		let { register, connect } = setup();
		let clientId = await register();
		expect((await connect(clientId, "offline_access")).scope).toBe("documents:read");
		expect((await connect(clientId, "openid profile")).scope).toBe("documents:read");
		expect((await connect(clientId, "work:start")).scope).toBe("documents:read work:start");
		expect(
			(await connect(clientId, "documents:read documents:write work:start offline_access")).scope,
		)
			.toBe("documents:read documents:write work:start");
	});

	it("issues a narrower access token when a refresh asks for fewer scopes", async () => {
		let { register, connect, handle, mcp } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let narrowed = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
				scope: "documents:read",
			}),
		);
		let body = (await narrowed.json()) as {
			access_token: string;
			scope: string;
			refresh_token: string;
		};
		expect(body.scope).toBe("documents:read");
		let write = await mcp(body.access_token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "create_document", arguments: {} },
		});
		expect(write.status).toBe(403);
		expect((await mcp(body.access_token, LIST)).status).toBe(200);
	});

	it("refuses redirect URIs with spaces or control characters", async () => {
		let { handle } = setup();
		for (
			let uri of [
				"http://127.0.0.1/call back",
				"http://127.0.0.1/callback\n",
				"https://app.example/\u00e9",
			]
		) {
			let response = await handle("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ redirect_uris: [uri] }),
			});
			expect(response.status).toBe(400);
		}
	});

	it("reads no more of a body than its limit, whatever its length says", async () => {
		let { handle } = setup();
		let stream = new ReadableStream({
			start(controller) {
				for (let index = 0; index < 20; index++) {
					controller.enqueue(new Uint8Array(1_024).fill(0x61));
				}
				controller.close();
			},
		});
		let response = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stream,
		});
		expect(response.status).toBe(413);
		let token = await handle("/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "client_id=" + "é".repeat(9_000),
		});
		// 18,010 bytes, though fewer than 16,384 characters.
		expect(token.status).toBe(413);
	});

	it("comes back to the largest request it accepts after a GitHub sign-in", async () => {
		let { handle, signIn, consent, authorizePath } = setup();
		let uris = ["a", "b"].map(tag => `https://${tag.repeat(40)}.example/${"c".repeat(255 - 62)}`);
		let registered = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "n".repeat(64), redirect_uris: uris }),
		});
		expect(registered.status).toBe(201);
		let { client_id } = (await registered.json()) as { client_id: string };
		let path = authorizePath(client_id, {
			redirect_uri: uris[1]!,
			state: "%/?&=#".repeat(85),
		}, await challengeOf(VERIFIER));
		expect(path.length).toBeGreaterThan(2_048);
		let { cookie, resume, response } = await signIn(path);
		let fields = await consent(response.headers.get("location")!, `${cookie}; ${resume}`);
		expect(fields.client_id).toBe(client_id);
		expect(fields.state).toBe("%/?&=#".repeat(85));
	});

	it("refuses a registration too large to come back to", async () => {
		let { handle } = setup();
		let uris = ["a", "b", "c", "d"].map(tag => `https://${tag}.example/${"p".repeat(230)}`);
		let response = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: uris }),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_client_metadata" });
	});

	it("refuses to come back to a request kept for another, or no longer kept", async () => {
		let { register, handle, authorizePath, signIn } = setup();
		let clientId = await register();
		let { cookie, response } = await signIn(
			authorizePath(clientId, {}, await challengeOf(VERIFIER)),
		);
		let back = await handle(response.headers.get("location")!, { headers: { cookie } });
		expect(back.status).toBe(400);
		expect(await back.text()).toContain("This sign-in request has expired");
	});

	it("disconnects a login's apps at sign-out even where this process can't open the login", async () => {
		let { register, connect, storage, github } = setup();
		let tokens = await connect(await register());
		// A process whose origin the login wasn't sealed for can't open it, but the cookie proves it.
		let router = new Router();
		let moved = { ...CONFIG, origin: "https://moved.example" };
		registerAuthRoutes(router, {
			config: moved,
			storage,
			github,
			clock: () => new Date("2026-09-01T09:00:00.000Z"),
		});
		let out = await router.handle(
			new Request("https://moved.example/auth/logout", {
				method: "POST",
				headers: { cookie: tokens.cookie, origin: moved.origin },
			}),
		);
		expect(out!.status).toBeLessThan(500);
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("refuses a refresh that repeats scope, and narrows one naming no known scope to reading", async () => {
		let { register, connect, handle } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let repeated = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
			}),
		);
		expect(repeated.status).toBe(200);
		let fresh = (await repeated.json()) as { refresh_token: string };
		let twice = await handle("/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: `grant_type=refresh_token&client_id=${
				encodeURIComponent(clientId)
			}&refresh_token=${fresh.refresh_token}&scope=documents%3Aread&scope=documents%3Awrite`,
		});
		expect(await twice.json()).toMatchObject({ error: "invalid_request" });
		let offline = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: fresh.refresh_token,
				scope: "offline_access",
			}),
		);
		expect(await offline.json()).toMatchObject({ scope: "documents:read" });
	});

	it("asks the person to try again while GitHub can't confirm them during approval", async () => {
		let { register, authorizePath, signIn, handle, github, auth, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		clock.advance(60_000);
		auth.admission.invalidate(github.seen.at(-1)!);
		github.down = true;
		let page = await handle(path, { headers: { cookie } });
		expect(page.status).toBe(503);
		expect(page.headers.get("retry-after")).toBe("30");
	});
});

/** Registers a client the way an app does, with `body` as its metadata: the answer. */
function registration(
	handle: ReturnType<typeof setup>["handle"],
	body: string,
	headers: Record<string, string> = {},
) {
	return handle("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body,
	});
}

/** An HTTPS redirect URI `length` characters long. */
function redirectOfLength(length: number) {
	let start = "https://app.example/";
	return start + "a".repeat(length - start.length);
}

describe("what Chopin's OAuth server holds an app to", () => {
	const DAY = 24 * 60 * 60_000;

	it("grants only the scopes an app asks for, reading always among them, and only reading when it names none it knows", async () => {
		let { register, connect, mcp } = setup();
		let reader = await connect(await register(), "documents:read");
		expect(reader.scope).toBe("documents:read");
		expect((await mcp(reader.access_token, LIST)).status).toBe(200);
		let refused = await mcp(reader.access_token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "update_document", arguments: { id: "doc" } },
		});
		expect(refused.status).toBe(403);
		expect(refused.headers.get("www-authenticate")).toContain(
			'error="insufficient_scope", scope="documents:write"',
		);
		expect((await connect(await register(), "work:start")).scope).toBe("documents:read work:start");
		for (let asked of ["offline_access", "admin"]) {
			expect([asked, (await connect(await register(), asked)).scope]).toEqual([
				asked,
				"documents:read",
			]);
		}
	});

	it("shows an app's name on the consent page as text, and lets the page's form go only to Chopin and the app", async () => {
		let { handle, signIn, authorizePath } = setup();
		let registered = await registration(
			handle,
			JSON.stringify({
				client_name: `<img src=x onerror=alert(1)> & "Co" 'x'`,
				redirect_uris: [REDIRECT],
			}),
		);
		let clientId = ((await registered.json()) as { client_id: string }).client_id;
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let page = await handle(path, { headers: { cookie } });
		let html = await page.text();
		expect(html).toContain(
			"Connect &lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot; &#39;x&#39; to Chopin?",
		);
		expect(html).not.toContain("<img");
		expect(html).toContain("<li>Read your documents and their decisions</li>");
		expect(html).toContain(
			"<li>Create and edit documents, answer decisions, and set what a document needs</li>",
		);
		expect(page.headers.get("content-security-policy")).toContain(
			"form-action 'self' http://127.0.0.1:43123;",
		);
		let problem = await handle(authorizePath("unknown-client"));
		expect(problem.headers.get("content-security-policy")).toContain(
			"form-action 'self'; frame-ancestors 'none'",
		);
	});

	it("sends an app back only to a redirect it registered: the same address, or for a loopback one the same in all but its port", async () => {
		let { handle, register, authorizePath } = setup();
		let https = await register("https://app.example/callback");
		let local = await register();
		let secureLocal = await register("https://127.0.0.1/callback");
		let challenge = await challengeOf(VERIFIER);
		for (
			let [clientId, presented, accepted] of [
				[https, "https://app.example/callback", true],
				[https, "https://app.example:8443/callback", false],
				[https, "https://app.example/callback?next=x", false],
				[local, "http://127.0.0.1:5555/callback", true],
				[local, "http://127.0.0.1:5555/callback?next=x", false],
				[local, "https://127.0.0.1:5555/callback", false],
				[local, "http://127.0.0.1:5555/x/../callback", false],
				[secureLocal, "https://127.0.0.1/callback", true],
				[secureLocal, "https://127.0.0.1:5555/callback", false],
			] as const
		) {
			let response = await handle(authorizePath(clientId, { redirect_uri: presented }, challenge));
			// An accepted request goes on to sign in; a refused one gets a page, never a redirect.
			expect([presented, response.status]).toEqual([presented, accepted ? 302 : 400]);
		}
	});

	it("refuses to register a redirect with a user name, an empty fragment, no URL, or an address past 255 characters, and metadata out of its shape", async () => {
		let { handle } = setup();
		expect(
			(await registration(handle, JSON.stringify({ redirect_uris: [redirectOfLength(255)] })))
				.status,
		).toBe(201);
		for (
			let metadata of [
				{ redirect_uris: ["https://user:secret@app.example/callback"] },
				{ redirect_uris: ["https://user@app.example/callback"] },
				{ redirect_uris: ["https://app.example/callback#"] },
				{ redirect_uris: ["not a url"] },
				{ redirect_uris: [redirectOfLength(256)] },
				[REDIRECT],
				{ redirect_uris: [] },
				{ redirect_uris: Array.from({ length: 5 }, (_, n) => `http://127.0.0.1/${n}`) },
				{ redirect_uris: [REDIRECT, 7] },
				{ redirect_uris: [REDIRECT], grant_types: ["implicit"] },
				{ redirect_uris: [REDIRECT], grant_types: ["refresh_token"] },
				{ redirect_uris: [REDIRECT], grant_types: "authorization_code" },
				{ redirect_uris: [REDIRECT], response_types: ["token"] },
				{ redirect_uris: [REDIRECT], response_types: "code" },
			]
		) {
			expect([metadata, (await registration(handle, JSON.stringify(metadata))).status]).toEqual([
				metadata,
				400,
			]);
		}
		for (
			let [name, shown] of [
				["Atomic\u0000 CLI\u202e", "Atomic CLI"],
				["   ", "An unnamed app"],
				["x".repeat(150), "x".repeat(64)],
			]
		) {
			let answer = await registration(
				handle,
				JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
			);
			expect(((await answer.json()) as { client_name: string }).client_name).toBe(shown);
		}
	});

	it("asks for a sign-in at most ten minutes old when the person approves, as when the page is shown", async () => {
		let { register, signIn, consent, authorizePath, handle, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let { consent: _, ...unsigned } = fields;
		let without = await handle(
			"/oauth/authorize",
			form({ ...unsigned, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(without.status).toBe(403);
		clock.advance(10 * 60_000);
		expect((await handle(path, { headers: { cookie } })).status).toBe(200);
		clock.advance(60_000);
		let late = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(late.status).toBe(403);
		expect(late.headers.get("location")).toBeNull();
	});

	it("signs the person in again as themselves after ten minutes, and shows the consent page", async () => {
		let { register, signIn, authorizePath, handle, clock } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let first = await signIn(path);
		clock.advance(11 * 60_000);
		let { cookie, resume, response } = await signIn(path, first.cookie);
		let back = response.headers.get("location")!;
		expect(back).toStartWith("/oauth/authorize?resume=");
		expect((await handle(back, { headers: { cookie: `${cookie}; ${resume}` } })).status).toBe(200);
	});

	it("answers Cancel with access_denied at the app's redirect, and no code", async () => {
		let { register, signIn, consent, authorizePath, handle, storage } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let cancelled = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "deny" }, { cookie, origin: ORIGIN }),
		);
		expect(cancelled.status).toBe(303);
		let back = new URL(cancelled.headers.get("location")!);
		expect(back.searchParams.get("error")).toBe("access_denied");
		expect(back.searchParams.get("state")).toBe("client-state");
		expect(back.searchParams.get("iss")).toBe(ORIGIN);
		expect(back.searchParams.has("code")).toBe(false);
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("refuses consent, shown or approved, to a person this Chopin stopped admitting since they signed in", async () => {
		let allowed = new Set(["alice", "bob"]);
		let { register, signIn, consent, authorizePath, handle, auth, github, storage } = setup({
			...CONFIG,
			allowedUsers: allowed,
		});
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		allowed.delete("alice");
		auth.admission.invalidate([...github.seen].at(-1)!);
		for (
			let response of [
				await handle(path, { headers: { cookie } }),
				await handle(
					"/oauth/authorize",
					form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
				),
			]
		) {
			expect(response.status).not.toBe(200);
			expect(response.headers.get("location") ?? "").not.toContain("code=");
		}
		expect(await storage.oauth.list("U_alice")).toEqual([]);
	});

	it("refuses a token whose grant ends while its person's login is found", async () => {
		let harness = setup();
		let tokens = await harness.connect(await harness.register());
		let person = await harness.auth.oauth!.accept(tokens.access_token);
		expect(person?.user.login).toBe("alice");
		// The login is found after the grant is read; the grant ends meanwhile.
		let refusals = harness.storage.githubRefusals;
		let status = refusals.status.bind(refusals);
		refusals.status = async (userId: string) => {
			await harness.storage.oauth.revoke(person!.grantId, harness.clock.now);
			return await status(userId);
		};
		expect(await harness.auth.oauth!.accept(tokens.access_token)).toBeUndefined();
		expect(await harness.auth.oauth!.current(person!.grantId, RESOURCE)).toBeUndefined();
	});

	it("ends a grant by its access token too, and answers another client's or an unknown token as revoked without ending anything", async () => {
		let { register, connect, handle, mcp, refresh } = setup();
		let clientId = await register();
		let other = await register();
		let tokens = await connect(clientId);
		for (
			let [token, client] of [
				[tokens.access_token, other],
				[tokens.refresh_token, other],
				["chopin_rt_unknown", clientId],
				["not a token", clientId],
			]
		) {
			let response = await handle("/oauth/revoke", form({ client_id: client!, token: token! }));
			expect(response.status).toBe(200);
		}
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);
		let revoked = await handle(
			"/oauth/revoke",
			form({ client_id: clientId, token: tokens.access_token }),
		);
		expect(revoked.status).toBe(200);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
	});

	it("refuses a bearer or refresh token that only looks like Chopin's, or has a character more", async () => {
		let { register, connect, mcp, refresh } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		for (let bearer of ["chopin_at_x", `${tokens.access_token}A`]) {
			let response = await mcp(bearer, LIST);
			expect([bearer, response.status]).toEqual([bearer, 401]);
		}
		for (let presented of ["chopin_rt_x", `${tokens.refresh_token}A`]) {
			let response = await refresh(clientId, presented);
			expect([presented, ((await response.json()) as { error: string }).error]).toEqual([
				presented,
				"invalid_grant",
			]);
		}
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
	});

	it("ends a grant left unused for thirty days, and any grant ninety days after its approval", async () => {
		let idle = setup();
		let clientId = await idle.register();
		let tokens = await idle.connect(clientId);
		idle.clock.advance(OAUTH_GRANT_IDLE_MS);
		expect(await (await idle.refresh(clientId, tokens.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});

		let used = setup();
		let usedClient = await used.register();
		let latest = (await used.connect(usedClient)).refresh_token;
		used.clock.advance(OAUTH_GRANT_IDLE_MS - 1_000);
		for (let at = OAUTH_GRANT_IDLE_MS - 1_000; at + 29 * DAY < OAUTH_GRANT_MAX_MS; at += 29 * DAY) {
			let renewed = await used.refresh(usedClient, latest);
			expect(renewed.status).toBe(200);
			latest = ((await renewed.json()) as { refresh_token: string }).refresh_token;
			used.clock.advance(29 * DAY);
		}
		let renewed = await used.refresh(usedClient, latest);
		expect(renewed.status).toBe(200);
		latest = ((await renewed.json()) as { refresh_token: string }).refresh_token;
		used.clock.advance(
			OAUTH_GRANT_MAX_MS
				- (used.clock.now.getTime() - new Date("2026-09-01T09:00:00.000Z").getTime()),
		);
		expect(await (await used.refresh(usedClient, latest)).json()).toMatchObject({
			error: "invalid_grant",
		});
	});

	it("answers a state past 512 characters or not printable, or a parameter given twice, at the app's redirect", async () => {
		let { register, handle, authorizePath } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		expect((await handle(authorizePath(clientId, { state: "s".repeat(512) }, challenge))).status)
			.toBe(302);
		// Sent empty, a parameter counts as not sent (RFC 6749 3.1).
		expect((await handle(authorizePath(clientId, { state: "" }, challenge))).status).toBe(302);
		expect((await handle(authorizePath(clientId, { scope: "" }, challenge))).status).toBe(302);
		for (
			let path of [
				authorizePath(clientId, { state: "s".repeat(513) }, challenge),
				authorizePath(clientId, { state: "tab\there" }, challenge),
				`${authorizePath(clientId, {}, challenge)}&scope=documents%3Aread`,
				`${authorizePath(clientId, {}, challenge)}&resource=${encodeURIComponent(RESOURCE)}`,
				`${authorizePath(clientId, {}, challenge)}&state=again`,
				authorizePath(clientId, { code_challenge: "too-short" }, challenge),
			]
		) {
			let response = await handle(path);
			expect([path, response.status]).toEqual([path, 303]);
			let back = new URL(response.headers.get("location")!);
			expect(back.searchParams.get("error")).toBe("invalid_request");
		}
	});

	it("reads only a form-encoded body of at most 16 KiB at the token endpoint", async () => {
		let { register, handle } = setup();
		let clientId = await register();
		let token = (body: string, headers: Record<string, string>) =>
			handle("/oauth/token", { method: "POST", headers, body });
		let unknown = new URLSearchParams({ grant_type: "refresh_token", client_id: "nobody" });
		expect(
			(await token(unknown.toString(), {
				"content-type": "application/x-www-form-urlencoded;charset=UTF-8",
			})).status,
		).toBe(401);
		for (
			let [body, headers] of [
				[JSON.stringify({ grant_type: "refresh_token", client_id: clientId }), {
					"content-type": "application/json",
				}],
				[`client_id=${clientId}&pad=${"a".repeat(16 * 1024)}`, {
					"content-type": "application/x-www-form-urlencoded",
				}],
				[`client_id=${clientId}`, {
					"content-type": "application/x-www-form-urlencoded",
					"content-length": String(16 * 1024 + 1),
				}],
			] as [string, Record<string, string>][]
		) {
			expect(await (await token(body, headers)).json()).toMatchObject({ error: "invalid_request" });
		}
	});

	it("ends the grants of a sign-out only when its cookie's secret is the login's", async () => {
		let { register, connect, handle, mcp } = setup();
		let tokens = await connect(await register());
		let [name, value] = tokens.cookie.split("=") as [string, string];
		let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		let at = value.length - 5;
		let wrong = value.slice(0, at) + alphabet[(alphabet.indexOf(value[at]!) + 32) % 64]
			+ value.slice(at + 1);
		await handle("/auth/logout", {
			method: "POST",
			headers: { cookie: `${name}=${wrong}`, origin: ORIGIN },
		});
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);
	});

	it("tells a request whose bearer is malformed, or a Chopin token it doesn't know, what is wrong", async () => {
		let { handle } = setup();
		let call = (authorization: string) =>
			handle("/mcp", {
				method: "POST",
				headers: { authorization, "content-type": "application/json" },
				body: JSON.stringify(LIST),
			});
		for (let malformed of ["Bearer", "Bearer "]) {
			let response = await call(malformed);
			expect([malformed, (await response.json()) as unknown]).toMatchObject([
				malformed,
				{ error: "invalid_request" },
			]);
		}
		let basic = await call("Basic YWxpY2U6c2VjcmV0");
		expect(basic.headers.get("www-authenticate")).not.toContain("error=");
		let launch = await call("Bearer chopin_unknown");
		expect(launch.headers.get("www-authenticate")).toContain(
			"This launch's Chopin token is no longer valid.",
		);
	});
});

describe("the edges of Chopin's OAuth endpoints", () => {
	it("answers no token whose credential ran out while it was made", async () => {
		let { handle, auth, clock } = setup();
		auth.oauth!.serveExchange(async () => {
			let expiresAt = clock.now.getTime() + 500;
			// Its machine and launch were checked while the credential's last moments passed.
			clock.advance(500);
			return { token: "chopin_mcp2_token", expiresAt };
		}, ["mcp"]);
		let answer = await handle(
			"/oauth/token",
			form({
				grant_type: TOKEN_EXCHANGE,
				resource: RESOURCE,
				subject_token: "chopin_p_credential",
				subject_token_type: RUN_CREDENTIAL_TYPE,
				actor_token: "machine-token",
				actor_token_type: MACHINE_TOKEN_TYPE,
			}),
		);
		expect(answer.status).toBe(400);
		expect(await answer.json()).toMatchObject({
			error: "invalid_grant",
			error_description: "The credential expired while its token was made; ask with a renewed one",
			chopin_error: "credential-invalid",
		});
	});

	it("exchanges a launch's credential once a token exchange is served, with no client, and says why it refuses", async () => {
		let { handle, auth, clock } = setup();
		let exchange = (fields: Record<string, string> = {}) =>
			handle(
				"/oauth/token",
				form({
					grant_type: TOKEN_EXCHANGE,
					resource: RESOURCE,
					subject_token: "run-credential",
					subject_token_type: RUN_CREDENTIAL_TYPE,
					actor_token: "machine-token",
					actor_token_type: MACHINE_TOKEN_TYPE,
					...fields,
				}),
			);
		let unserved = await exchange();
		expect(unserved.status).toBe(400);
		expect(await unserved.json()).toMatchObject({
			error: "unsupported_grant_type",
			error_description: "This Chopin doesn't exchange launch tokens",
		});
		let asked: ExchangeAsked[] = [];
		let answers: ExchangeAnswer[] = [
			{ token: "chopin_mcp2_token", expiresAt: clock.now.getTime() + 3_600_000 },
			{
				refused: {
					error: "temporarily_unavailable",
					description: "Chopin is starting",
					status: 503,
					reason: "unavailable",
				},
			},
			{
				refused: {
					error: "invalid_client",
					description: "Not a machine",
					status: 401,
					reason: "machine-revoked",
				},
			},
		];
		auth.oauth!.serveExchange(async exchange => {
			asked.push(exchange);
			return answers.shift()!;
		}, ["mcp"]);
		expect(
			(await (await handle("/.well-known/oauth-authorization-server")).json())
				.grant_types_supported,
		).toEqual([
			"authorization_code",
			"refresh_token",
			"urn:ietf:params:oauth:grant-type:device_code",
			TOKEN_EXCHANGE,
		]);
		// A client ID it doesn't know changes nothing: the machine's token is what authenticates.
		let issued = await exchange({ client_id: "unknown" });
		expect(issued.status).toBe(200);
		expect(issued.headers.get("cache-control")).toBe("no-store");
		expect(await issued.json()).toEqual({
			access_token: "chopin_mcp2_token",
			issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
			token_type: "Bearer",
			expires_in: 3_600,
		});
		expect(asked).toMatchObject([{
			audience: "mcp",
			subject: { run: "run-credential" },
			actorToken: "machine-token",
		}]);
		let busy = await exchange();
		expect(busy.status).toBe(503);
		expect(busy.headers.get("retry-after")).toBe("5");
		expect(await busy.json()).toEqual({
			error: "temporarily_unavailable",
			error_description: "Chopin is starting",
			chopin_error: "unavailable",
		});
		let revoked = await exchange();
		expect(revoked.status).toBe(401);
		// Only an exchange Chopin couldn't answer says when to ask again.
		expect(revoked.headers.get("retry-after")).toBeNull();
		expect(await revoked.json()).toMatchObject({
			error: "invalid_client",
			chopin_error: "machine-revoked",
		});
		// A resource it wasn't told to serve is refused before anything is minted.
		let ai = await exchange({
			resource: `${ORIGIN}/api/v1/ai`,
			subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE,
		});
		expect(await ai.json()).toMatchObject({ error: "invalid_target" });
		expect(asked).toHaveLength(3);
	});

	it("refuses a token type that names no kind of launch credential, before anything is minted", async () => {
		let { handle, auth } = setup();
		let minted = 0;
		auth.oauth!.serveExchange(async () => {
			minted++;
			return { refused: { error: "invalid_grant", description: "Not this one" } };
		}, ["mcp", "ai"]);
		for (let type of ["constructor", "toString", "__proto__", "hasOwnProperty", "urn:other"]) {
			let answer = await handle(
				"/oauth/token",
				form({
					grant_type: TOKEN_EXCHANGE,
					resource: RESOURCE,
					subject_token: "run-credential",
					subject_token_type: type,
					actor_token: "machine-token",
					actor_token_type: MACHINE_TOKEN_TYPE,
				}),
			);
			expect(answer.status).toBe(400);
			expect(await answer.json()).toMatchObject({ error: "invalid_request" });
		}
		expect(minted).toBe(0);
	});

	it("publishes the flows it supports, and answers a registration with them and when it was issued", async () => {
		let { handle } = setup();
		expect(await (await handle("/.well-known/oauth-authorization-server")).json()).toMatchObject({
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: [
				"authorization_code",
				"refresh_token",
				"urn:ietf:params:oauth:grant-type:device_code",
			],
			revocation_endpoint_auth_methods_supported: ["none"],
		});
		let answer = await registration(handle, JSON.stringify({ redirect_uris: [REDIRECT] }));
		expect(await answer.json()).toMatchObject({
			client_id_issued_at: Date.parse("2026-09-01T09:00:00.000Z") / 1_000,
			response_types: ["code"],
		});
	});

	it("registers four redirects and a body of 16 KiB at most, and only a JSON object", async () => {
		let { handle } = setup();
		let four = Array.from({ length: 4 }, (_, n) => `http://127.0.0.1/${n}`);
		expect((await registration(handle, JSON.stringify({ redirect_uris: four }))).status).toBe(201);
		let padded = (length: number) => {
			let body = JSON.stringify({ redirect_uris: [REDIRECT], client_name: "" });
			return body.replace(
				'"client_name":""',
				`"client_name":"${"a".repeat(length - body.length)}"`,
			);
		};
		expect((await registration(handle, padded(16 * 1024))).status).toBe(201);
		expect((await registration(handle, padded(16 * 1024 + 1))).status).toBe(413);
		expect(
			(await registration(handle, JSON.stringify({ redirect_uris: [REDIRECT] }), {
				"content-length": String(16 * 1024 + 1),
			})).status,
		).toBe(413);
		for (let body of ["null", '"x"', "[]", "{"]) {
			let answer = await registration(handle, body);
			expect([body, ((await answer.json()) as { error: string }).error]).toEqual([
				body,
				"invalid_client_metadata",
			]);
		}
		for (
			let metadata of [
				{ redirect_uris: [REDIRECT], grant_types: ["authorization_code", "implicit"] },
				{ redirect_uris: [REDIRECT], response_types: ["code", "token"] },
			]
		) {
			expect([metadata, (await registration(handle, JSON.stringify(metadata))).status]).toEqual([
				metadata,
				400,
			]);
		}
		expect(
			(await registration(
				handle,
				JSON.stringify({
					redirect_uris: [REDIRECT],
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
				}),
			)).status,
		).toBe(201);
	});

	it("takes an authorization request without state, resource or, for an app with one redirect, its redirect", async () => {
		let { register, handle, authorizePath, signIn, consent } = setup();
		let clientId = await register("http://127.0.0.1:43123/callback");
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let url = new URL(path, ORIGIN);
		for (let name of ["state", "resource", "redirect_uri"]) url.searchParams.delete(name);
		let bare = url.pathname + url.search;
		let { cookie } = await signIn(bare);
		let fields = await consent(bare, cookie);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let back = new URL(approved.headers.get("location")!);
		expect(back.origin + back.pathname).toBe("http://127.0.0.1:43123/callback");
		expect([...back.searchParams.keys()].toSorted()).toEqual(["code", "iss"]);
		// Its redemption names no redirect either (RFC 6749 4.1.3); naming one is refused.
		let redeem = (values: Record<string, string>) =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code: back.searchParams.get("code")!,
					code_verifier: VERIFIER,
					...values,
				}),
			);
		expect(await (await redeem({ redirect_uri: "http://127.0.0.1:43123/callback" })).json())
			.toMatchObject({ error: "invalid_grant" });
		expect((await redeem({})).status).toBe(200);
		let answer = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: [REDIRECT, "http://127.0.0.1/other"] }),
		});
		let twoRedirects = ((await answer.json()) as { client_id: string }).client_id;
		let unnamed = new URL(authorizePath(twoRedirects, {}, await challengeOf(VERIFIER)), ORIGIN);
		unnamed.searchParams.delete("redirect_uri");
		expect((await handle(unnamed.pathname + unnamed.search)).status).toBe(400);
	});

	it("refuses an approval that isn't a form, names no known app, whose consent is cut short, or whose state changed", async () => {
		let { register, signIn, consent, authorizePath, handle } = setup();
		let clientId = await register();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let post = (init: RequestInit) => handle("/oauth/authorize", init);
		let json = await post({
			method: "POST",
			headers: { "content-type": "application/json", cookie, origin: ORIGIN },
			body: JSON.stringify({ ...fields, decision: "approve" }),
		});
		expect(json.status).toBe(400);
		for (
			let changed of [
				{ client_id: "unknown" },
				{ consent: fields.consent!.slice(0, -1) },
				{ state: "other-state" },
			] as Record<string, string>[]
		) {
			let response = await post(
				form({ ...fields, ...changed, decision: "approve" }, { cookie, origin: ORIGIN }),
			);
			expect([changed, response.status, response.headers.get("location")]).toEqual([
				changed,
				changed.client_id ? 400 : 403,
				null,
			]);
		}
		let unsupported = await post(
			form({ ...fields, response_type: "token", decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(unsupported.status).toBe(303);
		expect(new URL(unsupported.headers.get("location")!).searchParams.get("error")).toBe(
			"unsupported_response_type",
		);
	});

	it("answers a token request without its code or verifier, of another grant type, or while storage fails, as OAuth says", async () => {
		let { register, connect, handle, storage, refresh, auth } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let token = (values: Record<string, string>) =>
			handle("/oauth/token", form({ client_id: clientId, ...values }));
		// A grant it doesn't take names the ones it does, token exchange among them once it is served.
		let device = "urn:ietf:params:oauth:grant-type:device_code";
		expect(await (await token({ grant_type: "password" })).json()).toEqual({
			error: "unsupported_grant_type",
			error_description: `Only authorization_code, refresh_token and ${device}`,
		});
		auth.oauth!.serveExchange(
			async () => ({ refused: { error: "invalid_grant", description: "No" } }),
			[
				"mcp",
			],
		);
		expect(await (await token({ grant_type: "password" })).json()).toEqual({
			error: "unsupported_grant_type",
			error_description: `Only authorization_code, refresh_token, ${device} and token exchange`,
		});
		for (
			let [values, error] of [
				[{ grant_type: "authorization_code", code: tokens.code }, "invalid_request"],
				[
					{ grant_type: "authorization_code", code: "garbage", code_verifier: VERIFIER },
					"invalid_request",
				],
				[{ grant_type: "password" }, "unsupported_grant_type"],
				[{}, "unsupported_grant_type"],
			] as [Record<string, string>, string][]
		) {
			expect([values, ((await (await token(values)).json()) as { error: string }).error]).toEqual([
				values,
				error,
			]);
		}
		let issued = await refresh(clientId, tokens.refresh_token);
		expect(issued.headers.get("cache-control")).toBe("no-store");
		expect(issued.headers.get("pragma")).toBe("no-cache");
		let { refresh_token: latest } = (await issued.json()) as { refresh_token: string };
		let read = storage.oauth.grant.bind(storage.oauth);
		storage.oauth.grant = async () => {
			throw new StorageError("unavailable", "down");
		};
		let failing = await refresh(clientId, latest);
		expect(failing.status).toBe(503);
		expect(await failing.json()).toMatchObject({ error: "temporarily_unavailable" });
		storage.oauth.grant = read;
	});

	it("refreshes with the grant's own resource and any of its scopes, and gives the same successor up to a minute after rotating", async () => {
		let { register, connect, handle, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let refreshed = async (refreshToken: string, values: Record<string, string> = {}) =>
			handle(
				"/oauth/token",
				form({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: refreshToken,
					...values,
				}),
			);
		let first = await refreshed(tokens.refresh_token, {
			resource: RESOURCE,
			scope: "documents:read offline_access",
		});
		expect(first.status).toBe(200);
		let second = ((await first.json()) as { refresh_token: string }).refresh_token;
		expect(
			await (await refreshed(second, { scope: "documents:read work:start" })).json(),
		).toMatchObject({ error: "invalid_scope" });
		clock.advance(REFRESH_GRACE_MS);
		let retried = await refreshed(tokens.refresh_token);
		expect(((await retried.json()) as { refresh_token: string }).refresh_token).toBe(second);
	});

	it("serves the consent page with a referrer policy under which a browser's post names Chopin's origin", async () => {
		let { register, signIn, authorizePath, handle } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let page = await handle(path, { headers: { cookie } });
		// Under no-referrer a browser sends `Origin: null` with the form's post, which Chopin refuses.
		expect(page.headers.get("referrer-policy")).toBe("same-origin");
		expect(await page.text()).toContain('<meta name="referrer" content="same-origin">');
	});

	it(
		"reads at most 32 bodies at once, each for at most ten seconds, whatever their cancelling does",
		async () => {
			let { handle, register, signIn, consent, authorizePath } = setup();
			let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
			let { cookie } = await signIn(path);
			let fields = await consent(path, cookie);
			let open: ReadableStreamDefaultController<Uint8Array>[] = [];
			// One of the slow bodies is an approval, which is answered as a page.
			let slow = (_: unknown, index: number) =>
				handle(index === 0 ? "/oauth/authorize" : "/oauth/token", {
					method: "POST",
					headers: {
						"content-type": "application/x-www-form-urlencoded",
						...(index === 0 ? { cookie, origin: ORIGIN } : {}),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("grant_type="));
							open.push(controller);
						},
						// A stream whose cancelling never settles still frees its slot at the deadline.
						cancel: () => new Promise<void>(() => {}),
					}),
				});
			let waiting = Array.from({ length: 32 }, slow);
			while (open.length < 32) await Bun.sleep(5);
			await Bun.sleep(20);
			let busy = await handle(
				"/oauth/token",
				form({ grant_type: "refresh_token", client_id: "x" }),
			);
			expect(await errorOf(busy)).toEqual({
				status: 503,
				error: "temporarily_unavailable",
				description: "Too many requests at once; try again",
			});
			expect(busy.headers.get("retry-after")).toBe("1");
			let approving = await handle(
				"/oauth/authorize",
				form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
			);
			expect(approving.headers.get("retry-after")).toBe("1");
			expect(await pageOf(approving)).toEqual({
				status: 503,
				title: "Chopin is busy",
				detail: "Try approving again in a moment.",
			});
			let [approval, ...tokens] = await Promise.all(waiting);
			expect(await pageOf(approval!)).toEqual({
				status: 408,
				title: "This approval can't be read",
				detail: "It took too long to arrive. Start again from the app.",
			});
			for (let answer of tokens) {
				expect(await errorOf(answer)).toEqual({
					status: 408,
					error: "invalid_request",
					description: "The body took too long to arrive",
				});
			}
			let after = await handle(
				"/oauth/token",
				form({ grant_type: "refresh_token", client_id: "x" }),
			);
			expect(after.status).toBe(401);
		},
		20_000,
	);

	it("takes at most 600 registrations a minute", async () => {
		let { handle, clock } = setup();
		let register = () =>
			handle("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ redirect_uris: [REDIRECT] }),
			});
		for (let index = 0; index < 600; index++) expect((await register()).status).toBe(201);
		let refused = await register();
		expect(refused.status).toBe(429);
		expect(refused.headers.get("retry-after")).toBe("60");
		clock.advance(60_001);
		expect((await register()).status).toBe(201);
	});

	it("answers an approval body that is too large with 413, as every OAuth body", async () => {
		let { register, signIn, consent, authorizePath, handle } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let large = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve", padding: "p".repeat(17_000) }, {
				cookie,
				origin: ORIGIN,
			}),
		);
		expect(large.status).toBe(413);
		expect(large.headers.get("content-type")).toStartWith("text/html");
	});

	it("answers a forgotten grant's code and refresh token invalid_grant, and never revives it", async () => {
		let { register, connect, handle, refresh, mcp, auth, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		expect(
			(await handle("/oauth/revoke", form({ client_id: clientId, token: tokens.refresh_token })))
				.status,
		)
			.toBe(200);
		clock.advance(1_000);
		expect(await auth.oauth!.sweep()).toBeGreaterThanOrEqual(1);
		expect(await (await refresh(clientId, tokens.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});
		let replayed = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code: tokens.code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
			}),
		);
		expect(await replayed.json()).toMatchObject({ error: "invalid_grant" });
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
		// A new approval of the same app is a new grant, under a new id.
		let again = await connect(clientId);
		expect(again.refresh_token.slice(0, 46)).not.toBe(tokens.refresh_token.slice(0, 46));
		expect((await mcp(again.access_token, LIST)).status).toBe(200);
	});
});

const AGENT = `${ORIGIN}/api/v1/agent`;
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

type DeviceStart = {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete: string;
	expires_in: number;
	interval: number;
};

/** The device grant, driven as a device client and a person in a browser drive it. */
function deviceFlow(harness: ReturnType<typeof setup>) {
	let { handle } = harness;

	async function registerDevice(body: Record<string, unknown> = {}): Promise<string> {
		let response = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Terminal client",
				grant_types: [DEVICE, "refresh_token"],
				...body,
			}),
		});
		expect(response.status).toBe(201);
		return ((await response.json()) as { client_id: string }).client_id;
	}

	async function start(
		clientId: string,
		values: Record<string, string> = {},
	): Promise<DeviceStart> {
		let response = await handle(
			"/oauth/device_authorization",
			form({ client_id: clientId, resource: AGENT, ...values }),
		);
		expect(response.status).toBe(200);
		return (await response.json()) as DeviceStart;
	}

	function poll(clientId: string, deviceCode: string): Promise<Response> {
		return handle(
			"/oauth/token",
			form({ grant_type: DEVICE, client_id: clientId, device_code: deviceCode }),
		);
	}

	/**
	 * Opens the verification address with the code, signs in through GitHub as `github.account`, and
	 * comes back to the code entry page: the browser's login and that page.
	 */
	async function signInAt(complete: string): Promise<{ cookie: string; page: Response }> {
		let opened = await handle(new URL(complete).pathname + new URL(complete).search);
		expect(opened.status).toBe(303);
		let kept = cookies(opened).find(value => value.startsWith("__Host-chopin_oauth_device="))!;
		let started = await handle(opened.headers.get("location")!, { headers: { cookie: kept } });
		expect(started.status).toBe(302);
		let state = new URL(started.headers.get("location")!).searchParams.get("state")!;
		let attempt = cookies(started).find(value => value.startsWith("__Host-chopin_oauth_state="))!;
		let device = cookies(started).find(value => value.startsWith("__Host-chopin_oauth_device="))!;
		let back = await handle(`/auth/github/callback?code=code&state=${state}`, {
			headers: { cookie: attempt },
		});
		let cookie = cookies(back).find(value => value.startsWith("__Host-chopin_session="))!;
		let page = await handle(back.headers.get("location")!, {
			headers: { cookie: `${cookie}; ${device}` },
		});
		return { cookie, page };
	}

	/** The consent page's hidden fields for `userCode`, posted from the entry page by the login `cookie`. */
	async function lookUp(cookie: string, userCode: string): Promise<Record<string, string>> {
		let page = await handle(
			"/oauth/device",
			form({ user_code: userCode }, { cookie, origin: ORIGIN }),
		);
		expect(page.status).toBe(200);
		return hiddenFormFields(await page.text());
	}

	function decide(
		cookie: string,
		fields: Record<string, string>,
		decision: string,
	): Promise<Response> {
		return handle(
			"/oauth/device/decide",
			form({ ...fields, decision }, { cookie, origin: ORIGIN }),
		);
	}

	/** A device client signed in by a person who approved its code: its tokens and the person's login. */
	async function connected(clientId: string) {
		let started = await start(clientId);
		let { cookie } = await signInAt(started.verification_uri_complete);
		let approved = await decide(cookie, await lookUp(cookie, started.user_code), "approve");
		expect(approved.status).toBe(200);
		let token = await poll(clientId, started.device_code);
		expect(token.status).toBe(200);
		let tokens = (await token.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
		};
		return { ...tokens, cookie, started };
	}

	return { registerDevice, start, poll, signInAt, lookUp, decide, connected };
}

describe("the device authorization grant and the agent link resource", () => {
	it("describes the agent link as a resource of its own, which this Chopin issues tokens for", async () => {
		let { handle } = setup();
		let response = await handle("/.well-known/oauth-protected-resource/api/v1/agent");
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
		expect(await response.json()).toEqual({
			resource: AGENT,
			authorization_servers: [ORIGIN],
			scopes_supported: ["planner:attach"],
			bearer_methods_supported: ["header"],
			resource_name: "Chopin agent link",
		});
	});

	it("signs a device in once a person approves its code in a fresh sign-in, and redeems it once", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		expect(started.device_code).toMatch(/^chopin_dc_[A-Za-z0-9_-]{43}$/);
		expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
		expect(started.verification_uri).toBe(`${ORIGIN}/oauth/device`);
		expect(started.verification_uri_complete).toBe(
			`${ORIGIN}/oauth/device?user_code=${started.user_code}`,
		);
		expect([started.expires_in, started.interval]).toEqual([600, 5]);

		let pending = await device.poll(clientId, started.device_code);
		expect(pending.status).toBe(400);
		expect(await pending.json()).toMatchObject({ error: "authorization_pending" });
		let early = await device.poll(clientId, started.device_code);
		expect(await early.json()).toMatchObject({ error: "slow_down", interval: 10 });

		let { cookie, page } = await device.signInAt(started.verification_uri_complete);
		expect(page.status).toBe(200);
		// The code the address brought fills the form; the page itself carries it in no address.
		expect(await page.text()).toContain(`value="${started.user_code}"`);
		let fields = await device.lookUp(cookie, started.user_code.toLowerCase().replace("-", " "));
		expect(Object.keys(fields).toSorted()).toEqual(["consent", "request", "user_code"]);
		expect((await device.decide(cookie, fields, "approve")).status).toBe(200);

		harness.clock.advance(10_000);
		let token = await device.poll(clientId, started.device_code);
		expect(token.status).toBe(200);
		let tokens = (await token.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
		};
		expect(tokens.scope).toBe("planner:attach");
		let person = await harness.auth.oauth!.accept(tokens.access_token, AGENT);
		expect(person?.user.login).toBe("alice");
		// Issued for the agent link alone: /mcp refuses it.
		expect((await harness.mcp(tokens.access_token, LIST)).status).toBe(401);
		expect(await harness.auth.oauth!.accept(tokens.access_token)).toBeUndefined();

		// A device code redeemed twice: the grant ends, and its refresh token with it.
		let again = await device.poll(clientId, started.device_code);
		expect(await again.json()).toMatchObject({ error: "invalid_grant" });
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeUndefined();
		expect((await harness.refresh(clientId, tokens.refresh_token)).status).toBe(400);
	});

	it("signs no device in while GitHub's answer about its person is pending, and changes nothing meanwhile", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		// Approved, then GitHub can't confirm the person before the device polls: the poll waits.
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let fields = await device.lookUp(cookie, started.user_code);
		expect((await device.decide(cookie, fields, "approve")).status).toBe(200);
		harness.clock.advance(10_000);
		await harness.storage.githubRefusals.pend("U_alice", harness.clock.now, "check-failed");
		let held = await device.poll(clientId, started.device_code);
		expect(held.status).toBe(503);
		expect(held.headers.get("retry-after")).toBe("60");
		expect(await held.json()).toMatchObject({ error: "temporarily_unavailable" });
		// Once GitHub confirms the person, the same code still redeems, once.
		harness.clock.advance(10_000);
		await harness.storage.githubRefusals.settle("U_alice", harness.clock.now);
		let token = await device.poll(clientId, started.device_code);
		expect(token.status).toBe(200);
		// And while pending, no device code is approved: the page says to try again.
		await harness.storage.githubRefusals.pend("U_alice", harness.clock.now, "check-failed");
		let next = await device.start(clientId);
		let fresh = await device.signInAt(next.verification_uri_complete);
		let asked = await device.lookUp(fresh.cookie, next.user_code);
		let decided = await device.decide(fresh.cookie, asked, "approve");
		expect(decided.status).toBe(503);
		expect(await decided.text()).toContain("couldn&#39;t confirm");
	});

	it("names an app that gave no name in lower case inside the page's question, and tells /mcp an agent link token is for another service", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice({ client_name: undefined });
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let shown = await harness.handle("/oauth/device", {
			method: "POST",
			headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ user_code: started.user_code }),
		});
		let page = await shown.text();
		expect(page).toContain("<h1>Connect an unnamed app on another device?</h1>");
		expect(page).toContain("<title>Connect an unnamed app");
		let fields = await device.lookUp(cookie, started.user_code);
		expect((await device.decide(cookie, fields, "approve")).status).toBe(200);
		harness.clock.advance(10_000);
		let tokens = (await (await device.poll(clientId, started.device_code)).json()) as {
			access_token: string;
		};
		let refused = await harness.mcp(tokens.access_token, LIST);
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain("or is for another of its services");
	});

	it("never signs in a device whose code the person cancelled", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let fields = await device.lookUp(cookie, started.user_code);
		expect((await device.decide(cookie, fields, "deny")).status).toBe(200);
		expect(await (await device.poll(clientId, started.device_code)).json())
			.toMatchObject({ error: "access_denied" });
		// Decided once: approving the same page afterwards changes nothing.
		let late = await device.decide(cookie, fields, "approve");
		expect(late.status).toBe(400);
		expect(await (await device.poll(clientId, started.device_code)).json())
			.toMatchObject({ error: "access_denied" });
	});

	it("tells a person their cancel changed nothing when another browser decided first", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let alice = await device.signInAt(started.verification_uri_complete);
		let aliceFields = await device.lookUp(alice.cookie, started.user_code);
		let other = await device.signInAt(started.verification_uri_complete);
		let otherFields = await device.lookUp(other.cookie, started.user_code);
		expect((await device.decide(other.cookie, otherFields, "approve")).status).toBe(200);
		let late = await device.decide(alice.cookie, aliceFields, "deny");
		expect(late.status).toBe(400);
		expect(await late.text()).toContain("can&#39;t be decided any more");
		harness.clock.advance(5_000);
		expect((await device.poll(clientId, started.device_code)).status).toBe(200);
	});

	it("answers a decision without this login's consent the same, whether or not its code is waiting", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let answers: string[] = [];
		for (let userCode of [started.user_code, "BBBB-BBBB"]) {
			let response = await device.decide(cookie, {
				user_code: userCode,
				consent: "made-up",
				request: "made-up",
			}, "approve");
			answers.push(`${response.status} ${await response.text()}`);
		}
		expect(answers[0]).toStartWith("403 ");
		expect(answers[1]).toBe(answers[0]!);
		expect(await (await device.poll(clientId, started.device_code)).json())
			.toMatchObject({ error: "authorization_pending" });
	});

	it("counts code lookups made at once against the same five", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let started = await device.start(await device.registerDevice());
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let statuses = await Promise.all(
			Array.from(
				{ length: 12 },
				() =>
					harness.handle(
						"/oauth/device",
						form({ user_code: "BBBB-BBBB" }, { cookie, origin: ORIGIN }),
					).then(
						response => response.status,
					),
			),
		);
		expect(statuses.filter(status => status === 400)).toHaveLength(5);
		expect(statuses.filter(status => status === 429)).toHaveLength(7);
	});

	it("keeps an agent link grant's scope through a refresh that names it, or names nothing", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let first = await device.connected(clientId);
		let named = await harness.handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: first.refresh_token,
				scope: "planner:attach",
			}),
		);
		expect(named.status).toBe(200);
		let narrowed = (await named.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
		};
		expect(narrowed.scope).toBe("planner:attach");
		expect((await harness.auth.oauth!.accept(narrowed.access_token, AGENT))?.scopes).toEqual([
			"planner:attach",
		]);
		expect((await harness.mcp(narrowed.access_token, LIST)).status).toBe(401);
		let plain = await harness.refresh(clientId, narrowed.refresh_token);
		let kept = (await plain.json()) as { access_token: string; scope: string };
		expect(kept.scope).toBe("planner:attach");
		expect((await harness.auth.oauth!.accept(kept.access_token, AGENT))?.scopes).toEqual([
			"planner:attach",
		]);
	});

	it("expires a code after ten minutes: nobody can approve it, and polling says so", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		let fields = await device.lookUp(cookie, started.user_code);
		harness.clock.advance(600_000);
		expect((await device.decide(cookie, fields, "approve")).status).toBe(400);
		expect(await (await device.poll(clientId, started.device_code)).json())
			.toMatchObject({ error: "expired_token" });
	});

	it("takes an approval only with the consent page this same login was shown", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let alice = await device.signInAt(started.verification_uri_complete);
		let fields = await device.lookUp(alice.cookie, started.user_code);
		harness.github.account = { id: "U_carol", login: "carol", avatarUrl: "" };
		let carol = await device.signInAt(started.verification_uri_complete);
		let refused = await device.decide(carol.cookie, fields, "approve");
		expect(refused.status).toBe(403);
		expect(await (await device.poll(clientId, started.device_code)).json())
			.toMatchObject({ error: "authorization_pending" });
		// Without Chopin's own origin, nothing is decided either.
		let foreign = await harness.handle(
			"/oauth/device/decide",
			form({ ...fields, decision: "approve" }, {
				cookie: alice.cookie,
				origin: "https://evil.test",
			}),
		);
		expect(foreign.status).toBe(403);
	});

	it("lets a login enter five codes that match nothing in ten minutes, then asks it to wait", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		for (let attempt = 0; attempt < 5; attempt++) {
			let wrong = await harness.handle(
				"/oauth/device",
				form({ user_code: "BBBB-BBBB" }, { cookie, origin: ORIGIN }),
			);
			expect(wrong.status).toBe(400);
		}
		let blocked = await harness.handle(
			"/oauth/device",
			form({ user_code: started.user_code }, { cookie, origin: ORIGIN }),
		);
		expect(blocked.status).toBe(429);
		// Counted per login: another browser login enters the same code at once.
		let other = await device.signInAt(started.verification_uri_complete);
		expect(Object.keys(await device.lookUp(other.cookie, started.user_code))).toContain("consent");
	});

	it("ends a device's grant when the browser login that approved it signs out", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let tokens = await device.connected(clientId);
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeDefined();
		let out = await harness.handle("/auth/logout", {
			method: "POST",
			headers: { cookie: tokens.cookie, origin: ORIGIN },
		});
		expect(out.status).toBe(204);
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeUndefined();
		expect((await harness.refresh(clientId, tokens.refresh_token)).status).toBe(400);
	});

	it("registers a device-only client without redirects, which can't use the browser flow", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		expect(clientId.length).toBeLessThanOrEqual(1_024);
		let page = await harness.handle(
			harness.authorizePath(clientId, {}, await challengeOf(VERIFIER)),
		);
		expect(page.status).toBe(400);
		expect(await page.text()).toContain("isn&#39;t one it registered");
		for (
			let body of [
				{ grant_types: [DEVICE], redirect_uris: [REDIRECT] },
				{ grant_types: [DEVICE], response_types: ["code"] },
				{ grant_types: ["refresh_token"] },
				{ grant_types: [DEVICE, "implicit"] },
			]
		) {
			let answer = await harness.handle("/oauth/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect([body, answer.status]).toEqual([body, 400]);
		}
		// A browser-flow client may not start a device sign-in.
		let browser = await harness.register();
		let refused = await harness.handle(
			"/oauth/device_authorization",
			form({ client_id: browser, resource: AGENT }),
		);
		expect(await refused.json()).toMatchObject({ error: "unauthorized_client" });
		let unknown = await harness.handle(
			"/oauth/device_authorization",
			form({ client_id: "nobody", resource: AGENT }),
		);
		expect(unknown.status).toBe(401);
		let target = await harness.handle(
			"/oauth/device_authorization",
			form({ client_id: clientId, resource: `${ORIGIN}/elsewhere` }),
		);
		expect(await target.json()).toMatchObject({ error: "invalid_target" });
	});

	it("keeps the user code off the verification page's address", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let started = await device.start(await device.registerDevice());
		let opened = await harness.handle(`/oauth/device?user_code=${started.user_code}`);
		expect(opened.status).toBe(303);
		expect(opened.headers.get("location")).not.toContain(started.user_code);
		expect(opened.headers.get("referrer-policy")).toBe("no-referrer");
	});

	it("signs an app in to the agent link through the browser flow, and refreshes it there", async () => {
		let harness = setup();
		let clientId = await harness.register();
		let challenge = await challengeOf(VERIFIER);
		let path = harness.authorizePath(
			clientId,
			{ resource: AGENT, scope: "documents:write" },
			challenge,
		);
		let { cookie, resume, response } = await harness.signIn(path);
		let fields = await harness.consent(response.headers.get("location")!, `${cookie}; ${resume}`);
		expect(fields.scope).toBe("planner:attach");
		let approved = await harness.handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let token = await harness.handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
				resource: AGENT,
			}),
		);
		let tokens = (await token.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
		};
		expect(tokens.scope).toBe("planner:attach");
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeDefined();
		let refreshed = await harness.refresh(clientId, tokens.refresh_token);
		expect(refreshed.status).toBe(200);
		let next = (await refreshed.json()) as { access_token: string };
		expect(await harness.auth.oauth!.accept(next.access_token, AGENT)).toBeDefined();
	});
});

describe("Connected apps", () => {
	async function grants(handle: ReturnType<typeof setup>["handle"], cookie: string) {
		let response = await handle("/api/oauth/grants", { headers: { cookie } });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		return ((await response.json()) as { grants: Record<string, unknown>[] }).grants;
	}

	it("lists the apps that can act for the signed-in person, and nothing secret", async () => {
		let { register, connect, handle, storage, github, clock } = setup();
		let clientId = await register();
		let first = await connect(clientId);
		clock.advance(60_000);
		let second = await connect(clientId, "documents:read");
		let ended = await connect(clientId);
		await handle("/oauth/revoke", form({ client_id: clientId, token: ended.refresh_token }));
		// A code nobody redeemed yet, and a grant past its 90 days, can't act for her.
		let pending = (await storage.oauth.list("U_alice"))[0]!;
		let client = (await storage.oauth.client(pending.clientId))!;
		await storage.oauth.approve({
			...pending,
			id: crypto.randomUUID(),
			codeHash: crypto.getRandomValues(new Uint8Array(32)),
			generation: 0,
			codeExpiresAt: new Date(clock.now.getTime() + 60_000),
		}, client);
		let old = crypto.randomUUID();
		await storage.oauth.approve({
			...pending,
			id: old,
			codeHash: crypto.getRandomValues(new Uint8Array(32)),
			generation: 0,
			createdAt: new Date(clock.now.getTime() - 91 * 24 * 60 * 60_000),
			codeExpiresAt: new Date(clock.now.getTime() + 60_000),
		}, client);
		expect(await storage.oauth.redeem(old, clock.now)).toBe(true);
		github.account = { id: "U_bob", login: "bob", avatarUrl: "" };
		await connect(clientId);

		let listed = await grants(handle, first.cookie);
		let approvedFirst = "2026-09-01T09:00:00.000Z";
		let approvedSecond = "2026-09-01T09:01:00.000Z";
		expect(listed).toEqual([
			{
				id: expect.any(String),
				name: "Atomic",
				redirectHost: "127.0.0.1:43123",
				loopback: true,
				scopes: ["documents:read"],
				approvedAt: approvedSecond,
				lastUsedAt: approvedSecond,
				thisSession: false,
				acknowledged: false,
			},
			{
				id: expect.any(String),
				name: "Atomic",
				redirectHost: "127.0.0.1:43123",
				loopback: true,
				scopes: ["documents:read", "documents:write"],
				approvedAt: approvedFirst,
				lastUsedAt: approvedFirst,
				thisSession: true,
				acknowledged: false,
			},
		]);
		expect((await grants(handle, second.cookie)).map(grant => grant.thisSession)).toEqual([
			true,
			false,
		]);
		expect((await handle("/api/oauth/grants")).status).toBe(401);
	});

	it("disconnects one of the person's apps at once, asked from Chopin's own page", async () => {
		let { register, connect, handle, mcp, refresh, github } = setup();
		let clientId = await register();
		let alice = await connect(clientId);
		let renewed = (await (await refresh(clientId, alice.refresh_token)).json()) as {
			refresh_token: string;
			access_token: string;
		};
		github.account = { id: "U_bob", login: "bob", avatarUrl: "" };
		let bob = await connect(clientId);
		let [aliceGrant] = await grants(handle, alice.cookie);
		let [bobGrant] = await grants(handle, bob.cookie);
		let disconnect = (id: string, headers: Record<string, string>) =>
			handle(`/api/oauth/grants/${id}`, { method: "DELETE", headers });

		let foreignPage: Record<string, string>[] = [
			{ cookie: alice.cookie },
			{ cookie: alice.cookie, origin: "https://evil.test" },
		];
		for (let headers of foreignPage) {
			let refused = await disconnect(aliceGrant!.id as string, headers);
			expect(refused.status).toBe(403);
		}
		expect((await disconnect(aliceGrant!.id as string, { origin: ORIGIN })).status).toBe(401);
		// Another person's app, and one that never existed, look the same and stay as they were.
		let foreign = await disconnect(bobGrant!.id as string, {
			cookie: alice.cookie,
			origin: ORIGIN,
		});
		let unknown = await disconnect(crypto.randomUUID(), { cookie: alice.cookie, origin: ORIGIN });
		expect(foreign.status).toBe(404);
		expect(unknown.status).toBe(404);
		expect(await foreign.json()).toEqual(await unknown.json());
		expect((await mcp(bob.access_token, LIST)).status).toBe(200);
		expect((await mcp(renewed.access_token, LIST)).status).toBe(200);

		let ended = await disconnect(aliceGrant!.id as string, {
			cookie: alice.cookie,
			origin: ORIGIN,
		});
		expect(ended.status).toBe(204);
		expect((await mcp(renewed.access_token, LIST)).status).toBe(401);
		// Every refresh token of it is refused, the predecessor still inside its minute of grace too.
		expect(await (await refresh(clientId, alice.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});
		expect(await (await refresh(clientId, renewed.refresh_token)).json()).toMatchObject({
			error: "invalid_grant",
		});
		expect(await grants(handle, alice.cookie)).toEqual([]);
		// A retry after a lost answer is answered the same.
		expect(
			(await disconnect(aliceGrant!.id as string, { cookie: alice.cookie, origin: ORIGIN })).status,
		).toBe(204);
		expect((await mcp(bob.access_token, LIST)).status).toBe(200);
		// Connecting the app again is a new grant: nothing of the one disconnected comes back.
		github.account = { id: "U_alice", login: "alice", avatarUrl: "" };
		let again = await connect(clientId);
		let [reconnected] = await grants(handle, again.cookie);
		expect(reconnected!.id).not.toBe(aliceGrant!.id);
		expect((await refresh(clientId, renewed.refresh_token)).status).toBe(400);
		expect((await mcp(renewed.access_token, LIST)).status).toBe(401);
	});

	it("lists, acknowledges and disconnects an app signed in to the agent link, as one at /mcp", async () => {
		let harness = setup();
		let clientId = await harness.register();
		let path = harness.authorizePath(clientId, { resource: AGENT }, await challengeOf(VERIFIER));
		let { cookie, resume, response } = await harness.signIn(path);
		let fields = await harness.consent(response.headers.get("location")!, `${cookie}; ${resume}`);
		let approved = await harness.handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let tokens = (await (await harness.handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
				resource: AGENT,
			}),
		)).json()) as { access_token: string; refresh_token: string };
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeDefined();
		let [listed, ...more] = await grants(harness.handle, cookie);
		expect(more).toEqual([]);
		expect(listed).toMatchObject({ scopes: ["planner:attach"], acknowledged: false });
		let id = listed!.id as string;
		let acknowledged = await harness.handle(`/api/oauth/grants/${id}/acknowledge`, {
			method: "POST",
			headers: { cookie, origin: ORIGIN },
		});
		// The approving session acknowledges nothing; the app is still listed.
		expect(acknowledged.status).toBe(409);
		let ended = await harness.handle(`/api/oauth/grants/${id}`, {
			method: "DELETE",
			headers: { cookie, origin: ORIGIN },
		});
		expect(ended.status).toBe(204);
		expect(await harness.auth.oauth!.accept(tokens.access_token, AGENT)).toBeUndefined();
		expect(await grants(harness.handle, cookie)).toEqual([]);
	});

	it("tells every session of the person about a new app until one of them acknowledges it", async () => {
		let { register, connect, handle, mcp, signIn, github } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let { cookie: elsewhere } = await signIn("/auth/github");
		let [seen] = await grants(handle, elsewhere);
		expect(seen).toMatchObject({ thisSession: false, acknowledged: false });
		let acknowledge = (id: string, headers: Record<string, string>) =>
			handle(`/api/oauth/grants/${id}/acknowledge`, { method: "POST", headers });

		expect((await acknowledge(seen!.id as string, { cookie: elsewhere })).status).toBe(403);
		expect((await acknowledge(seen!.id as string, { origin: ORIGIN })).status).toBe(401);
		github.account = { id: "U_bob", login: "bob", avatarUrl: "" };
		let { cookie: bob } = await signIn("/auth/github");
		expect((await acknowledge(seen!.id as string, { cookie: bob, origin: ORIGIN })).status).toBe(
			404,
		);
		// The browser that approved it saw the consent page: the notice is for her other sessions.
		let approving = await acknowledge(seen!.id as string, {
			cookie: tokens.cookie,
			origin: ORIGIN,
		});
		expect(approving.status).toBe(409);
		expect((await grants(handle, tokens.cookie))[0]).toMatchObject({
			thisSession: true,
			acknowledged: false,
		});

		let acknowledged = await acknowledge(seen!.id as string, { cookie: elsewhere, origin: ORIGIN });
		expect(acknowledged.status).toBe(204);
		expect((await grants(handle, tokens.cookie))[0]).toMatchObject({ acknowledged: true });
		expect((await grants(handle, elsewhere))[0]).toMatchObject({ acknowledged: true });
		// Seeing an app changes nothing it can do.
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);

		await handle(`/api/oauth/grants/${seen!.id}`, {
			method: "DELETE",
			headers: { cookie: elsewhere, origin: ORIGIN },
		});
		expect((await acknowledge(seen!.id as string, { cookie: elsewhere, origin: ORIGIN })).status)
			.toBe(404);
	});

	it("lists an app whose authorization named no redirect, with its one registered redirect's host", async () => {
		let { register, handle, authorizePath, signIn, consent } = setup();
		let clientId = await register("http://127.0.0.1:43123/callback");
		let url = new URL(authorizePath(clientId, {}, await challengeOf(VERIFIER)), ORIGIN);
		url.searchParams.delete("redirect_uri");
		let bare = url.pathname + url.search;
		let { cookie } = await signIn(bare);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...await consent(bare, cookie), decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let redeemed = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code: new URL(approved.headers.get("location")!).searchParams.get("code")!,
				code_verifier: VERIFIER,
			}),
		);
		expect(redeemed.status).toBe(200);
		expect(await grants(handle, cookie)).toMatchObject([
			{ name: "Atomic", redirectHost: "127.0.0.1:43123", loopback: true, thisSession: true },
		]);
	});

	it("has no connected apps under local sign-in", async () => {
		let { handle } = setup({
			...CONFIG,
			local: { installation: "test", credentialsDir: "/nonexistent", port: 8787 },
		});
		expect((await handle("/api/oauth/grants")).status).toBe(404);
	});
});

describe("refresh tokens bound to a client's key with DPoP", () => {
	it("binds a grant to the key that redeemed its code: each refresh needs a proof by that key", async () => {
		let { register, connect, refresh, mcp, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let first = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		expect(first.token_type).toBe("Bearer");
		expect((await mcp(first.access_token, LIST)).status).toBe(200);

		// A stolen refresh token alone, or with a proof by another key, gets nothing and ends nothing.
		let stolen: Record<string, string>[] = [
			{},
			{ dpop: await proof(await proofKey(), clock.now) },
		];
		for (let headers of stolen) {
			let refused = await refresh(clientId, first.refresh_token, headers);
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
		}
		expect((await mcp(first.access_token, LIST)).status).toBe(200);

		let rotated = await refresh(clientId, first.refresh_token, {
			dpop: await proof(key, clock.now),
		});
		expect(rotated.status).toBe(200);
		let second = (await rotated.json()) as { refresh_token: string; token_type: string };
		expect(second.token_type).toBe("Bearer");
		expect(second.refresh_token).not.toBe(first.refresh_token);
		expect((await refresh(clientId, second.refresh_token)).status).toBe(400);
		expect(
			(await refresh(clientId, second.refresh_token, { dpop: await proof(key, clock.now) })).status,
		).toBe(200);
	});

	it("gives a lost answer's retry the same successor only with a proof by the grant's key", async () => {
		let { register, connect, refresh, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let first = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let second = (await (await refresh(clientId, first.refresh_token, {
			dpop: await proof(key, clock.now),
		})).json()) as { refresh_token: string };

		clock.advance(30_000);
		let copied = await refresh(clientId, first.refresh_token);
		expect(await copied.json()).toMatchObject({ error: "invalid_grant" });
		let retried = (await (await refresh(clientId, first.refresh_token, {
			dpop: await proof(key, clock.now),
		})).json()) as { refresh_token: string };
		expect(retried.refresh_token).toBe(second.refresh_token);

		// Two refreshes at once, each with its own proof, both get the one successor.
		let [a, b] = await Promise.all([
			refresh(clientId, second.refresh_token, { dpop: await proof(key, clock.now) }),
			refresh(clientId, second.refresh_token, { dpop: await proof(key, clock.now) }),
		]);
		let [third, alsoThird] = await Promise.all([a.json(), b.json()]) as { refresh_token: string }[];
		expect(third!.refresh_token).toBe(alsoThird!.refresh_token);
	});

	it("still ends a bound grant when its key brings back an older refresh token", async () => {
		let { register, connect, refresh, mcp, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let first = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let latest = first.refresh_token;
		for (let step = 0; step < 2; step++) {
			let rotated = await refresh(clientId, latest, { dpop: await proof(key, clock.now) });
			latest = ((await rotated.json()) as { refresh_token: string }).refresh_token;
		}
		// Without the key the old token changes nothing; with it, the reuse ends the grant.
		expect((await refresh(clientId, first.refresh_token)).status).toBe(400);
		expect((await mcp(first.access_token, LIST)).status).toBe(200);
		let reused = await refresh(clientId, first.refresh_token, {
			dpop: await proof(key, clock.now),
		});
		expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
		expect((await mcp(first.access_token, LIST)).status).toBe(401);
		expect(
			(await refresh(clientId, latest, { dpop: await proof(key, clock.now) })).status,
		).toBe(400);
	});

	it("refuses a proof used before, at any server sharing the storage, and changes nothing", async () => {
		let storage = new MemoryStorage();
		let { register, connect, refresh, clock } = setup(CONFIG, undefined, storage);
		let other = setup(CONFIG, undefined, storage);
		let clientId = await register();
		let key = await proofKey();
		let used = await proof(key, clock.now);
		let first = await connect(clientId, undefined, { dpop: used });

		for (let replay of [refresh, other.refresh]) {
			let refused = await replay(clientId, first.refresh_token, { dpop: used });
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({ error: "invalid_dpop_proof" });
		}
		let fresh = await proof(key, clock.now);
		expect((await other.refresh(clientId, first.refresh_token, { dpop: fresh })).status).toBe(
			200,
		);
		// The same proof again, within the minute in which a lost answer may be asked for again.
		let again = await refresh(clientId, first.refresh_token, { dpop: fresh });
		expect(await again.json()).toMatchObject({ error: "invalid_dpop_proof" });
		expect(
			(await refresh(clientId, first.refresh_token, { dpop: await proof(key, clock.now) })).status,
		).toBe(200);
	});

	it("refuses a proof for another request, out of its time, or not signed as RFC 9449 asks", async () => {
		let { register, connect, handle, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let now = clock.now;
		let seconds = Math.floor(now.getTime() / 1_000);
		let { privateKey: hmacKey } = { privateKey: new TextEncoder().encode("k".repeat(32)) };
		let p384 = await generateKeyPair("ES384", { extractable: true });
		let privateJwk = await exportJWK(key.privateKey);
		let cases: [string, string | Promise<string>][] = [
			["htm", proof(key, now, { htm: "GET" })],
			["htu path", proof(key, now, { htu: `${ORIGIN}/oauth/authorize` })],
			["htu origin", proof(key, now, { htu: "https://elsewhere.test/oauth/token" })],
			["iat old", proof(key, now, { iat: seconds - 300 })],
			["iat ahead", proof(key, now, { iat: seconds + 301 })],
			["iat missing", proof(key, now, { iat: undefined })],
			["jti missing", proof(key, now, { jti: undefined })],
			["jti long", proof(key, now, { jti: "j".repeat(257) })],
			["jti empty", proof(key, now, { jti: "" })],
			["htu not a URL", proof(key, now, { htu: "::" })],
			["over 4 KB", proof(key, now, { note: "n".repeat(4_096) })],
			["typ", proof(key, now, {}, { typ: "JWT" })],
			["jwk missing", proof(key, now, {}, { jwk: undefined })],
			["private jwk", proof(key, now, {}, { jwk: privateJwk })],
			["other key", proof(key, now, {}, { jwk: (await proofKey()).jwk })],
			[
				"P-384 under ES256",
				new SignJWT({ jti: "a", htm: "POST", htu: `${ORIGIN}/oauth/token`, iat: seconds })
					.setProtectedHeader({
						alg: "ES384",
						typ: "dpop+jwt",
						jwk: await exportJWK(p384.publicKey),
					})
					.sign(p384.privateKey),
			],
			[
				"HS256",
				new SignJWT({ jti: "a", htm: "POST", htu: `${ORIGIN}/oauth/token`, iat: seconds })
					.setProtectedHeader({ alg: "HS256", typ: "dpop+jwt", jwk: key.jwk })
					.sign(hmacKey),
			],
			[
				"none",
				`${
					Buffer.from(JSON.stringify({ alg: "none", typ: "dpop+jwt", jwk: key.jwk })).toString(
						"base64url",
					)
				}.${
					Buffer.from(
						JSON.stringify({ jti: "a", htm: "POST", htu: `${ORIGIN}/oauth/token`, iat: seconds }),
					).toString("base64url")
				}.`,
			],
			["two values", Promise.all([proof(key, now), proof(key, now)]).then(both => both.join(", "))],
			["garbled", "not-a-jwt"],
		];
		for (let [name, value] of cases) {
			let response = await handle(
				"/oauth/token",
				form({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: tokens.refresh_token,
				}, { dpop: await value }),
			);
			expect([name, response.status, ((await response.json()) as { error: string }).error])
				.toEqual([name, 400, "invalid_dpop_proof"]);
		}
		// None of them changed the grant, and a query on the address is no part of htu.
		let fine = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
			}, {
				dpop: await proof(key, now, { htu: `${ORIGIN}/oauth/token?x=1#y`, iat: seconds - 299 }),
			}),
		);
		expect(fine.status).toBe(200);
		// The edges themselves: just under five minutes old, five minutes ahead, and a jti of 256
		// characters. Five minutes old is too old: the window ends before it.
		let latest = ((await fine.json()) as { refresh_token: string }).refresh_token;
		for (let claims of [{ iat: seconds - 299 }, { iat: seconds + 300 }, { jti: "j".repeat(256) }]) {
			let edge = await handle(
				"/oauth/token",
				form({ grant_type: "refresh_token", client_id: clientId, refresh_token: latest }, {
					dpop: await proof(key, now, claims),
				}),
			);
			expect([claims, edge.status]).toEqual([claims, 200]);
			latest = ((await edge.json()) as { refresh_token: string }).refresh_token;
		}
	});

	it("binds a grant redeemed by a device code to the key its proof came with", async () => {
		let harness = setup();
		let device = deviceFlow(harness);
		let clientId = await device.registerDevice();
		let started = await device.start(clientId);
		let { cookie } = await device.signInAt(started.verification_uri_complete);
		expect(
			(await device.decide(cookie, await device.lookUp(cookie, started.user_code), "approve"))
				.status,
		).toBe(200);
		let key = await proofKey();
		let redemptionProof = await proof(key, harness.clock.now);
		let redeemed = await harness.handle(
			"/oauth/token",
			form({ grant_type: DEVICE, client_id: clientId, device_code: started.device_code }, {
				dpop: redemptionProof,
			}),
		);
		expect(redeemed.status).toBe(200);
		let tokens = (await redeemed.json()) as { refresh_token: string; token_type: string };
		expect(tokens.token_type).toBe("Bearer");
		// The device code's key, not the token alone, refreshes it, and a refusal changes nothing.
		let bare = await harness.refresh(clientId, tokens.refresh_token);
		expect(await bare.json()).toMatchObject({ error: "invalid_grant" });
		let other = await harness.handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
			}, {
				dpop: await proof(await proofKey(), harness.clock.now),
			}),
		);
		expect(await other.json()).toMatchObject({ error: "invalid_grant" });
		let bound = await harness.handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
			}, {
				dpop: await proof(key, harness.clock.now),
			}),
		);
		expect(bound.status).toBe(200);
		let latest = ((await bound.json()) as { refresh_token: string }).refresh_token;

		// The device code sent again with the proof that redeemed it is refused as a reused proof, and
		// changes nothing: the grant stands.
		let replayed = await harness.handle(
			"/oauth/token",
			form({ grant_type: DEVICE, client_id: clientId, device_code: started.device_code }, {
				dpop: redemptionProof,
			}),
		);
		expect(await replayed.json()).toMatchObject({ error: "invalid_dpop_proof" });
		let still = await harness.handle(
			"/oauth/token",
			form({ grant_type: "refresh_token", client_id: clientId, refresh_token: latest }, {
				dpop: await proof(key, harness.clock.now),
			}),
		);
		expect(still.status).toBe(200);
		// With a new proof, a second redemption still ends the grant, as a reused code does.
		let reused = await harness.handle(
			"/oauth/token",
			form({ grant_type: DEVICE, client_id: clientId, device_code: started.device_code }, {
				dpop: await proof(key, harness.clock.now),
			}),
		);
		expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
		let after = ((await still.json()) as { refresh_token: string }).refresh_token;
		let ended = await harness.handle(
			"/oauth/token",
			form({ grant_type: "refresh_token", client_id: clientId, refresh_token: after }, {
				dpop: await proof(key, harness.clock.now),
			}),
		);
		expect(await ended.json()).toMatchObject({ error: "invalid_grant" });
	});

	it("binds Ed25519 keys under either algorithm name", async () => {
		for (let alg of ["Ed25519", "EdDSA"] as const) {
			let { register, connect, refresh, clock } = setup();
			let clientId = await register();
			let key = await proofKey(alg);
			let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
			expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
			expect(
				(await refresh(clientId, tokens.refresh_token, { dpop: await proof(key, clock.now) }))
					.status,
			).toBe(200);
		}
	});

	it("leaves a grant started without a proof unbound, even when a later refresh sends one", async () => {
		let { register, connect, refresh, storage, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let key = await proofKey();
		let rotated = await refresh(clientId, tokens.refresh_token, {
			dpop: await proof(key, clock.now),
		});
		expect(rotated.status).toBe(200);
		let next = ((await rotated.json()) as { refresh_token: string }).refresh_token;
		expect((await refresh(clientId, next)).status).toBe(200);
		expect((await storage.oauth.list("U_alice"))[0]!.dpopJkt).toBeUndefined();
	});

	it("stores the key's RFC 7638 thumbprint on the grant", async () => {
		let { register, connect, storage, clock } = setup();
		let key = await proofKey();
		await connect(await register(), undefined, { dpop: await proof(key, clock.now) });
		expect((await storage.oauth.list("U_alice"))[0]!.dpopJkt).toBe(
			await calculateJwkThumbprint(key.jwk, "sha256"),
		);
	});

	it("revokes a bound grant by its refresh token only with a proof by its key", async () => {
		let { register, connect, handle, mcp, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let revoke = (token: string, headers: Record<string, string> = {}) =>
			handle("/oauth/revoke", form({ client_id: clientId, token }, headers));

		let keyless: Record<string, string>[] = [
			{},
			{ dpop: await proof(await proofKey(), clock.now, { htu: `${ORIGIN}/oauth/revoke` }) },
			{ dpop: await proof(key, clock.now) },
		];
		for (let headers of keyless) {
			let refused = await revoke(tokens.refresh_token, headers);
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({ error: "invalid_dpop_proof" });
		}
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);

		let revoked = await revoke(tokens.refresh_token, {
			dpop: await proof(key, clock.now, { htu: `${ORIGIN}/oauth/revoke` }),
		});
		expect(revoked.status).toBe(200);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);

		// Whoever holds a live access token can already act for its hour, so it revokes as before.
		let again = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		expect((await revoke(again.access_token)).status).toBe(200);
		expect((await mcp(again.access_token, LIST)).status).toBe(401);
	});

	it("spends no proof on a code that can't be redeemed any more", async () => {
		let { register, connect, signIn, consent, authorizePath, handle, mcp, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let path = authorizePath(clientId, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let exchange = (dpop: string) =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: VERIFIER,
					redirect_uri: "http://127.0.0.1:43123/callback",
				}, { dpop }),
			);
		clock.advance(61_000);
		let unused = await proof(key, clock.now);
		expect(await (await exchange(unused)).json()).toMatchObject({ error: "invalid_grant" });

		let ended = await connect(clientId, undefined, { dpop: unused });
		expect(
			(await handle("/oauth/revoke", form({ client_id: clientId, token: ended.access_token })))
				.status,
		).toBe(200);
		let alsoUnused = await proof(key, clock.now);
		let late = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code: ended.code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
			}, { dpop: alsoUnused }),
		);
		expect(await late.json()).toMatchObject({ error: "invalid_grant" });
		let next = await connect(clientId, undefined, { dpop: alsoUnused });
		expect((await mcp(next.access_token, LIST)).status).toBe(200);
	});

	it("refuses a proof whose time ran out while its request waited, and changes nothing", async () => {
		let { register, connect, refresh, storage, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let read = storage.oauth.grant.bind(storage.oauth);
		let write = storage.oauth.spendProof.bind(storage.oauth);
		let stall: "read" | "write" | undefined = "read";
		storage.oauth.grant = async id => {
			if (stall === "read") clock.advance(5 * 60_000 + 1_000);
			return read(id);
		};
		// The wait can come in the write that records the proof, too.
		storage.oauth.spendProof = async (digest, until) => {
			let spent = await write(digest, until);
			if (stall === "write") clock.advance(5 * 60_000 + 1_000);
			return spent;
		};
		for (let where of ["read", "write"] as const) {
			stall = where;
			let delayed = await refresh(clientId, tokens.refresh_token, {
				dpop: await proof(key, clock.now),
			});
			expect([where, await delayed.json()]).toMatchObject([where, {
				error: "invalid_dpop_proof",
			}]);
		}
		stall = undefined;
		let rotated = await refresh(clientId, tokens.refresh_token, {
			dpop: await proof(key, clock.now),
		});
		expect(rotated.status).toBe(200);
		expect(((await rotated.json()) as { refresh_token: string }).refresh_token).not.toBe(
			tokens.refresh_token,
		);
	});

	it("ends a bound grant when its code comes back, with or without the key, as a stolen code's might", async () => {
		let { register, connect, handle, mcp, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		// Whoever redeems first sets the key, so a second redemption may be the rightful client's.
		let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let again = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code: tokens.code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
			}),
		);
		expect(await again.json()).toMatchObject({ error: "invalid_grant" });
		expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
	});

	it("refuses an Ed25519 key anyone can sign for: a point of small order, or one not encoded canonically", async () => {
		let { register, connect, refresh, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		// The identity point: a zero signature over any message checks against it.
		let identity = "0100000000000000000000000000000000000000000000000000000000000000";
		for (
			let x of [
				identity,
				"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
				"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			]
		) {
			let forged = [
				encoded({
					alg: "Ed25519",
					typ: "dpop+jwt",
					jwk: { kty: "OKP", crv: "Ed25519", x: Buffer.from(x, "hex").toString("base64url") },
				}),
				encoded({
					jti: crypto.randomUUID(),
					htm: "POST",
					htu: `${ORIGIN}/oauth/token`,
					iat: Math.floor(clock.now.getTime() / 1_000),
				}),
				Buffer.concat([Buffer.from(identity, "hex"), Buffer.alloc(32)]).toString("base64url"),
			].join(".");
			let refused = await refresh(clientId, tokens.refresh_token, { dpop: forged });
			expect([x, await refused.json()]).toMatchObject([x, { error: "invalid_dpop_proof" }]);
		}
	});

	it("refuses a proof from the moment its window closes, before the store forgets it", async () => {
		let { register, connect, refresh, storage, clock } = setup();
		let clientId = await register();
		let key = await proofKey();
		let tokens = await connect(clientId, undefined, { dpop: await proof(key, clock.now) });
		let made = Math.floor(clock.now.getTime() / 1_000);
		clock.advance(made * 1_000 + 5 * 60_000 - clock.now.getTime() - 1);
		let last = await refresh(clientId, tokens.refresh_token, {
			dpop: await proof(key, clock.now, { iat: made }),
		});
		expect(last.status).toBe(200);
		clock.advance(1);
		let closed = await refresh(clientId, tokens.refresh_token, {
			dpop: await proof(key, clock.now, { iat: made }),
		});
		expect(await closed.json()).toMatchObject({ error: "invalid_dpop_proof" });
		// The store forgets a used proof a minute after its window closes, so a server whose clock is
		// up to a minute behind the one that sweeps still refuses it, right up to the boundary.
		let used = await proof(key, clock.now);
		let rotated =
			(await (await refresh(clientId, tokens.refresh_token, { dpop: used })).json()) as {
				refresh_token: string;
			};
		let closes = Math.floor(clock.now.getTime() / 1_000) * 1_000 + 5 * 60_000;
		for (let [swept, at] of [[closes + 60_000 - 1, closes - 1], [closes + 60_000, closes]]) {
			await storage.oauth.sweep(new Date(swept!));
			clock.advance(at! - clock.now.getTime());
			let again = await refresh(clientId, rotated.refresh_token, { dpop: used });
			expect([at! - closes, await again.json()]).toMatchObject([at! - closes, {
				error: "invalid_dpop_proof",
			}]);
		}
	});
});

const APP = "https://editor.example/oauth/client.json";
const APP_DOCUMENT = {
	client_id: APP,
	client_name: "Editor",
	redirect_uris: ["http://127.0.0.1/callback"],
	token_endpoint_auth_method: "none",
};

/**
 * Apps' metadata documents on a made-up internet: every host at one public address, each URL in
 * `served` answered with its document and `cache` as its Cache-Control.
 */
function hosted(
	served: Map<string, unknown>,
	fetched: string[] = [],
	cache = "max-age=60",
): DocumentFetching {
	return {
		lookup: async () => ["93.184.216.34"],
		connect: async url => {
			fetched.push(url.href);
			let document = served.get(url.href);
			return document === undefined
				? new Response("", { status: 404 })
				: Response.json(document, { headers: { "cache-control": cache } });
		},
	};
}

describe("apps that name themselves by the URL of their metadata document", () => {
	it("connects one, and its consent page says where its details came from", async () => {
		let fetched: string[] = [];
		let { connect, consent, signIn, authorizePath, handle, mcp, refresh, storage, clock } = setup(
			CONFIG,
			hosted(new Map([[APP, APP_DOCUMENT]]), fetched),
		);
		let path = authorizePath(APP, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let page = await (await handle(path, { headers: { cookie } })).text();
		expect(page).toContain("Connect Editor to Chopin?");
		expect(page).toContain("Chopin read this app's details from <strong>editor.example</strong>");
		expect(page).toContain("That address is on this computer");
		expect(Object.keys(await consent(path, cookie))).toContain("consent");

		let tokens = await connect(APP);
		expect((await mcp(tokens.access_token, LIST)).status).toBe(200);
		let [grant] = await storage.oauth.list("U_alice");
		expect(await storage.oauth.client(grant!.clientId)).toMatchObject({
			name: "Editor",
			redirectUris: ["http://127.0.0.1/callback"],
		});
		// One fetch served every page and approval within the minute its headers allow.
		expect(fetched).toEqual([APP]);

		clock.advance(10 * 60_000);
		let refreshed = await refresh(APP, tokens.refresh_token);
		expect(refreshed.status).toBe(200);
		// A refresh reads the grant, not the document.
		expect(fetched).toEqual([APP]);
	});

	it("answers with a page, never at a redirect, when the app's description can't be used", async () => {
		let cases: [DocumentFetching, number, string][] = [
			[
				hosted(new Map([[APP, { ...APP_DOCUMENT, client_id: "https://other.example/c.json" }]])),
				400,
				"names a client_id other than its own URL",
			],
			[hosted(new Map()), 400, "answered 404"],
			[
				{ ...hosted(new Map([[APP, APP_DOCUMENT]])), lookup: async () => ["10.0.0.7"] },
				400,
				"editor.example has an address that",
			],
			[
				{
					...hosted(new Map()),
					connect: async () => {
						throw new Error("connection refused");
					},
				},
				503,
				"reach editor.example. Try again in a minute.",
			],
		];
		for (let [documents, status, words] of cases) {
			let { handle, authorizePath } = setup(CONFIG, documents);
			let response = await handle(authorizePath(APP, {}, await challengeOf(VERIFIER)));
			expect(response.status).toBe(status);
			expect(response.headers.get("location")).toBeNull();
			expect(await response.text()).toContain(words);
		}
		let { handle, authorizePath } = setup(CONFIG, hosted(new Map([[APP, APP_DOCUMENT]])));
		let shaped = await handle(authorizePath("https://editor.example:8443/client.json"));
		expect(shaped.status).toBe(400);
		expect(shaped.headers.get("location")).toBeNull();
		// A web address over plain HTTP is no client ID Chopin reads, and the page says why.
		let plain = await handle(authorizePath("http://editor.example/client.json"));
		expect(plain.status).toBe(400);
		expect(plain.headers.get("location")).toBeNull();
		expect(await plain.text()).toContain("A client ID that is a web address must use HTTPS.");
	});

	it("approves only a redirect URI its document lists now, and each code keeps its own", async () => {
		let served = new Map<string, unknown>([[APP, APP_DOCUMENT]]);
		let { consent, signIn, authorizePath, handle, clock } = setup(CONFIG, hosted(served));
		let challenge = await challengeOf(VERIFIER);
		let loopback = "http://127.0.0.1:43123/callback";
		let web = "https://editor.example/callback";
		let first = authorizePath(APP, {}, challenge);
		let { cookie } = await signIn(first);
		let fields = await consent(first, cookie);
		clock.advance(59_000);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let loopbackCode = new URL(approved.headers.get("location")!).searchParams.get("code")!;

		// The app's document now lists only its web callback.
		served.set(APP, { ...APP_DOCUMENT, redirect_uris: [web] });
		clock.advance(2_000);
		let refused = await handle(first, { headers: { cookie } });
		expect(refused.status).toBe(400);
		expect(refused.headers.get("location")).toBeNull();
		let second = authorizePath(APP, { redirect_uri: web }, challenge);
		approved = await handle(
			"/oauth/authorize",
			form({ ...await consent(second, cookie), decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let back = new URL(approved.headers.get("location")!);
		expect(back.origin + back.pathname).toBe(web);
		let webCode = back.searchParams.get("code")!;

		let redeem = (code: string, redirect: string) =>
			handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: APP,
					code,
					code_verifier: VERIFIER,
					redirect_uri: redirect,
					resource: RESOURCE,
				}),
			);
		expect(await (await redeem(loopbackCode, web)).json()).toMatchObject({
			error: "invalid_grant",
		});
		expect(await (await redeem(webCode, loopback)).json()).toMatchObject({
			error: "invalid_grant",
		});
		expect((await redeem(loopbackCode, loopback)).status).toBe(200);
		expect((await redeem(webCode, web)).status).toBe(200);
	});

	it("reads a document its headers forbid keeping again at the approval, and holds to it", async () => {
		let served = new Map<string, unknown>([[APP, APP_DOCUMENT]]);
		let fetched: string[] = [];
		let { consent, signIn, authorizePath, handle } = setup(
			CONFIG,
			hosted(served, fetched, "no-store"),
		);
		let path = authorizePath(APP, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		// The app's document drops the redirect the page showed, with no time passing.
		served.set(APP, { ...APP_DOCUMENT, redirect_uris: ["https://editor.example/callback"] });
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(approved.status).toBe(400);
		expect(approved.headers.get("location")).toBeNull();
		// The request before the sign-in, the consent page and the approval each read it.
		expect(fetched).toEqual([APP, APP, APP]);
	});

	it("holds an approval to the name its page showed", async () => {
		let served = new Map<string, unknown>([[APP, APP_DOCUMENT]]);
		let { consent, signIn, authorizePath, handle, clock } = setup(CONFIG, hosted(served));
		let path = authorizePath(APP, {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let fields = await consent(path, cookie);
		served.set(APP, { ...APP_DOCUMENT, client_name: "Chopin" });
		clock.advance(61_000);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(approved.status).toBe(403);
		expect(approved.headers.get("location")).toBeNull();
	});

	it("refuses a token request in which such an app authenticates", async () => {
		let { connect, handle } = setup(CONFIG, hosted(new Map([[APP, APP_DOCUMENT]])));
		let tokens = await connect(APP);
		let refreshing = {
			grant_type: "refresh_token",
			client_id: APP,
			refresh_token: tokens.refresh_token,
		};
		for (
			let init of [
				form({ ...refreshing, client_secret: "secret" }),
				form({
					...refreshing,
					client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
					client_assertion: "a.b.c",
				}),
				form(refreshing, { authorization: `Basic ${btoa(`${APP}:`)}` }),
			]
		) {
			let response = await handle("/oauth/token", init);
			expect(response.status).toBe(401);
			expect(await response.json()).toMatchObject({ error: "invalid_client" });
		}
		expect((await handle("/oauth/token", form(refreshing))).status).toBe(200);
	});
});

describe("Chopin's OAuth endpoints while PostgreSQL can't be reached", () => {
	it("answers a revocation it couldn't record with 503 and Retry-After, wherever storage stops answering, and revokes when asked again", async () => {
		let kinds = ["refresh token", "access token", "refresh token bound to a key"] as const;
		for (let kind of kinds) {
			let started = async () => {
				let harness = setup();
				let clientId = await harness.register();
				let key = await proofKey();
				let bound = kind === "refresh token bound to a key";
				let tokens = await harness.connect(
					clientId,
					undefined,
					bound ? { dpop: await proof(key, harness.clock.now) } : {},
				);
				let revoke = async () =>
					harness.handle(
						"/oauth/revoke",
						form(
							{
								client_id: clientId,
								token: kind === "access token" ? tokens.access_token : tokens.refresh_token,
							},
							bound
								? { dpop: await proof(key, harness.clock.now, { htu: `${ORIGIN}/oauth/revoke` }) }
								: {},
						),
					);
				return { ...harness, tokens, revoke };
			};
			let counted = await started();
			let counting = outage(counted.storage);
			expect((await counted.revoke()).status).toBe(200);
			counting.restore();
			expect(counting.calls).toBeGreaterThan(0);
			for (let at = 1; at <= counting.calls; at++) {
				let { storage, revoke, mcp, tokens } = await started();
				let down = outage(storage, at);
				let answer = await revoke();
				down.restore();
				expect([kind, at, held(answer)]).toEqual([kind, at, { status: 503, retryAfter: "5" }]);
				expect(await answer.json()).toMatchObject({ error: "temporarily_unavailable" });
				let again = await revoke();
				expect([kind, at, again.status]).toEqual([kind, at, 200]);
				expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
			}
		}
	});

	it("answers a refresh it couldn't finish with 503 and Retry-After, wherever storage stops answering, and refreshes when asked again", async () => {
		let started = async () => {
			let harness = setup();
			let clientId = await harness.register();
			let tokens = await harness.connect(clientId);
			return { ...harness, refreshed: () => harness.refresh(clientId, tokens.refresh_token) };
		};
		let counted = await started();
		let counting = outage(counted.storage);
		expect((await counted.refreshed()).status).toBe(200);
		counting.restore();
		expect(counting.calls).toBeGreaterThan(0);
		for (let at = 1; at <= counting.calls; at++) {
			let { storage, refreshed, mcp } = await started();
			let down = outage(storage, at);
			let answer = await refreshed();
			down.restore();
			expect([at, held(answer)]).toEqual([at, { status: 503, retryAfter: "5" }]);
			expect(await answer.json()).toMatchObject({ error: "temporarily_unavailable" });
			let again = await refreshed();
			expect([at, again.status]).toEqual([at, 200]);
			let { access_token } = (await again.json()) as { access_token: string };
			expect((await mcp(access_token, LIST)).status).toBe(200);
		}
	});

	it("asks an app to call /mcp again later when storage stops answering while its token is checked, and lets the call through once it answers", async () => {
		let tools = { jsonrpc: "2.0", id: 3, method: "tools/list" };
		let { register, connect, mcp, storage } = setup();
		let tokens = await connect(await register());
		let counting = outage(storage);
		expect((await mcp(tokens.access_token, tools)).status).toBe(200);
		counting.restore();
		expect(counting.calls).toBeGreaterThan(0);
		for (let at = 1; at <= counting.calls; at++) {
			let down = outage(storage, at);
			let answer = await mcp(tokens.access_token, tools);
			down.restore();
			expect([at, held(answer)]).toEqual([at, { status: 503, retryAfter: "5" }]);
			expect(answer.headers.get("www-authenticate")).toBeNull();
			expect((await mcp(tokens.access_token, tools)).status).toBe(200);
		}
	});

	it("redeems a code or a device's code again once storage answers, wherever storage stopped answering while it was redeemed", async () => {
		let kinds = {
			async "authorization code"() {
				let harness = setup();
				let clientId = await harness.register();
				let path = harness.authorizePath(clientId, {}, await challengeOf(VERIFIER));
				let { cookie } = await harness.signIn(path);
				let fields = await harness.consent(path, cookie);
				let approved = await harness.handle(
					"/oauth/authorize",
					form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
				);
				let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
				let redeemed = () =>
					harness.handle(
						"/oauth/token",
						form({
							grant_type: "authorization_code",
							client_id: clientId,
							code,
							code_verifier: VERIFIER,
							redirect_uri: "http://127.0.0.1:43123/callback",
						}),
					);
				let works = async (token: string) => (await harness.mcp(token, LIST)).status === 200;
				return { storage: harness.storage, redeemed, works };
			},
			async "device code"() {
				let harness = setup();
				let device = deviceFlow(harness);
				let clientId = await device.registerDevice();
				let started = await device.start(clientId);
				let { cookie } = await device.signInAt(started.verification_uri_complete);
				let fields = await device.lookUp(cookie, started.user_code);
				expect((await device.decide(cookie, fields, "approve")).status).toBe(200);
				let redeemed = () => device.poll(clientId, started.device_code);
				let works = async (token: string) => !!(await harness.auth.oauth?.accept(token, AGENT));
				return { storage: harness.storage, redeemed, works };
			},
		};
		for (let [kind, asked] of Object.entries(kinds)) {
			let counted = await asked();
			let counting = outage(counted.storage);
			expect((await counted.redeemed()).status).toBe(200);
			counting.restore();
			expect(counting.calls).toBeGreaterThan(0);
			for (let at = 1; at <= counting.calls; at++) {
				let { storage, redeemed, works } = await asked();
				let down = outage(storage, at);
				let answer = await redeemed();
				down.restore();
				expect([kind, at, held(answer)]).toEqual([kind, at, { status: 503, retryAfter: "5" }]);
				let again = await redeemed();
				expect([kind, at, again.status]).toEqual([kind, at, 200]);
				let { access_token } = (await again.json()) as { access_token: string };
				expect([kind, at, await works(access_token)]).toEqual([kind, at, true]);
			}
		}
	});
});

describe("Chopin's OAuth endpoints while PostgreSQL stops answering", () => {
	/** The calls a request makes to the stores OAuth reads when nothing hangs. */
	async function counted(request: () => Promise<Response>, storage: MemoryStorage) {
		let counting = outage(storage);
		expect((await request()).status).toBe(200);
		counting.restore();
		expect(counting.calls).toBeGreaterThan(0);
		return counting.calls;
	}

	it("answers a revocation 503 with Retry-After wherever PostgreSQL hangs, and revokes when asked again, whatever landed late", async () => {
		for (let kind of ["refresh token", "access token"] as const) {
			let started = async () => {
				let harness = setup(CONFIG, undefined, new MemoryStorage(), undefined, DEADLINE_MS);
				let clientId = await harness.register();
				let tokens = await harness.connect(clientId);
				let revoke = () =>
					harness.handle(
						"/oauth/revoke",
						form({
							client_id: clientId,
							token: kind === "access token" ? tokens.access_token : tokens.refresh_token,
						}),
					);
				return { ...harness, tokens, revoke };
			};
			let first = await started();
			let calls = await counted(first.revoke, first.storage);
			for (let at = 1; at <= calls; at++) {
				let { storage, revoke, mcp, tokens } = await started();
				let hung = hang(storage, at);
				let told = spyOn(console, "error").mockImplementation(() => {});
				let answer = await revoke();
				told.mockRestore();
				expect([kind, at, held(answer)]).toEqual([kind, at, { status: 503, retryAfter: "5" }]);
				await hung.answer();
				expect([kind, at, (await revoke()).status]).toEqual([kind, at, 200]);
				expect((await mcp(tokens.access_token, LIST)).status).toBe(401);
			}
		}
	});

	it("answers a refresh 503 with Retry-After wherever PostgreSQL hangs, and gives the same successor when asked again after the rotation landed late", async () => {
		let started = async () => {
			let harness = setup(CONFIG, undefined, new MemoryStorage(), undefined, DEADLINE_MS);
			let clientId = await harness.register();
			let tokens = await harness.connect(clientId);
			return { ...harness, refreshed: () => harness.refresh(clientId, tokens.refresh_token) };
		};
		let first = await started();
		let calls = await counted(first.refreshed, first.storage);
		for (let at = 1; at <= calls; at++) {
			let { storage, refreshed, mcp } = await started();
			let hung = hang(storage, at);
			let told = spyOn(console, "error").mockImplementation(() => {});
			let answer = await refreshed();
			told.mockRestore();
			expect([at, held(answer)]).toEqual([at, { status: 503, retryAfter: "5" }]);
			await hung.answer();
			let again = await refreshed();
			expect([at, again.status]).toEqual([at, 200]);
			let { access_token } = (await again.json()) as { access_token: string };
			expect((await mcp(access_token, LIST)).status).toBe(200);
		}
	});

	it("asks an app to call /mcp again later wherever PostgreSQL hangs while its token is checked", async () => {
		let tools = { jsonrpc: "2.0", id: 3, method: "tools/list" };
		let harness = setup(CONFIG, undefined, new MemoryStorage(), undefined, DEADLINE_MS);
		let tokens = await harness.connect(await harness.register());
		let calls = await counted(() => harness.mcp(tokens.access_token, tools), harness.storage);
		for (let at = 1; at <= calls; at++) {
			let hung = hang(harness.storage, at);
			let told = spyOn(console, "error").mockImplementation(() => {});
			let answer = await harness.mcp(tokens.access_token, tools);
			told.mockRestore();
			expect([at, held(answer)]).toEqual([at, { status: 503, retryAfter: "5" }]);
			expect(answer.headers.get("www-authenticate")).toBeNull();
			await hung.answer();
			expect((await harness.mcp(tokens.access_token, tools)).status).toBe(200);
		}
	});

	it("reopens storage's connections once PostgreSQL has hung for a minute, still answering 503 meanwhile, and serves again", async () => {
		let tools = { jsonrpc: "2.0", id: 3, method: "tools/list" };
		let storage = new MemoryStorage();
		let reopened = 0;
		let hung: ReturnType<typeof hang> | undefined;
		// Connections of OAuth's own that stay stuck while the database answers new ones: reopening
		// them is what makes storage answer again.
		(storage as { detached?: () => unknown }).detached = () => ({
			storage,
			recycle: async () => {
				reopened++;
				await hung?.answer();
			},
		});
		let harness = setup(CONFIG, undefined, storage, undefined, DEADLINE_MS);
		let tokens = await harness.connect(await harness.register());
		hung = hang(storage, 1);
		let told = spyOn(console, "error").mockImplementation(() => {});
		let now = performance.now.bind(performance);
		let skipped = 0;
		let clock = spyOn(performance, "now").mockImplementation(() => now() + skipped);
		try {
			expect(held(await harness.mcp(tokens.access_token, tools))).toEqual({
				status: 503,
				retryAfter: "5",
			});
			expect(reopened).toBe(0);
			// A minute on, still hung: answered 503 as before, and the connections are reopened.
			skipped = 60_000;
			expect(held(await harness.mcp(tokens.access_token, tools))).toEqual({
				status: 503,
				retryAfter: "5",
			});
			expect(reopened).toBe(1);
			expect(told.mock.calls.map(call => String(call[0]))).toContainEqual(
				expect.stringMatching(
					/^chopin: PostgreSQL didn't answer an OAuth request for 60(\.\d)? s; reopening the connections its calls are made on$/,
				),
			);
			// Reopened, storage answers again.
			await Bun.sleep(1);
			expect((await harness.mcp(tokens.access_token, tools)).status).toBe(200);
		} finally {
			clock.mockRestore();
			told.mockRestore();
		}
	});

	it("answers every request racing a hang's end, or answers it 503 with Retry-After, never without", async () => {
		let tools = { jsonrpc: "2.0", id: 3, method: "tools/list" };
		let harness = setup(CONFIG, undefined, new MemoryStorage(), undefined, DEADLINE_MS);
		let clientId = await harness.register();
		let tokens = await harness.connect(clientId);
		let told = spyOn(console, "error").mockImplementation(() => {});
		try {
			for (let round = 0; round < 5; round++) {
				let hung = hang(harness.storage, 1);
				// Requests keep coming, a millisecond or so apart, while PostgreSQL hangs and as it
				// answers again.
				let answers: Promise<Response>[] = [];
				let began = performance.now();
				let answered = false;
				for (let index = 0; index < 120 && performance.now() - began < 400; index++) {
					// Past its deadline, PostgreSQL answers again, a few milliseconds later each round.
					if (!answered && performance.now() - began >= DEADLINE_MS * 2 + round * 7) {
						answered = true;
						void hung.answer();
					}
					answers.push(
						index % 2
							? harness.mcp(tokens.access_token, tools)
							: harness.handle(
								"/oauth/token",
								form({
									grant_type: "refresh_token",
									client_id: clientId,
									refresh_token: "unknown",
								}),
							),
					);
					await Bun.sleep(1);
				}
				let statuses = new Set<number>();
				for (let answer of await Promise.all(answers)) {
					let { status, retryAfter } = held(answer);
					statuses.add(status);
					if (status === 503) expect(retryAfter).not.toBeNull();
					else expect([200, 400]).toContain(status);
				}
				// Some were answered 503 as it hung, and some answered once it no longer did.
				expect(statuses.has(503)).toBe(true);
				expect([...statuses].some(status => status !== 503)).toBe(true);
				await hung.answer();
			}
		} finally {
			told.mockRestore();
		}
	});

	it("answers a code's redemption 503 wherever PostgreSQL hangs; asked again, it redeems, or says the code was used if the first landed late, and a new sign-in works", async () => {
		let started = async () => {
			let harness = setup(CONFIG, undefined, new MemoryStorage(), undefined, DEADLINE_MS);
			let clientId = await harness.register();
			let code = async () => {
				let path = harness.authorizePath(clientId, {}, await challengeOf(VERIFIER));
				let { cookie } = await harness.signIn(path);
				let fields = await harness.consent(path, cookie);
				let approved = await harness.handle(
					"/oauth/authorize",
					form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
				);
				return new URL(approved.headers.get("location")!).searchParams.get("code")!;
			};
			let redeem = (value: string) =>
				harness.handle(
					"/oauth/token",
					form({
						grant_type: "authorization_code",
						client_id: clientId,
						code: value,
						code_verifier: VERIFIER,
						redirect_uri: "http://127.0.0.1:43123/callback",
					}),
				);
			return { ...harness, code, redeem };
		};
		let first = await started();
		let firstCode = await first.code();
		let calls = await counted(() => first.redeem(firstCode), first.storage);
		let outcomes = new Set<number>();
		for (let at = 1; at <= calls; at++) {
			let { storage, code, redeem, mcp } = await started();
			let value = await code();
			let hung = hang(storage, at);
			let told = spyOn(console, "error").mockImplementation(() => {});
			let answer = await redeem(value);
			told.mockRestore();
			expect([at, held(answer)]).toEqual([at, { status: 503, retryAfter: "5" }]);
			await hung.answer();
			let again = await redeem(value);
			outcomes.add(again.status);
			if (again.status === 400) {
				expect(await again.json()).toMatchObject({
					error: "invalid_grant",
					error_description: "The code was already used",
				});
			} else expect([at, again.status]).toEqual([at, 200]);
			// Either way a new sign-in works.
			let fresh = await redeem(await code());
			let { access_token } = (await fresh.json()) as { access_token: string };
			expect([at, (await mcp(access_token, LIST)).status]).toEqual([at, 200]);
		}
		// Somewhere the redemption landed late, and somewhere it didn't.
		expect([...outcomes].toSorted()).toEqual([200, 400]);
	});
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
	"OAuth's windows on PostgreSQL, whatever the server processes' clocks say",
	() => {
		const SKEW = 120_000;

		/** Two server processes on one database: one whose clock is `skew` off the database's, one right. */
		async function processes(skew: number) {
			let url = process.env.TEST_DATABASE_URL!;
			let storage = new PostgresStorage(url);
			await storage.migrate();
			let sql = new SQL(url);
			let skewed = setup(CONFIG, undefined, storage, new Date(Date.now() + skew));
			let right = setup(CONFIG, undefined, storage, new Date());
			// A person of their own, so what earlier cases stored for others isn't theirs.
			let login = `p${crypto.randomUUID().slice(0, 8)}`;
			skewed.github.account = right.github.account = { id: `U_${login}`, login, avatarUrl: "" };
			return {
				skewed,
				right,
				/** Moves `clientId`'s grants' approval back `ms` alone, as if they were approved that much earlier. */
				async approvedEarlier(clientId: string, ms: number) {
					let key = createHash("sha256").update(clientId).digest("base64url");
					await sql`
						UPDATE oauth_grants SET created_at = created_at - ${`${ms} milliseconds`}::interval
						WHERE client_id = ${key}
					`;
				},
				/** The database's clock moves `ms` on for `clientId`'s rows: their times move back that much. */
				async elapse(clientId: string, ms: number) {
					let by = `${ms} milliseconds`;
					// Rows are stored under a digest of the client's ID.
					let key = createHash("sha256").update(clientId).digest("base64url");
					await sql`
						UPDATE oauth_grants SET created_at = created_at - ${by}::interval,
							code_expires_at = code_expires_at - ${by}::interval,
							rotated_at = rotated_at - ${by}::interval, used_at = used_at - ${by}::interval
						WHERE client_id = ${key}
					`;
					await sql`
						UPDATE oauth_device_requests SET created_at = created_at - ${by}::interval,
							expires_at = expires_at - ${by}::interval, polled_at = polled_at - ${by}::interval,
							decided_at = decided_at - ${by}::interval
						WHERE client_id = ${key}
					`;
				},
				async close() {
					await sql.close();
					await storage.close();
				},
			};
		}

		it("ends a grant's use at /mcp and in Connected apps after 30 days unused or 90 days on the database's clock, at a process behind", async () => {
			let world = await processes(-SKEW);
			try {
				let { skewed } = world;
				let idle = await skewed.register();
				let tokens = await skewed.connect(idle);
				let listed = async () =>
					((await (await skewed.handle("/api/oauth/grants", { headers: { cookie: tokens.cookie } }))
						.json()) as { grants: unknown[] }).grants.length;
				expect([(await skewed.mcp(tokens.access_token, LIST)).status, await listed()])
					.toEqual([200, 1]);
				await world.elapse(idle, OAUTH_GRANT_IDLE_MS + 60_000);
				expect([(await skewed.mcp(tokens.access_token, LIST)).status, await listed()])
					.toEqual([401, 0]);

				let old = await skewed.register();
				let kept = await skewed.connect(old);
				await world.approvedEarlier(old, OAUTH_GRANT_MAX_MS + 60_000);
				expect((await skewed.mcp(kept.access_token, LIST)).status).toBe(401);
			} finally {
				await world.close();
			}
		});

		it("serves at /mcp a token a process ahead refreshed a minute before the grant's 90 days end on the database's clock", async () => {
			let world = await processes(SKEW);
			try {
				let { skewed } = world;
				let clientId = await skewed.register();
				let tokens = await skewed.connect(clientId);
				await world.approvedEarlier(clientId, OAUTH_GRANT_MAX_MS - 60_000);
				let refreshed = await skewed.refresh(clientId, tokens.refresh_token);
				expect(refreshed.status).toBe(200);
				let access = ((await refreshed.json()) as { access_token: string }).access_token;
				expect((await skewed.mcp(access, LIST)).status).toBe(200);
			} finally {
				await world.close();
			}
		});

		it("ends the grant on a previous refresh token 65 seconds after a process ahead rotated it", async () => {
			let world = await processes(SKEW);
			try {
				let clientId = await world.skewed.register();
				let tokens = await world.skewed.connect(clientId);
				let rotated = await world.skewed.refresh(clientId, tokens.refresh_token);
				expect(rotated.status).toBe(200);
				await world.elapse(clientId, 65_000);
				let again = await world.right.refresh(clientId, tokens.refresh_token);
				expect([again.status, await again.json()]).toMatchObject([400, {
					error: "invalid_grant",
					error_description: "The refresh token was already used",
				}]);
			} finally {
				await world.close();
			}
		});

		it("gives the same successor for a previous refresh token 2 seconds after a process behind rotated it", async () => {
			let world = await processes(-SKEW);
			try {
				let clientId = await world.skewed.register();
				let tokens = await world.skewed.connect(clientId);
				let rotated = await world.skewed.refresh(clientId, tokens.refresh_token);
				let successor = ((await rotated.json()) as { refresh_token: string }).refresh_token;
				await world.elapse(clientId, 2_000);
				let again = await world.right.refresh(clientId, tokens.refresh_token);
				expect([again.status, ((await again.json()) as { refresh_token: string }).refresh_token])
					.toEqual([200, successor]);
			} finally {
				await world.close();
			}
		});

		/** A code `approving` gave `clientId`, and its redemption at `redeeming`. */
		async function approval(
			approving: ReturnType<typeof setup>,
			redeeming: ReturnType<typeof setup>,
			clientId: string,
		) {
			let path = approving.authorizePath(clientId, {}, await challengeOf(VERIFIER));
			let { cookie, resume, response } = await approving.signIn(path);
			let fields = await approving.consent(
				response.headers.get("location")!,
				`${cookie}; ${resume}`,
			);
			let approved = await approving.handle(
				"/oauth/authorize",
				form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
			);
			let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
			return () =>
				redeeming.handle(
					"/oauth/token",
					form({
						grant_type: "authorization_code",
						client_id: clientId,
						code,
						code_verifier: VERIFIER,
						redirect_uri: "http://127.0.0.1:43123/callback",
						resource: RESOURCE,
					}),
				);
		}

		it("redeems a code 2 seconds after a process behind approved it", async () => {
			let world = await processes(-SKEW);
			try {
				let clientId = await world.skewed.register();
				let redeem = await approval(world.skewed, world.right, clientId);
				await world.elapse(clientId, 2_000);
				expect((await redeem()).status).toBe(200);
			} finally {
				await world.close();
			}
		});

		it("refuses a code 65 seconds after a process ahead approved it", async () => {
			let world = await processes(SKEW);
			try {
				let clientId = await world.skewed.register();
				let redeem = await approval(world.skewed, world.right, clientId);
				await world.elapse(clientId, 65_000);
				let answer = await redeem();
				expect([answer.status, await answer.json()]).toMatchObject([400, {
					error: "invalid_grant",
					error_description: "The code has expired",
				}]);
			} finally {
				await world.close();
			}
		});

		it("keeps a code approved a moment ago through a sweep by a process ahead", async () => {
			let world = await processes(SKEW);
			try {
				let clientId = await world.right.register();
				let redeem = await approval(world.right, world.right, clientId);
				await world.skewed.auth.oauth!.sweep();
				expect((await redeem()).status).toBe(200);
			} finally {
				await world.close();
			}
		});

		it("refuses a DPoP proof used again after a sweep by a process whose clock is behind the database's", async () => {
			// A proof used 250 seconds ago by a process 2 minutes behind: its five minutes haven't passed
			// on that process's clock, but the minute it is remembered after them has on the database's.
			let world = await processes(-SKEW - 250_000);
			try {
				let { skewed } = world;
				let key = await proofKey();
				let clientId = await skewed.register();
				let tokens = await skewed.connect(clientId, undefined, {
					dpop: await proof(key, skewed.clock.now),
				});
				let used = await proof(key, skewed.clock.now);
				let first = await skewed.refresh(clientId, tokens.refresh_token, { dpop: used });
				let rotated = ((await first.json()) as { refresh_token: string }).refresh_token;
				skewed.clock.advance(250_000);
				await world.elapse(clientId, 250_000);
				await skewed.auth.oauth!.sweep();
				let again = await skewed.refresh(clientId, rotated, { dpop: used });
				expect(await again.json()).toMatchObject({ error: "invalid_dpop_proof" });
			} finally {
				await world.close();
			}
		});

		it("keeps a device code a process behind started waiting nine minutes later, and has it expire after ten", async () => {
			let world = await processes(-SKEW);
			try {
				let device = deviceFlow(world.skewed);
				let clientId = await device.registerDevice();
				let started = await device.start(clientId);
				let { cookie } = await deviceFlow(world.right).signInAt(started.verification_uri_complete);
				await world.elapse(clientId, 9 * 60_000);
				let waiting = await deviceFlow(world.right).poll(clientId, started.device_code);
				expect(await waiting.json()).toMatchObject({ error: "authorization_pending" });
				let fields = await deviceFlow(world.right).lookUp(cookie, started.user_code);
				await world.elapse(clientId, 60_000);
				let late = await deviceFlow(world.right).decide(cookie, fields, "approve");
				expect(late.status).toBe(400);
				let expired = await deviceFlow(world.right).poll(clientId, started.device_code);
				expect(await expired.json()).toMatchObject({ error: "expired_token" });
			} finally {
				await world.close();
			}
		});

		it("has a device code a process ahead started expire ten minutes later", async () => {
			let world = await processes(SKEW);
			try {
				let device = deviceFlow(world.skewed);
				let clientId = await device.registerDevice();
				let started = await device.start(clientId);
				let { cookie } = await deviceFlow(world.right).signInAt(started.verification_uri_complete);
				await world.elapse(clientId, 10 * 60_000);
				let page = await world.right.handle(
					"/oauth/device",
					form({ user_code: started.user_code }, { cookie, origin: ORIGIN }),
				);
				expect(page.status).toBe(400);
				let expired = await deviceFlow(world.right).poll(clientId, started.device_code);
				expect(await expired.json()).toMatchObject({ error: "expired_token" });
			} finally {
				await world.close();
			}
		});

		it("doesn't slow down a device poll 6 seconds after one by a process ahead", async () => {
			let world = await processes(SKEW);
			try {
				let device = deviceFlow(world.skewed);
				let clientId = await device.registerDevice();
				let started = await device.start(clientId);
				let first = await device.poll(clientId, started.device_code);
				expect(await first.json()).toMatchObject({ error: "authorization_pending" });
				await world.elapse(clientId, 6_000);
				let next = await deviceFlow(world.right).poll(clientId, started.device_code);
				expect(await next.json()).toMatchObject({ error: "authorization_pending" });
			} finally {
				await world.close();
			}
		});
	},
);

/** A refusal page's heading and text, as a person reads them. */
async function pageOf(response: Response) {
	let html = await response.text();
	let unescape = (text: string) =>
		text.replaceAll("&#39;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">").replaceAll("&amp;", "&");
	let found = /<h1>(.*?)<\/h1><p>(.*?)<\/p>/s.exec(html);
	return {
		status: response.status,
		title: found ? unescape(found[1]!) : undefined,
		detail: found ? unescape(found[2]!) : undefined,
	};
}

/** An OAuth error answer's status, code and words. */
async function errorOf(response: Response) {
	let body = (await response.json()) as { error?: string; error_description?: string };
	return { status: response.status, error: body.error, description: body.error_description };
}

describe("the metadata, registration and bodies of Chopin's OAuth server, to the letter", () => {
	it("serves its metadata documents to any page, cached five minutes and never sniffed", async () => {
		let { handle } = setup();
		for (
			let path of [
				"/.well-known/oauth-protected-resource/mcp",
				"/.well-known/oauth-protected-resource",
				"/.well-known/oauth-protected-resource/api/v1/agent",
				"/.well-known/oauth-authorization-server",
			]
		) {
			let response = await handle(path);
			expect([
				path,
				response.headers.get("access-control-allow-origin"),
				response.headers.get("cache-control"),
				response.headers.get("x-content-type-options"),
			]).toEqual([path, "*", "public, max-age=300", "nosniff"]);
		}
		// Without token exchange served, the grant types are the three a person's app uses.
		let server = (await (await handle("/.well-known/oauth-authorization-server")).json()) as {
			grant_types_supported: string[];
		};
		expect(server.grant_types_supported).toEqual([
			"authorization_code",
			"refresh_token",
			DEVICE_GRANT,
		]);
	});

	it("answers in JSON that is never stored or sniffed", async () => {
		let { handle } = setup();
		let answer = await handle(
			"/oauth/token",
			form({ grant_type: "refresh_token", client_id: "nobody" }),
		);
		expect([
			answer.headers.get("cache-control"),
			answer.headers.get("pragma"),
			answer.headers.get("x-content-type-options"),
		]).toEqual(["no-store", "no-cache", "nosniff"]);
		expect(await errorOf(answer)).toEqual({
			status: 401,
			error: "invalid_client",
			description: "Unknown client_id",
		});
	});

	it("says why it refuses each registration it refuses", async () => {
		let { handle } = setup();
		let long = `https://app.example/${"a".repeat(300)}`;
		let five = Array.from({ length: 5 }, (_, n) => `http://127.0.0.1/${n}`);
		for (
			let [body, expected] of [
				["{", ["invalid_client_metadata", "The body must be a JSON object"]],
				["[]", ["invalid_client_metadata", "The body must be a JSON object"]],
				["null", ["invalid_client_metadata", "The body must be a JSON object"]],
				[
					JSON.stringify({ redirect_uris: [REDIRECT], grant_types: ["implicit"] }),
					[
						"invalid_client_metadata",
						`grant_types may hold only authorization_code, refresh_token and ${DEVICE_GRANT}`,
					],
				],
				[
					JSON.stringify({ grant_types: ["refresh_token"] }),
					[
						"invalid_client_metadata",
						`grant_types must hold authorization_code or ${DEVICE_GRANT}`,
					],
				],
				[
					JSON.stringify({ redirect_uris: [] }),
					["invalid_redirect_uri", "redirect_uris must list one to four URIs"],
				],
				[
					JSON.stringify({ redirect_uris: five }),
					["invalid_redirect_uri", "redirect_uris must list one to four URIs"],
				],
				[
					JSON.stringify({ redirect_uris: ["not-a-url"] }),
					["invalid_redirect_uri", "not-a-url isn't a URL"],
				],
				// The URI is cut to 200 characters in the answer.
				[
					JSON.stringify({ redirect_uris: [long] }),
					["invalid_redirect_uri", `${long.slice(0, 200)} is too long`],
				],
				[
					JSON.stringify({ grant_types: [DEVICE_GRANT], redirect_uris: [REDIRECT] }),
					[
						"invalid_redirect_uri",
						"A client using only the device grant registers no redirect_uris",
					],
				],
				[
					JSON.stringify({ redirect_uris: [REDIRECT], response_types: ["token"] }),
					["invalid_client_metadata", "response_types may hold only code"],
				],
				[
					JSON.stringify({ grant_types: [DEVICE_GRANT], response_types: ["code"] }),
					[
						"invalid_client_metadata",
						"A client using only the device grant registers no response_types",
					],
				],
			] as [string, [string, string]][]
		) {
			let answer = await registration(handle, body);
			expect([body.slice(0, 60), await errorOf(answer)]).toEqual([body.slice(0, 60), {
				status: 400,
				error: expected[0],
				description: expected[1],
			}]);
		}
	});

	it("calls an app that registers no name an unnamed app", async () => {
		let { handle } = setup();
		let answer = await registration(handle, JSON.stringify({ redirect_uris: [REDIRECT] }));
		expect(((await answer.json()) as { client_name: string }).client_name).toBe("An unnamed app");
	});

	it("issues a client ID of up to 1,024 characters, and refuses a registration that needs a longer one", async () => {
		let { handle } = setup();
		let lengths = new Map<number, number | string>();
		let uri = (n: number, length: number) => `https://app.example/${n}`.padEnd(length, "a");
		// The ID grows with the redirect URIs; find a registration whose ID is 1,024 characters exactly.
		for (let size = 20; size <= 255; size++) {
			let answer = await registration(
				handle,
				JSON.stringify({ redirect_uris: [uri(1, 170), uri(2, 170), uri(3, 170), uri(4, size)] }),
			);
			let body = (await answer.json()) as { client_id?: string; error_description?: string };
			lengths.set(size, body.client_id?.length ?? body.error_description!);
		}
		let values = [...lengths.values()];
		expect(values).toContain(1_024);
		expect(values).toContain("The registration is too large; send fewer or shorter redirect URIs");
		expect(values.filter(value => typeof value === "number" && value > 1_024)).toEqual([]);
	});

	it("takes registrations again a minute to the millisecond after the 600th, and says why it refused meanwhile", async () => {
		let { handle, clock } = setup();
		let register = () => registration(handle, JSON.stringify({ redirect_uris: [REDIRECT] }));
		for (let index = 0; index < 600; index++) expect((await register()).status).toBe(201);
		expect(await errorOf(await register())).toEqual({
			status: 429,
			error: "temporarily_unavailable",
			description: "Too many registrations; try again",
		});
		clock.advance(60_000);
		expect((await register()).status).toBe(201);
	});

	it("reads a body whose declared length is 16 KiB exactly, and refuses bytes that aren't UTF-8", async () => {
		let { handle } = setup();
		let body = JSON.stringify({ redirect_uris: [REDIRECT], client_name: "" });
		let padded = body.replace(
			'"client_name":""',
			`"client_name":"${"a".repeat(16 * 1024 - body.length)}"`,
		);
		expect(padded.length).toBe(16 * 1024);
		expect(
			(await registration(handle, padded, { "content-length": String(16 * 1024) })).status,
		).toBe(201);
		let invalid = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
		let refused = await handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: invalid,
		});
		expect(await errorOf(refused)).toEqual({
			status: 413,
			error: "invalid_client_metadata",
			description: "The body is too large or not UTF-8",
		});
		let token = await handle("/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new Uint8Array([0x67, 0x3d, 0xff]),
		});
		expect(await errorOf(token)).toEqual({
			status: 413,
			error: "invalid_request",
			description: "The body is too large or not UTF-8",
		});
	});

	it("lets go of a body's lock and its read deadline once the body is read", async () => {
		let { router } = setup();
		let request = new Request(new URL("/oauth/token", ORIGIN), {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "grant_type=refresh_token&client_id=nobody",
		});
		let set = globalThis.setTimeout;
		let clear = globalThis.clearTimeout;
		let deadlines = new Set<unknown>();
		globalThis.setTimeout = ((handler: () => void, ms?: number) => {
			let timer = set(handler, ms);
			if (ms === 10_000) deadlines.add(timer);
			return timer;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
			deadlines.delete(timer);
			clear(timer);
		}) as typeof clearTimeout;
		try {
			expect((await router.handle(request))!.status).toBe(401);
		} finally {
			globalThis.setTimeout = set;
			globalThis.clearTimeout = clear;
		}
		expect([deadlines.size, request.body?.locked]).toEqual([0, false]);
	});

	it("reads a form with no body as an empty one", async () => {
		let { handle } = setup();
		let answer = await handle("/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(await errorOf(answer)).toEqual({
			status: 401,
			error: "invalid_client",
			description: "Unknown client_id",
		});
	});

	it("takes a form only when its content type is form-encoded from its first character", async () => {
		let { handle } = setup();
		for (
			let type of [
				"text/plain; x=application/x-www-form-urlencoded",
				"application/x-www-form-urlencodedx; charset=utf-8",
				"application/json",
			]
		) {
			let answer = await handle("/oauth/token", {
				method: "POST",
				headers: { "content-type": type },
				body: "grant_type=refresh_token&client_id=nobody",
			});
			expect([type, await errorOf(answer)]).toEqual([type, {
				status: 400,
				error: "invalid_request",
				description: "The body must be form-encoded",
			}]);
		}
		let spaced = await handle("/oauth/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded ; charset=utf-8" },
			body: "grant_type=refresh_token&client_id=nobody",
		});
		expect(spaced.status).toBe(401);
	});
});

describe("Chopin's OAuth authorization page, to the letter and at its edges", () => {
	it("sends the browser back only to a redirect URI the app registered, as typed", async () => {
		let { register, authorizePath, handle } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		for (let redirect of ["http://127.0.0.1:5000/callback x", "http://["]) {
			let answer = await handle(authorizePath(clientId, { redirect_uri: redirect }, challenge));
			expect([redirect, await pageOf(answer)]).toEqual([redirect, {
				status: 400,
				title: "This sign-in request can't be answered",
				detail: "The address the app asked Chopin to send you back to isn't one it registered.",
			}]);
		}
		expect(await pageOf(await handle(authorizePath("nobody", {}, challenge)))).toEqual({
			status: 400,
			title: "This app isn't registered with Chopin",
			detail: "Ask the app to connect to Chopin again, so it registers itself first.",
		});
	});

	it("refuses a malformed request at the app's redirect URI, saying what is wrong, with nothing stored or referred", async () => {
		let { register, authorizePath, handle } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		let path = authorizePath(clientId, {}, challenge);
		for (
			let [asked, error, description] of [
				[
					authorizePath(clientId, { state: "\u00e9t\u00e9" }, challenge),
					"invalid_request",
					"state is repeated, too long, or not printable ASCII",
				],
				[
					authorizePath(clientId, { response_type: "token" }, challenge),
					"unsupported_response_type",
					"Only the authorization code flow is supported",
				],
				[
					authorizePath(clientId, {}, "short"),
					"invalid_request",
					"A PKCE code_challenge with the S256 method is required",
				],
				[
					`${path}&resource=${encodeURIComponent(AGENT)}`,
					"invalid_request",
					"resource is repeated",
				],
				[
					authorizePath(clientId, { resource: "https://elsewhere.test/mcp" }, challenge),
					"invalid_target",
					`The resources are ${RESOURCE} and ${AGENT}`,
				],
				[`${path}&scope=documents%3Aread`, "invalid_request", "scope is repeated"],
			] as [string, string, string][]
		) {
			let answer = await handle(asked);
			let back = new URL(answer.headers.get("location")!);
			expect([
				answer.status,
				back.searchParams.get("error"),
				back.searchParams.get("error_description"),
				answer.headers.get("cache-control"),
				answer.headers.get("referrer-policy"),
			]).toEqual([303, error, description, "no-store", "no-referrer"]);
		}
	});

	it("keeps the request it sends to GitHub in a cookie only for Chopin's pages, for ten minutes, and secure on HTTPS", async () => {
		for (
			let [origin, name, secure] of [
				["https://chopin.test", "__Host-chopin_oauth_resume", "; Secure"],
				["http://localhost:4000", "chopin_oauth_resume", ""],
			] as const
		) {
			let { register, authorizePath, handle } = setup({ ...CONFIG, origin });
			let started = await handle(
				authorizePath(await register(), { resource: `${origin}/mcp` }, await challengeOf(VERIFIER)),
			);
			expect(started.status).toBe(302);
			let set = (started.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
				.find(value => value.startsWith(`${name}=`))!;
			expect([origin, set.slice(set.indexOf(";"))]).toEqual([
				origin,
				`; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
			]);
		}
	});

	it("comes back from GitHub only to the request this browser kept, for under ten minutes, and forgets it once shown", async () => {
		let { register, authorizePath, signIn, handle, clock } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		let first = await signIn(authorizePath(clientId, {}, challenge));
		let second = await signIn(authorizePath(clientId, { state: "other" }, challenge));
		let back = first.response.headers.get("location")!;
		expect(back).toStartWith("/oauth/authorize?resume=");
		let expired = {
			status: 400,
			title: "This sign-in request has expired",
			detail:
				"It waited too long, or another one started in this browser. Start again from the app.",
		};
		for (
			let cookie of [
				first.cookie,
				`${first.cookie}; ${first.resume}; ${second.resume}`,
				`${first.cookie}; ${second.resume}`,
			]
		) {
			expect(await pageOf(await handle(back, { headers: { cookie } }))).toEqual(expired);
		}
		expect(await pageOf(await handle(back))).toEqual(expired);
		// Without a sign-in to go with it, the request isn't sent round again.
		expect(await pageOf(await handle(back, { headers: { cookie: first.resume } }))).toEqual({
			status: 400,
			title: "Chopin couldn't sign you in",
			detail: "Start again from the app.",
		});
		clock.advance(10 * 60_000 - 1);
		let shown = await handle(back, { headers: { cookie: `${first.cookie}; ${first.resume}` } });
		expect(shown.status).toBe(200);
		let cleared = (shown.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
		expect(cleared).toContain(
			"__Host-chopin_oauth_resume=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
		);
		clock.advance(1);
		expect(
			await pageOf(await handle(back, { headers: { cookie: `${first.cookie}; ${first.resume}` } })),
		).toEqual(expired);
	});

	it("keeps an app's request for the agent link across the sign-in round and the consent page", async () => {
		let { register, authorizePath, signIn, consent, handle, auth } = setup();
		let clientId = await register();
		let path = authorizePath(
			clientId,
			{ resource: AGENT, scope: "planner:attach" },
			await challengeOf(VERIFIER),
		);
		let { cookie, resume, response } = await signIn(path);
		let fields = await consent(response.headers.get("location")!, `${cookie}; ${resume}`);
		expect(fields.resource).toBe(AGENT);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let redeemed = await handle(
			"/oauth/token",
			form({
				grant_type: "authorization_code",
				client_id: clientId,
				code,
				code_verifier: VERIFIER,
				redirect_uri: "http://127.0.0.1:43123/callback",
				resource: AGENT,
			}),
		);
		expect(redeemed.status).toBe(200);
		let { access_token } = (await redeemed.json()) as { access_token: string };
		expect(await auth.oauth!.accept(access_token, AGENT)).toBeDefined();
	});

	it("seals its resume cookie and signs its consent page with the keys an earlier release derived, so a deploy in between breaks neither", async () => {
		let { register, authorizePath, signIn, consent } = setup();
		let clientId = await register();
		let challenge = await challengeOf(VERIFIER);
		let path = authorizePath(clientId, {}, challenge);
		let { cookie, resume, response } = await signIn(path);
		let id = new URL(response.headers.get("location")!, ORIGIN).searchParams.get("resume")!;
		let derived = (label: string) =>
			new Uint8Array(hkdfSync("sha256", CONFIG.encryptionKey, "", label, 32));
		let sealed = resume.slice(resume.indexOf("=") + 1);
		let kept = (await decrypted(
			await imported(derived("chopin:oauth-resume:v1")),
			`chopin:oauth-resume:v1:${ORIGIN}`,
			new Uint8Array(Buffer.from(sealed, "base64url")),
		)) as { id: string; expiresAt: string; parameters: [string, string][] };
		expect([kept.id, kept.expiresAt]).toEqual([id, "2026-09-01T09:10:00.000Z"]);
		expect(new Map(kept.parameters).get("resource")).toBe(RESOURCE);

		let fields = await consent(path, cookie);
		let sessionId = cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf("."));
		let signed = createHmac("sha256", Buffer.from(derived("chopin:oauth-consent:v1")))
			.update(JSON.stringify([
				sessionId,
				clientId,
				"Atomic",
				"http://127.0.0.1:43123/callback",
				true,
				challenge,
				RESOURCE,
				["documents:read", "documents:write"],
				"client-state",
			]))
			.digest("base64url");
		expect(fields.consent).toBe(signed);
	});

	it("posts the request's fields from its consent form, and shows nothing else before its buttons", async () => {
		let { register, authorizePath, signIn, handle } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let html = await (await handle(path, { headers: { cookie } })).text();
		let form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
		let fields = form.slice(form.indexOf(">") + 1, form.indexOf("<button"));
		// Each input's attributes, whatever their order.
		let inputs = [...fields.matchAll(/<input\b([^>]*)>/g)].map(found => ({
			tag: found[0],
			attributes: Object.fromEntries(
				[...found[1]!.matchAll(/([a-z-]+)="([^"]*)"/g)].map(pair => [pair[1]!, pair[2]!]),
			),
		}));
		let hidden = inputs.filter(input => input.attributes.type === "hidden");
		expect(hidden.map(input => input.attributes.name).toSorted()).toEqual([
			"client_id",
			"code_challenge",
			"code_challenge_method",
			"consent",
			"redirect_uri",
			"resource",
			"response_type",
			"scope",
			"state",
		]);
		// Nothing but those hidden fields comes before the buttons, whatever the markup's spacing.
		let rest = hidden.reduce((left, input) => left.replace(input.tag, ""), fields);
		expect(rest.trim()).toBe("");
	});

	it("round-trips entity-like state values through the consent form without double-unescaping", async () => {
		let { register, authorizePath, signIn, consent, handle } = setup();
		let literal = '&quot;keep&quot;&amp;&lt;"raw"&gt;';
		let path = authorizePath(await register(), { state: literal }, await challengeOf(VERIFIER));
		let { cookie, resume, response } = await signIn(path);
		let fields = await consent(response.headers.get("location")!, `${cookie}; ${resume}`);
		expect(fields.state).toBe(literal);
		let approved = await handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		expect(approved.status).toBe(303);
		expect(new URL(approved.headers.get("location")!).searchParams.get("state")).toBe(literal);
	});

	it("sets no cookie on a consent page reached without a sign-in round", async () => {
		let { register, authorizePath, signIn, handle } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let shown = await handle(path, { headers: { cookie } });
		expect(shown.status).toBe(200);
		expect((shown.headers as Headers & { getSetCookie(): string[] }).getSetCookie()).toEqual([]);
	});

	it("sends a person whose GitHub sign-in GitHub no longer takes through GitHub again", async () => {
		let { register, authorizePath, signIn, handle, github, auth } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let refused = async (): Promise<never> => {
			throw new GitHubError("Bad credentials", 401);
		};
		github.user = refused;
		github.refresh = refused;
		auth.admission.invalidate([...github.seen].at(-1)!);
		let again = await handle(path, { headers: { cookie } });
		expect(again.status).toBe(302);
		expect(again.headers.get("location")).toStartWith("https://github.test/authorize");
	});

	it("sends a person whose sign-in starts after now through GitHub again", async () => {
		let { register, authorizePath, signIn, handle, clock } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		clock.advance(-1_000);
		let again = await handle(path, { headers: { cookie } });
		expect(again.status).toBe(302);
		expect(again.headers.get("location")).toStartWith("https://github.test/authorize");
	});

	it("answers access_denied at the app when GitHub's answer changes after the sign-in was checked: another account, bad credentials, or not admitted", async () => {
		for (let change of ["another account", "bad credentials", "not admitted"] as const) {
			let { register, authorizePath, signIn, handle, auth } = setup();
			let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
			let { cookie } = await signIn(path);
			let checked = auth.admission.user.bind(auth.admission);
			let calls = 0;
			// The sign-in's own check passes; the consent page's, just after it, gets the new answer.
			auth.admission.user = async token => {
				if (++calls === 1) return checked(token);
				if (change === "another account") {
					return { id: "U_mallory", login: "mallory", avatarUrl: "" };
				}
				if (change === "bad credentials") throw new GitHubError("Bad credentials", 401);
				throw new AdmissionDenied();
			};
			let denied = await handle(path, { headers: { cookie } });
			let back = new URL(denied.headers.get("location") ?? "http://none/");
			expect([
				change,
				denied.status,
				back.searchParams.get("error"),
				back.searchParams.get("error_description"),
			]).toEqual([change, 303, "access_denied", "This Chopin doesn't admit your GitHub account"]);
		}
	});

	it("names the app, and warns about an address on this computer, in its consent page's exact words", async () => {
		let { register, authorizePath, signIn, handle } = setup();
		let path = authorizePath(await register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await signIn(path);
		let local = await (await handle(path, { headers: { cookie } })).text();
		expect(local).toContain("<title>Connect Atomic</title>");
		expect(local).toContain(
			'<p class="warn">That address is on this computer: approve only if you just started this from an app you trust here.</p>',
		);
		let remote = setup();
		let response = await remote.handle("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "Remote", redirect_uris: ["https://app.example/cb"] }),
		});
		let id = ((await response.json()) as { client_id: string }).client_id;
		let remotePath = remote.authorizePath(
			id,
			{ redirect_uri: "https://app.example/cb" },
			await challengeOf(VERIFIER),
		);
		let signedIn = await remote.signIn(remotePath);
		let html = await (await remote.handle(remotePath, { headers: { cookie: signedIn.cookie } }))
			.text();
		let body = html.slice(html.indexOf("<main>") + 6, html.indexOf("<form"));
		expect(body).toBe(`<h1>Connect Remote to Chopin?</h1>
<p>Remote will act as <strong>alice</strong> at ${RESOURCE}. It will be able to:</p>
<ul><li>Read your documents and their decisions</li><li>Create and edit documents, answer decisions, and set what a document needs</li></ul>
<p class="muted">Remote is the name the app gave itself. After you approve, Chopin sends you back to app.example.</p>

<p class="muted">You can disconnect it at any time under Connected apps in your Chopin account menu. It also disconnects when you sign out of this browser session, when this sign-in ends early (as when Chopin no longer admits you or GitHub stops taking it), and after 30 days unused or 90 days after you approve, whichever comes first.</p>
`);
	});
});

describe("approving an app on Chopin's consent page, to the letter", () => {
	/** A person signed in, on the consent page of an app: what its form posts, and how. */
	async function shown(harness = setup()) {
		let path = harness.authorizePath(await harness.register(), {}, await challengeOf(VERIFIER));
		let { cookie } = await harness.signIn(path);
		let fields = await harness.consent(path, cookie);
		let post = (
			values: Record<string, string>,
			headers: Record<string, string> = { origin: ORIGIN },
		) => harness.handle("/oauth/authorize", form(values, { cookie, ...headers }));
		return { ...harness, path, cookie, fields, post };
	}

	/** The app's redirect: the error and the words it carries. */
	function deniedAt(answer: Response) {
		let back = new URL(answer.headers.get("location") ?? "http://none/");
		return [
			answer.status,
			back.searchParams.get("error"),
			back.searchParams.get("error_description"),
		];
	}

	it("takes an approval only from Chopin's own page", async () => {
		let { fields, post } = await shown();
		expect(await pageOf(await post({ ...fields, decision: "approve" }, {}))).toEqual({
			status: 403,
			title: "This approval didn't come from Chopin's page",
			detail: "Start again from the app.",
		});
	});

	it("says it can't read an approval that isn't a form, or is too large", async () => {
		let { fields, cookie, handle, post } = await shown();
		let json = await handle("/oauth/authorize", {
			method: "POST",
			headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
			body: JSON.stringify({ ...fields, decision: "approve" }),
		});
		let large = await post({ ...fields, decision: "approve", padding: "p".repeat(17_000) });
		for (let [answer, status] of [[json, 400], [large, 413]] as const) {
			expect(await pageOf(answer)).toEqual({
				status,
				title: "This approval can't be read",
				detail: "Start again from the app.",
			});
		}
	});

	it("says an approval from a sign-in more than ten minutes old has expired", async () => {
		let { fields, post, clock } = await shown();
		clock.advance(10 * 60_000 + 1);
		expect(await pageOf(await post({ ...fields, decision: "approve" }))).toEqual({
			status: 403,
			title: "This approval has expired",
			detail:
				"Approving needs a GitHub sign-in from the last ten minutes. Start again from the app.",
		});
	});

	it("tells the app the person declined", async () => {
		let { fields, post } = await shown();
		expect(deniedAt(await post({ ...fields, decision: "deny" }))).toEqual([
			303,
			"access_denied",
			"The person declined",
		]);
	});

	it("tells the app when Chopin stopped admitting the person between their sign-in's check and the approval", async () => {
		let harness = await shown();
		let checked = harness.auth.admission.user.bind(harness.auth.admission);
		let calls = 0;
		harness.auth.admission.user = async token => {
			if (++calls === 1) return checked(token);
			throw new AdmissionDenied();
		};
		expect(deniedAt(await harness.post({ ...harness.fields, decision: "approve" }))).toEqual([
			303,
			"access_denied",
			"This Chopin doesn't admit your GitHub account",
		]);
	});

	it("tells the app the sign-in ended before the approval was saved", async () => {
		let harness = await shown();
		harness.storage.oauth.approve = async () => false;
		expect(deniedAt(await harness.post({ ...harness.fields, decision: "approve" }))).toEqual([
			303,
			"access_denied",
			"Your Chopin sign-in ended before the approval was saved",
		]);
	});

	it("asks to try again in a minute when GitHub is limited or failing, or storage doesn't answer, and lets every other failure through", async () => {
		let busy = {
			status: 503,
			title: "Chopin can't finish this just now",
			detail: "GitHub or Chopin's storage didn't answer. Try again in a minute.",
		};
		for (
			let failure of [
				new GitHubError("Too many requests", 429),
				new GitHubError("Server error", 500),
				new GitHubError("Bad gateway", 502),
				new GitHubError("Unprocessable", 422),
				new GitHubError("Not found", 404),
				new Error("boom"),
			]
		) {
			let harness = await shown();
			let checked = harness.auth.admission.user.bind(harness.auth.admission);
			let calls = 0;
			harness.auth.admission.user = async token => {
				if (++calls === 1) return checked(token);
				throw failure;
			};
			let label = `${failure.name} ${failure instanceof GitHubError ? failure.status : ""}`;
			let transient = failure instanceof GitHubError && [429, 500, 502].includes(failure.status);
			if (transient) {
				let answer = await harness.handle(harness.path, { headers: { cookie: harness.cookie } });
				expect([label, answer.headers.get("retry-after"), await pageOf(answer)]).toEqual([
					label,
					"30",
					busy,
				]);
			} else {
				await expect(
					harness.handle(harness.path, { headers: { cookie: harness.cookie } }),
				).rejects.toBe(failure);
			}
		}
		let harness = await shown();
		harness.storage.oauth.approve = async () => {
			throw new StorageError("unavailable", "cannot reach PostgreSQL");
		};
		let answer = await harness.post({ ...harness.fields, decision: "approve" });
		expect([answer.headers.get("retry-after"), await pageOf(answer)]).toEqual(["30", busy]);
	});
});

describe("Chopin's token and revocation endpoints, to the letter and at their edges", () => {
	/** A code a person approved for a new app, not redeemed yet, made for `verifier`. */
	async function approvedCode(harness = setup(), verifier = VERIFIER) {
		let clientId = await harness.register();
		let path = harness.authorizePath(clientId, {}, await challengeOf(verifier));
		let { cookie } = await harness.signIn(path);
		let fields = await harness.consent(path, cookie);
		let approved = await harness.handle(
			"/oauth/authorize",
			form({ ...fields, decision: "approve" }, { cookie, origin: ORIGIN }),
		);
		let code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
		let redeem = (values: Record<string, string> = {}, headers: Record<string, string> = {}) =>
			harness.handle(
				"/oauth/token",
				form({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: verifier,
					redirect_uri: "http://127.0.0.1:43123/callback",
					...values,
				}, headers),
			);
		return { ...harness, clientId, code, cookie, redeem };
	}

	it("says why it refuses each code it won't redeem", async () => {
		let { redeem, clientId, handle } = await approvedCode();
		let missing = await handle(
			"/oauth/token",
			form({ grant_type: "authorization_code", client_id: clientId }),
		);
		expect(await errorOf(missing)).toEqual({
			status: 400,
			error: "invalid_request",
			description: "code and code_verifier are required",
		});
		for (
			let [values, error, description] of [
				[
					{ code: `chopin_ac_${"A".repeat(43)}` },
					"invalid_grant",
					"The code is not one this app was given",
				],
				[
					{ redirect_uri: "http://127.0.0.1:43123/elsewhere" },
					"invalid_grant",
					"redirect_uri differs from the authorization request's",
				],
				[
					{ resource: AGENT },
					"invalid_target",
					"resource differs from the authorization request's",
				],
				[
					{ code_verifier: `${VERIFIER}x` },
					"invalid_grant",
					"code_verifier doesn't match the code_challenge",
				],
			] as [Record<string, string>, string, string][]
		) {
			expect(await errorOf(await redeem(values))).toEqual({ status: 400, error, description });
		}
		expect((await redeem()).status).toBe(200);
	});

	it("takes no verifier longer than 128 characters, even one the challenge was made from", async () => {
		let long = "v".repeat(129);
		let { redeem } = await approvedCode(setup(), long);
		expect(await errorOf(await redeem())).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "code_verifier doesn't match the code_challenge",
		});
	});

	it("redeems a code until a minute after its approval, and not at the minute", async () => {
		let early = await approvedCode();
		early.clock.advance(CODE_MS - 1);
		expect((await early.redeem()).status).toBe(200);
		let late = await approvedCode();
		late.clock.advance(CODE_MS);
		expect(await errorOf(await late.redeem())).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The code has expired",
		});
	});

	it("takes no DPoP proof with a code past its minute, so the proof still serves its app's next request", async () => {
		let late = await approvedCode();
		let key = await proofKey();
		late.clock.advance(CODE_MS);
		let sent = await proof(key, late.clock.now);
		expect(await errorOf(await late.redeem({}, { dpop: sent }))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The code has expired",
		});
		let next = await approvedCode(late);
		expect((await next.redeem({}, { dpop: sent })).status).toBe(200);
	});

	it("ends the grant a code made when the code comes back, and refuses a code whose grant ended", async () => {
		let harness = await approvedCode();
		let first = (await (await harness.redeem()).json()) as { refresh_token: string };
		expect(await errorOf(await harness.redeem())).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The code was already used",
		});
		expect(await errorOf(await harness.refresh(harness.clientId, first.refresh_token))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The grant has ended",
		});
		let ended = await approvedCode();
		let grant = (await ended.storage.oauth.byCode(codeHash(ended.code)))!;
		await ended.storage.oauth.revoke(grant.id, ended.clock.now);
		expect(await errorOf(await ended.redeem())).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The code was already used",
		});
	});

	it("gives a code redeemed twice at once to one of the two, then ends its grant", async () => {
		let harness = await approvedCode();
		let answers = await Promise.all([harness.redeem(), harness.redeem()]);
		let statuses = answers.map(answer => answer.status).toSorted();
		expect(statuses).toEqual([200, 400]);
		let granted = (await answers.find(answer => answer.status === 200)!.json()) as {
			refresh_token: string;
		};
		expect(await errorOf(answers.find(answer => answer.status === 400)!)).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The code was already used",
		});
		expect((await harness.refresh(harness.clientId, granted.refresh_token)).status).toBe(400);
	});

	it("says why it refuses each refresh it won't make", async () => {
		let { register, connect, refresh, handle, storage, clock } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let made = new OAuthTokens(CONFIG.encryptionKey);
		let [grant] = await storage.oauth.list("U_alice");
		let unredeemed = await approvedCode();
		let pendingGrant = (await unredeemed.storage.oauth.byCode(codeHash(unredeemed.code)))!;
		let ask = (values: Record<string, string>) =>
			handle("/oauth/token", form({ grant_type: "refresh_token", client_id: clientId, ...values }));
		for (
			let [values, error, description] of [
				[
					{ refresh_token: "chopin_rt_nonsense" },
					"invalid_grant",
					"The refresh token is not one Chopin issued",
				],
				[
					{ refresh_token: made.refresh(crypto.randomUUID(), 1) },
					"invalid_grant",
					"The grant has ended",
				],
				[
					{ refresh_token: tokens.refresh_token, resource: AGENT },
					"invalid_target",
					`This grant is for ${RESOURCE} only`,
				],
				[
					{ refresh_token: tokens.refresh_token, scope: "documents:read work:start" },
					"invalid_scope",
					"A refresh can't add scopes the person didn't approve",
				],
			] as [Record<string, string>, string, string][]
		) {
			expect([description, await errorOf(await ask(values))]).toEqual([description, {
				status: 400,
				error,
				description,
			}]);
		}
		let repeated = new URLSearchParams([
			["grant_type", "refresh_token"],
			["client_id", clientId],
			["refresh_token", tokens.refresh_token],
			["scope", "documents:read"],
			["scope", "documents:write"],
		]);
		expect(
			await errorOf(
				await handle("/oauth/token", {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: repeated.toString(),
				}),
			),
		).toEqual({ status: 400, error: "invalid_request", description: "scope is repeated" });
		// A grant not redeemed yet has no refresh token, so one naming it is no grant's.
		expect(
			await errorOf(
				await unredeemed.handle(
					"/oauth/token",
					form({
						grant_type: "refresh_token",
						client_id: unredeemed.clientId,
						refresh_token: made.refresh(pendingGrant.id, 1),
					}),
				),
			),
		).toEqual({ status: 400, error: "invalid_grant", description: "The grant has ended" });
		// A token from a generation the grant never reached is refused, and the grant goes on.
		expect(await errorOf(await ask({ refresh_token: made.refresh(grant!.id, 2) }))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The refresh token was already used",
		});
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
		clock.advance(OAUTH_GRANT_IDLE_MS);
		expect(await errorOf(await refresh(clientId, made.refresh(grant!.id, 2)))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The grant has expired; sign in again",
		});
	});

	it("answers a narrower scope in the access token, the scopes in the order Chopin names them", async () => {
		let { register, connect, handle } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let narrowed = await handle(
			"/oauth/token",
			form({
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: tokens.refresh_token,
				scope: "documents:write offline_access documents:read",
			}),
		);
		expect(((await narrowed.json()) as { scope: string }).scope).toBe(
			"documents:read documents:write",
		);
	});

	it("tells an app approved at the address Chopin moved from to connect again here, and ends its grant", async () => {
		let before = setup();
		let clientId = await before.register();
		let tokens = await before.connect(clientId);
		let moved = setup({ ...CONFIG, origin: "https://moved.test" }, undefined, before.storage);
		expect(await errorOf(await moved.refresh(clientId, tokens.refresh_token))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "Chopin is now at https://moved.test; connect again",
		});
		expect(await errorOf(await before.refresh(clientId, tokens.refresh_token))).toEqual({
			status: 400,
			error: "invalid_grant",
			description: "The grant has ended",
		});
	});

	it("asks the app to try again after three reads that found the grant changing", async () => {
		let { register, connect, refresh, storage } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
		let reads = 0;
		storage.oauth.standsAt = async () => {
			reads++;
			return false;
		};
		// The previous token again, inside its grace: each read says the grant moved meanwhile.
		expect(await errorOf(await refresh(clientId, tokens.refresh_token))).toEqual({
			status: 503,
			error: "temporarily_unavailable",
			description: "The grant is changing; try again",
		});
		expect(reads).toBe(3);
	});

	it("lets a failure other than storage's through the token endpoint, and asks again later for storage's", async () => {
		let harness = await approvedCode();
		let boom = new Error("boom");
		let found = harness.storage.oauth.byCode.bind(harness.storage.oauth);
		harness.storage.oauth.byCode = async () => {
			throw boom;
		};
		await expect(harness.redeem()).rejects.toBe(boom);
		harness.storage.oauth.byCode = async () => {
			throw new StorageError("unavailable", "cannot reach PostgreSQL");
		};
		let down = await harness.redeem();
		expect([down.headers.get("retry-after"), await errorOf(down)]).toEqual(["5", {
			status: 503,
			error: "temporarily_unavailable",
			description: "Try again",
		}]);
		harness.storage.oauth.byCode = found;
		expect((await harness.redeem()).status).toBe(200);
	});

	it("revokes only what a form names with a token, and answers an unknown app's token as revoked while it goes on", async () => {
		let { register, connect, refresh, handle } = setup();
		let clientId = await register();
		let tokens = await connect(clientId);
		let json = await handle("/oauth/revoke", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: tokens.refresh_token, client_id: clientId }),
		});
		expect(await errorOf(json)).toEqual({
			status: 400,
			error: "invalid_request",
			description: "The body must be form-encoded",
		});
		expect(await errorOf(await handle("/oauth/revoke", form({ client_id: clientId })))).toEqual({
			status: 400,
			error: "invalid_request",
			description: "token is required",
		});
		let unknown = await handle("/oauth/revoke", form({ token: tokens.refresh_token }));
		expect([unknown.status, await unknown.json()]).toEqual([200, {}]);
		expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
	});

	it("acts for the grant's person with the token's scopes that the grant holds, and never through another person's sign-in", async () => {
		let { register, connect, auth, github, storage, clock, signIn, authorizePath } = setup();
		let tokens = await connect(await register(), "documents:read");
		let [grant] = await storage.oauth.list("U_alice");
		let wider = new OAuthTokens(CONFIG.encryptionKey).access(
			grant!.id,
			RESOURCE,
			["work:start", "documents:read"],
			clock.now,
		);
		let person = await auth.oauth!.accept(wider.token);
		expect([person?.user, person?.scopes]).toEqual([
			{ id: "U_alice", login: "alice", avatarUrl: "" },
			["documents:read"],
		]);
		github.account = { id: "U_bob", login: "bob", avatarUrl: "" };
		await signIn(authorizePath(await register(), {}, await challengeOf(VERIFIER)));
		let bobs = await auth.sessions.forUser("U_bob");
		expect(bobs?.user.id).toBe("U_bob");
		auth.sessions.forUser = async () => bobs;
		expect(await auth.oauth!.accept(tokens.access_token)).toBeUndefined();
	});

	it("says how many rows each sweep forgot", async () => {
		let harness = await approvedCode();
		harness.clock.advance(CODE_MS);
		expect(await harness.auth.oauth!.sweep()).toBe(1);
		expect(await harness.auth.oauth!.sweep()).toBe(0);
	});
});
