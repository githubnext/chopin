import { GitHubClient, GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { demoRoster } from "../demo/roster";
import { Admission, AdmissionDenied } from "./admission";
import { ownOrigin } from "./config";
import { OAuthAttempts, Sessions } from "./session";
import { Machines } from "./machines";
import { DeviceAuthorization } from "./device";
import { LocalAuth } from "./local";
import { LocalCredentials } from "./local-store";
import { AllowedTeams } from "./teams";
import { MACHINES_PATH } from "../http/machines-path";

import type { SetupAgent } from "@chopin/protocol/agents";
import type { AuthConfig } from "./config";
import type { SessionEnd } from "./session";
import type { GitHubApp } from "../github/app";
import type { GitHub, GitHubConditional, GitHubTokenGrant } from "../github/client";
import type { Router } from "../http/router";
import type { Lease } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

type Clock = () => Date;

const RETURN_PATH_MAX_LENGTH = 2_048;
const RESERVED_RETURN_PATHS = ["/api", "/auth", "/ws", "/mcp"];
/** The OAuth attempt's pairing when it authorizes pairing keys rather than one pairing's machine. */
const KEY_ATTEMPT = "key";

type Dependencies = {
	config: AuthConfig;
	storage: StorageAdapter;
	github?: GitHub;
	clock?: Clock;
	agent?: boolean;
	liveBuild?: boolean;
	/** CHOPIN_SETUP_AGENTS, told only to a signed-in person. */
	setupAgents?: SetupAgent[];
	device?: DeviceAuthorization;
	credentials?: LocalCredentials;
	delay?: (ms: number, signal: AbortSignal) => Promise<void>;
	onSessionRevoked?: (sessionId: string, ended?: SessionEnd) => Promise<void>;
	/** GitHub refused a person's authorization of the App through their machine, as recorded. */
	onUserRefused?: (userId: string) => Promise<void>;
	onCredentialsWillRotate?: (sessionId: string, revision: number) => Promise<void>;
	/**
	 * The writer lease this process holds, which revoking a machine and binding an allowed team are
	 * written under.
	 */
	lease?: () => Lease;
	/** The GitHub App acting as itself, which reads the teams GITHUB_ALLOWED_TEAMS names. */
	app?: GitHubApp;
	onMachineRevoked?: (machineId: string) => Promise<void>;
	/** A person signed in in this process: work that waited for their sign-in can go on. */
	onSignedIn?: (userId: string) => void;
};

export type HostedAuth = {
	config: AuthConfig;
	storage: StorageAdapter;
	github: GitHub;
	admission: Admission;
	/** The team each GITHUB_ALLOWED_TEAMS entry admits the members of. */
	teams?: AllowedTeams;
	sessions: Sessions;
	machines: Machines;
	/**
	 * Finishes a connector pairing once GitHub authorized a token pair for that machine, returning
	 * where the browser goes next; holds an authorization for the pairing keys a person mints in
	 * the browser sign-in that gave it; and drops it once that sign-in ends. Set by the connector
	 * routes.
	 */
	pairings: {
		complete?: (pairing: string, userId: string, grant: GitHubTokenGrant) => Promise<string>;
		authorized?: (userId: string, sessionId: string, grant: GitHubTokenGrant) => void;
		ended?: (sessionId: string) => void;
	};
	clock: Clock;
};

function headers(): Headers {
	return new Headers({
		"cache-control": "no-store",
		"content-type": "application/json; charset=utf-8",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	});
}

function json(value: unknown, status = 200, cookie?: string): Response {
	let responseHeaders = headers();
	if (cookie) responseHeaders.append("set-cookie", cookie);
	return Response.json(value, { status, headers: responseHeaders });
}

function empty(status: number, cookie?: string): Response {
	let responseHeaders = headers();
	responseHeaders.delete("content-type");
	if (cookie) responseHeaders.append("set-cookie", cookie);
	return new Response(null, { status, headers: responseHeaders });
}

function conditional<T extends object>(value: GitHubConditional<T>): Response {
	let responseHeaders = headers();
	if (value.etag) responseHeaders.set("etag", value.etag);
	if ("notModified" in value) {
		responseHeaders.delete("content-type");
		return new Response(null, { status: 304, headers: responseHeaders });
	}
	let { etag: _etag, ...body } = value;
	return Response.json(body, { headers: responseHeaders });
}

function redirected(location: string, status: 302 | 303, cookies: string[]): Response {
	let responseHeaders = new Headers({
		"cache-control": "no-store",
		location,
		"referrer-policy": "no-referrer",
	});
	for (let cookie of cookies) responseHeaders.append("set-cookie", cookie);
	return new Response(null, { status, headers: responseHeaders });
}

function failure(err: unknown): Response {
	if (err instanceof AdmissionDenied) {
		return json({ error: err.message }, 403);
	}
	if (err instanceof GitHubError) {
		return json({ error: err.message }, err.status);
	}
	if (err instanceof StorageError) {
		return json(
			{
				error: err.failure === "unavailable" ? "storage is unavailable" : "session storage failed",
			},
			err.failure === "unavailable" ? 503 : 500,
		);
	}
	return json({ error: "request failed" }, 500);
}

function page(url: URL): number | undefined {
	let values = url.searchParams.getAll("page");
	if (values.length === 0) return 1;
	if (values.length !== 1 || !/^\d+$/.test(values[0]!)) return undefined;
	let parsed = Number(values[0]);
	return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10_000 ? parsed : undefined;
}

function parameter(url: URL, name: string): string | undefined {
	let values = url.searchParams.getAll(name);
	return values.length === 1 && values[0] ? values[0] : undefined;
}

function returnPath(url: URL, origin: string): string {
	let values = url.searchParams.getAll("return_to");
	if (values.length !== 1) return "/";
	let value = values[0]!;
	if (
		!value
		|| value.length > RETURN_PATH_MAX_LENGTH
		|| !value.startsWith("/")
		|| value.startsWith("//")
		|| value.includes("\\")
	) return "/";
	let hasControl = [...value].some(character => {
		let code = character.charCodeAt(0);
		return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
	});
	if (hasControl) return "/";

	let target: URL;
	try {
		target = new URL(value, origin);
	} catch {
		return "/";
	}
	if (target.origin !== origin || target.pathname.startsWith("//")) return "/";
	if (
		RESERVED_RETURN_PATHS.some(path =>
			target.pathname === path || target.pathname.startsWith(`${path}/`)
		)
	) return "/";
	let canonical = target.pathname + target.search + target.hash;
	return canonical.length <= RETURN_PATH_MAX_LENGTH ? canonical : "/";
}

/** Register the GitHub OAuth and authenticated session surface. */
export function registerAuthRoutes(
	router: Router,
	dependencies: Dependencies,
): HostedAuth {
	let clock = dependencies.clock ?? (() => new Date());
	let config = dependencies.config;
	let storage = dependencies.storage;
	let github = dependencies.github ?? new GitHubClient();
	let teams = new AllowedTeams(config.allowedTeams ?? [], {
		app: dependencies.app,
		store: storage.allowedTeams,
		...(dependencies.lease ? { lease: dependencies.lease } : {}),
		clock: () => clock().getTime(),
	});
	let admission = new Admission(config, github, () => clock().getTime(), teams);
	let secure = new URL(config.origin).protocol === "https:";
	let local: LocalAuth | undefined;
	let sessions = new Sessions(storage, secure, clock, {
		persistence: config.local ? undefined : {
			key: config.encryptionKey,
			origin: config.origin,
			previousOrigins: config.previousOrigins,
			clientId: config.clientId,
		},
		refresh: refreshToken =>
			github.refresh({
				clientId: config.clientId,
				...(config.clientSecret && !config.local ? { clientSecret: config.clientSecret } : {}),
				refreshToken,
			}),
		beforeRefresh: dependencies.onCredentialsWillRotate,
		// Signing out, expiring, losing admission or GitHub refusing the authorization all end a
		// sign-in here.
		onRevoked: async (id, ended) => {
			context.pairings.ended?.(id);
			await local?.revoked(id);
			await dependencies.onSessionRevoked?.(id, ended);
		},
		persist: config.local
			? (id, grant, revision) => local!.persist(id, grant, revision)
			: undefined,
		cookieSuffix: config.local ? `_${config.local.port}` : undefined,
		authorize: async (user, token) => {
			if (config.local) return admission.allowed(token, user.id);
			try {
				return (await admission.user(token)).id === user.id;
			} catch (err) {
				if (err instanceof AdmissionDenied) return false;
				throw err;
			}
		},
		invalidate: token => admission.invalidate(token),
	});
	if (config.local) {
		local = new LocalAuth({
			config,
			storage,
			sessions,
			admission,
			github,
			device: dependencies.device,
			credentials: dependencies.credentials,
			clock: () => clock().getTime(),
			delay: dependencies.delay,
		});
	}
	let refresh = (refreshToken: string) =>
		github.refresh({
			clientId: config.clientId,
			...(config.clientSecret && !config.local ? { clientSecret: config.clientSecret } : {}),
			refreshToken,
		});
	// AUTH_MODE=local has no client secret to mint a machine its own token pair.
	let machines = new Machines(storage, clock, {
		key: config.local ? undefined : config.encryptionKey,
		origin: config.origin,
		previousOrigins: config.previousOrigins,
		clientId: config.clientId,
		refresh,
		authorize: async (userId, token) => {
			try {
				return (await admission.user(token)).id === userId;
			} catch (err) {
				if (err instanceof AdmissionDenied) return false;
				throw err;
			}
		},
		invalidate: token => admission.invalidate(token),
		...(dependencies.lease ? { lease: dependencies.lease } : {}),
		...(dependencies.onMachineRevoked ? { revoked: dependencies.onMachineRevoked } : {}),
		// Unless they signed in since GitHub last took the machine's token, it is theirs it refused.
		refused: async (userId, validAt) => {
			if (await storage.githubRefusals.refuse(userId, clock(), validAt)) {
				await dependencies.onUserRefused?.(userId);
			}
		},
	});
	let attempts = new OAuthAttempts(config.encryptionKey, secure, clock);
	let redirectUri = `${config.origin}/auth/github/callback`;
	let context: HostedAuth = {
		config,
		storage,
		github,
		admission,
		teams,
		sessions,
		machines,
		pairings: {},
		clock,
	};
	if (local) {
		let flow = local;
		let allowed = (request: Request) =>
			(request.headers.get("host") ?? new URL(request.url).host) === new URL(config.origin).host;
		let mutating = (request: Request) =>
			allowed(request)
			&& request.headers.get("origin") === config.origin;
		let response = (result: { status: string; cookies?: string[]; [key: string]: unknown }) => {
			let { cookies = [], ...body } = result;
			let answer = json(body);
			for (let value of cookies) answer.headers.append("set-cookie", value);
			return answer;
		};
		router.on("POST", "/auth/device", async request => {
			if (!mutating(request)) return json({ error: "origin is not allowed" }, 403);
			try {
				let result = await flow.start(request);
				return response({ ...result.body, cookies: [result.cookie] });
			} catch {
				return json(
					{ status: "failed", message: "GitHub device authorization is unavailable" },
					502,
				);
			}
		});
		router.on("GET", "/auth/device", request => {
			if (!allowed(request)) return json({ error: "origin is not allowed" }, 403);
			return response(flow.status(request) ?? { status: "cancelled" });
		});
		router.on("POST", "/auth/device/cancel", request => {
			if (!mutating(request)) return json({ error: "origin is not allowed" }, 403);
			return response({ ...flow.cancel(request), cookies: [flow.clearAttempt] });
		});
		router.on("POST", "/auth/device/complete", async request => {
			if (!mutating(request)) return json({ error: "origin is not allowed" }, 403);
			let result = await flow.complete(request);
			return response(result ?? { status: "cancelled" });
		});
		router.on("POST", "/auth/device/consent", async request => {
			if (!mutating(request)) return json({ error: "origin is not allowed" }, 403);
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return json({ error: "invalid choice" }, 400);
			}
			if (
				!body || typeof body !== "object"
				|| typeof (body as { accept?: unknown }).accept !== "boolean"
			) {
				return json({ error: "invalid choice" }, 400);
			}
			let result = await flow.complete(request, (body as { accept: boolean }).accept);
			return response(result ?? { status: "cancelled" });
		});
	}

	if (!local) {
		router.on("GET", "/auth/github", async (_request, url) => {
			let issued = await attempts.issue(returnPath(url, config.origin));
			let location = github.authorize({
				clientId: config.clientId,
				redirectUri,
				state: issued.state,
				challenge: issued.challenge,
			});
			return redirected(location, 302, [issued.cookie]);
		});
		// GitHub refresh tokens are single-use, so a paired machine gets its own authorization
		// rather than a copy of the browser login's. An App the person already authorized returns
		// at once without asking again. `?key` authorizes the next machine a pairing key pairs.
		router.on("GET", "/auth/github/connector", async (_request, url) => {
			let pairing = url.searchParams.has("key") ? KEY_ATTEMPT : parameter(url, "pairing");
			if (!pairing || pairing !== KEY_ATTEMPT && !/^[0-9a-f-]{36}$/.test(pairing)) {
				return json({ error: "pairing is missing or invalid" }, 400);
			}
			let issued = await attempts.issue(undefined, pairing);
			let location = github.authorize({
				clientId: config.clientId,
				redirectUri,
				state: issued.state,
				challenge: issued.challenge,
			});
			return redirected(location, 302, [issued.cookie]);
		});
	}

	router.on("GET", "/auth/github/install", () =>
		redirected(
			`https://github.com/apps/${encodeURIComponent(config.appSlug)}/installations/new`,
			302,
			[],
		));

	// GitHub's installation_id query parameter is intentionally ignored. API access is
	// always re-established from the signed-in user's token.
	router.on("GET", "/auth/github/setup", async request => {
		let authenticated = await sessions.authenticate(request).catch(() => undefined);
		if (authenticated) admission.invalidate(authenticated.access.token);
		return redirected("/?repository_access=changed", 303, []);
	});

	if (!local) {
		router.on("GET", "/auth/github/callback", async (request, url) => {
			let clear = attempts.clearCookie();
			try {
				if (url.searchParams.has("error")) {
					return json({ error: "GitHub authorization was denied" }, 400, clear);
				}
				let code = parameter(url, "code");
				let state = parameter(url, "state");
				let stored = await attempts.read(request);
				if (!code || !state || !stored || stored.state !== state) {
					return json({ error: "OAuth state is missing or invalid" }, 400, clear);
				}
				let grant = await github.exchange({
					clientId: config.clientId,
					clientSecret: config.clientSecret!,
					redirectUri,
					code,
					verifier: stored.verifier,
				});
				let profile = await admission.user(grant.accessToken);
				let now = clock();
				await storage.users.put({ ...profile, now });
				if (stored.pairing === KEY_ATTEMPT) {
					// Held for the account signed in here only, which is the one that mints the key.
					let session = await sessions.authenticate(request);
					if (!session) return json({ error: "Sign in to Chopin first." }, 403, clear);
					if (session.user.id !== profile.id) {
						return json(
							{
								error: `GitHub authorized @${profile.login}, but you are signed in to Chopin as `
									+ `@${session.user.login}.`,
							},
							403,
							clear,
						);
					}
					let authorized = context.pairings.authorized;
					if (!authorized) return json({ error: "pairing is unavailable" }, 404, clear);
					authorized(profile.id, session.session.id, grant);
					return redirected(`${MACHINES_PATH}?server`, 303, [clear]);
				}
				if (stored.pairing) {
					let complete = context.pairings.complete;
					if (!complete) return json({ error: "pairing is unavailable" }, 404, clear);
					return redirected(await complete(stored.pairing, profile.id, grant), 303, [clear]);
				}
				let session = await sessions.issue(profile.id, grant);
				dependencies.onSignedIn?.(profile.id);
				return redirected(stored.returnPath ?? "/", 303, [clear, session.cookie]);
			} catch (err) {
				let response = failure(err);
				response.headers.append("set-cookie", clear);
				return response;
			}
		});
	}

	router.on("GET", "/api/session", async request => {
		try {
			let authenticated = await sessions.authenticate(request);
			let restoredCookie: string | undefined;
			let clearBinding = false;
			if (!authenticated && local) {
				let restored = await local.restore(request);
				restoredCookie = restored.cookie;
				clearBinding = !!restored.clear;
				if (restored.cookie) {
					authenticated = await sessions.authenticate(
						new Request(request.url, {
							headers: { cookie: restored.cookie.split(";", 1)[0]! },
						}),
					);
				}
			}
			let reply = authenticated
				? json({
					agent: dependencies.agent ?? true,
					...(dependencies.liveBuild ? { liveBuild: true } : {}),
					...(local ? { auth: "local" } : {}),
					...(config.demoPersonas ? { demo: { actors: demoRoster(config).list() } } : {}),
					...(dependencies.setupAgents?.length ? { setupAgents: dependencies.setupAgents } : {}),
					installUrl: "/auth/github/install",
					user: {
						id: authenticated.user.id,
						login: authenticated.user.login,
						avatarUrl: authenticated.user.avatarUrl,
					},
					expiresAt: authenticated.session.expiresAt.toISOString(),
				})
				: json({
					user: null,
					agent: dependencies.agent ?? true,
					...(dependencies.liveBuild ? { liveBuild: true } : {}),
					...(local ? { auth: "local" } : {}),
				});
			if (restoredCookie) reply.headers.append("set-cookie", restoredCookie);
			if (clearBinding) reply.headers.append("set-cookie", local!.clearBinding);
			return reply;
		} catch (err) {
			return failure(err);
		}
	});

	router.on("GET", "/api/github/installations", async (request, url) => {
		try {
			let requestedPage = page(url);
			if (!requestedPage) {
				return json({ error: "page must be an integer between 1 and 10000" }, 400);
			}
			let authenticated = await sessions.authenticate(request);
			if (!authenticated) return json({ error: "authentication required" }, 401);
			try {
				let result = await sessions.use(
					authenticated,
					token =>
						github.installations(token, requestedPage, {
							ifNoneMatch: request.headers.get("if-none-match") ?? undefined,
						}),
				);
				return conditional(result.value);
			} catch (err) {
				if (err instanceof GitHubError && err.status === 401) {
					return json({ error: "GitHub authorization expired" }, 401, sessions.clearCookie());
				}
				throw err;
			}
		} catch (err) {
			return failure(err);
		}
	});

	router.on(
		"GET",
		"/api/github/installations/:installationId/repositories",
		async (request, url, params) => {
			try {
				let requestedPage = page(url);
				if (!requestedPage) {
					return json({ error: "page must be an integer between 1 and 10000" }, 400);
				}
				let installationId = params.installationId!;
				if (!/^\d+$/.test(installationId)) {
					return json({ error: "installation not found" }, 404);
				}
				let authenticated = await sessions.authenticate(request);
				if (!authenticated) return json({ error: "authentication required" }, 401);
				try {
					let result = await sessions.use(
						authenticated,
						token =>
							github.installationRepositories(token, installationId, requestedPage, {
								ifNoneMatch: request.headers.get("if-none-match") ?? undefined,
							}),
					);
					return conditional(result.value);
				} catch (err) {
					if (err instanceof GitHubError && err.status === 401) {
						return json(
							{ error: "GitHub authorization expired" },
							401,
							sessions.clearCookie(),
						);
					}
					throw err;
				}
			} catch (err) {
				return failure(err);
			}
		},
	);

	router.on("POST", "/auth/logout", async request => {
		if (!ownOrigin(config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			await sessions.revoke(request);
			await local?.logout(request).catch(() => {});
			let response = empty(204, sessions.clearCookie());
			if (local) response.headers.append("set-cookie", local.clearBinding);
			return response;
		} catch (err) {
			return failure(err);
		}
	});
	return context;
}
