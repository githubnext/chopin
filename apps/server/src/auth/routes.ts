import { GitHubClient, GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { CredentialKeyUnavailable } from "./sealing";
import { demoRoster } from "../demo/roster";
import { Admission, AdmissionDenied } from "./admission";
import { ownOrigin } from "./config";
import { AuthorizationEnded, OAuthAttempts, Sessions, SignInUnsettled } from "./session";
import { Machines } from "./machines";
import { DeviceAuthorization } from "./device";
import { LocalAuth } from "./local";
import { LocalCredentials } from "./local-store";
import { AllowedTeams } from "./teams";
import { problem } from "../oauth/page";
import { registerOAuthRoutes } from "../oauth/server";
import { registerGitHubWebhook } from "./github-webhook";

import type { KeyVaultHold } from "./key-vault-hold";
import type { AuthConfig } from "./config";
import type { SessionEnd } from "./session";
import type { GitHubApp } from "../github/app";
import type { GitHub, GitHubConditional } from "../github/client";
import type { Router } from "../http/router";
import type { DocumentFetching } from "../oauth/client-document";
import type { OAuthServer } from "../oauth/server";
import type { Lease, LoginRest } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

type Clock = () => Date;

const RETURN_PATH_MAX_LENGTH = 2_048;
const RESERVED_RETURN_PATHS = ["/api", "/auth", "/ws", "/mcp"];

type Dependencies = {
	config: AuthConfig;
	storage: StorageAdapter;
	github?: GitHub;
	clock?: Clock;
	/**
	 * This process's monotonic clock, in milliseconds, which with `clock` bounds how long a sign-in's
	 * admission is relied on (`Admission`); `performance.now()` unless a test gives another.
	 */
	monotonic?: () => number;
	agent?: boolean;
	device?: DeviceAuthorization;
	credentials?: LocalCredentials;
	delay?: (ms: number, signal: AbortSignal) => Promise<void>;
	onSessionRevoked?: (sessionId: string, ended?: SessionEnd) => Promise<void>;
	/**
	 * A browser signed out of a login while documents' Planner turns (`works`) rested on it: kept for
	 * them alone; what else rests on the login ends now (`Sessions`' `onSignedOut`).
	 */
	onSignedOut?: (sessionId: string, works: readonly string[]) => Promise<void>;
	/** Whether the turn a rest on a login was written for still runs (`Sessions`' `workRunning`). */
	workRunning?: (rest: LoginRest) => boolean;
	/** A person was signed out everywhere (`Sessions`' `onSignedOutEverywhere`). */
	onSignedOutEverywhere?: (userId: string) => Promise<void>;
	/** Storage no longer keeps a login this process ended (`Sessions`' `onDeleted`). */
	onDeleted?: (sessionId: string, ended?: SessionEnd) => void;
	/** Whether an AI launch is the one a rest's session holds now (`Sessions`' `launchCurrent`). */
	launchCurrent?: (rest: LoginRest, launchId: string) => boolean;
	onCredentialsWillRotate?: (sessionId: string, revision: number) => Promise<void>;
	/** The renewals the process holds while Key Vault doesn't answer (`KeyVaultHold`). */
	hold?: KeyVaultHold;
	/**
	 * The writer lease this process holds, which revoking a machine and binding an allowed team are
	 * written under.
	 */
	lease?: () => Lease;
	/**
	 * Whether this process holds the writer lease now: one that doesn't records no refusal, deletes
	 * no login and revokes nothing at GitHub as a login ends (`Sessions`' `writer`).
	 */
	writer?: () => boolean;
	/** The GitHub App acting as itself, which reads the teams GITHUB_ALLOWED_TEAMS names. */
	app?: GitHubApp;
	onMachineRevoked?: (machineId: string) => Promise<void>;
	/** A person signed in in this process: work that waited for their sign-in can go on. */
	onSignedIn?: (userId: string) => void;
	/** A push changed what a repository's bases are made from: see `registerGitHubWebhook`. */
	onBaseChanged?: (
		repository: { id: string; owner: string; name: string },
		head: string,
	) => Promise<
		number | undefined
	>;
	/**
	 * GitHub's webhook said a person revoked the App, a refusal found standing at `before`: what was
	 * minted on their word by then ends, signed in here or not.
	 */
	onGitHubRevoked?: (userId: string, before: Date) => void;
	/** How the authorization server fetches the metadata documents apps name themselves by. */
	clientDocuments?: DocumentFetching;
	/** How long OAuth waits on PostgreSQL before it answers 503 (`registerOAuthRoutes`). */
	oauthStorageDeadlineMs?: number;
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
	clock: Clock;
	/** Chopin's own OAuth authorization server, for `/mcp`; hosted deployments only. */
	oauth?: OAuthServer;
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
	// Key Vault can't open a stored sign-in now: it is kept, and works again once Key Vault answers.
	if (err instanceof CredentialKeyUnavailable) {
		let response = json(
			{ error: "Chopin can't open stored sign-ins now. Try again in a moment." },
			503,
		);
		response.headers.set("retry-after", "5");
		return response;
	}
	if (err instanceof StorageError) {
		let unavailable = err.failure === "unavailable";
		let response = json(
			{ error: unavailable ? "storage is unavailable" : "session storage failed" },
			unavailable ? 503 : 500,
		);
		// For now: as when a process past its writer lease can't make a sign-in or a sign-out last,
		// which the next writer can. Its cookie stays as it was.
		if (unavailable) response.headers.set("retry-after", "1");
		return response;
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
	let admission = new Admission(
		config,
		github,
		() => clock().getTime(),
		teams,
		dependencies.monotonic,
	);
	let secure = new URL(config.origin).protocol === "https:";
	let local: LocalAuth | undefined;
	let sessions = new Sessions(storage, secure, clock, {
		persistence: config.local ? undefined : {
			key: config.encryptionKey,
			origin: config.origin,
			previousOrigins: config.previousOrigins,
			clientId: config.clientId,
			...(config.credentialVault ? { vault: config.credentialVault } : {}),
		},
		refresh: refreshToken =>
			github.refresh({
				clientId: config.clientId,
				...(config.clientSecret && !config.local ? { clientSecret: config.clientSecret } : {}),
				refreshToken,
			}),
		beforeRefresh: dependencies.onCredentialsWillRotate,
		...(dependencies.hold ? { hold: dependencies.hold } : {}),
		...(dependencies.writer ? { writer: dependencies.writer } : {}),
		...(dependencies.lease ? { lease: dependencies.lease } : {}),
		// An ended login's token is revoked at GitHub, with the App's own credentials, so it can't be
		// used again wherever a copy of it went.
		...(github.revokeToken && config.clientSecret && !config.local
			? {
				revokeToken: (accessToken: string) =>
					github.revokeToken!({
						clientId: config.clientId,
						clientSecret: config.clientSecret!,
						accessToken,
					}),
			}
			: {}),
		// With them too, GitHub is asked whether a person's authorization stands where a login's
		// refresh token is refused, before every login of theirs ends for it.
		...(github.checkToken && config.clientSecret && !config.local
			? {
				checkToken: (accessToken: string) =>
					github.checkToken!({
						clientId: config.clientId,
						clientSecret: config.clientSecret!,
						accessToken,
					}),
			}
			: {}),
		// Signing out, expiring, losing admission or GitHub refusing the authorization all end a
		// sign-in here.
		onRevoked: async (id, ended) => {
			await local?.revoked(id);
			await dependencies.onSessionRevoked?.(id, ended);
		},
		onSignedOut: async (id, works) => {
			await dependencies.onSignedOut?.(id, works);
		},
		...(dependencies.workRunning ? { workRunning: dependencies.workRunning } : {}),
		...(dependencies.onSignedOutEverywhere
			? { onSignedOutEverywhere: dependencies.onSignedOutEverywhere }
			: {}),
		...(dependencies.launchCurrent ? { launchCurrent: dependencies.launchCurrent } : {}),
		...(dependencies.onDeleted ? { onDeleted: dependencies.onDeleted } : {}),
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
	// AUTH_MODE=local hands machines nothing for their launches.
	let machines = new Machines(storage, clock, {
		key: config.local ? undefined : config.encryptionKey,
		...(dependencies.lease ? { lease: dependencies.lease } : {}),
		...(dependencies.onMachineRevoked ? { revoked: dependencies.onMachineRevoked } : {}),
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
		context.oauth = registerOAuthRoutes(router, {
			config,
			storage,
			sessions,
			admission,
			clock,
			...(dependencies.clientDocuments ? { clientDocuments: dependencies.clientDocuments } : {}),
			...(dependencies.oauthStorageDeadlineMs
				? { storageDeadlineMs: dependencies.oauthStorageDeadlineMs }
				: {}),
			signIn: async (path, expectedUser) => {
				let issued = await attempts.issue(path, expectedUser);
				let location = github.authorize({
					clientId: config.clientId,
					redirectUri,
					state: issued.state,
					challenge: issued.challenge,
				});
				return redirected(location, 302, [issued.cookie]);
			},
		});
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
		if (config.webhookSecret) {
			registerGitHubWebhook(router, {
				secret: config.webhookSecret,
				storage,
				sessions,
				...(dependencies.writer ? { writer: dependencies.writer } : {}),
				...(dependencies.onGitHubRevoked ? { onRevoked: dependencies.onGitHubRevoked } : {}),
				...(dependencies.onBaseChanged ? { onBaseChanged: dependencies.onBaseChanged } : {}),
			});
		}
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
				// A refusal Chopin records from here on may be of the authorization this code gives: as of
				// now on the clock refusals are ordered by.
				let exchanging = await sessions.stamp();
				// Ready to keep what GitHub gives before it is asked: a seal, and a custody record that
				// stands until the login is stored, or what GitHub gave is revoked.
				let signIn = await sessions.signingIn();
				let grant: Awaited<ReturnType<typeof github.exchange>>;
				try {
					grant = await github.exchange({
						clientId: config.clientId,
						clientSecret: config.clientSecret!,
						redirectUri,
						code,
						verifier: stored.verifier,
					});
				} catch (err) {
					await sessions.signInLost(signIn, { error: err });
					throw err;
				}
				let session: Awaited<ReturnType<Sessions["issue"]>>;
				let signedIn: string;
				try {
					let profile = await admission.user(grant.accessToken);
					signedIn = profile.id;
					if (stored.expectedUser && stored.expectedUser !== profile.id) {
						await sessions.signInLost(signIn, { grant });
						// Approving an app needs the signed-in person's own GitHub account, not whichever
						// one this browser's GitHub session holds.
						let response = problem(
							`You signed in to GitHub as ${profile.login}`,
							"Approving the app needs the GitHub account you're signed in to Chopin with. To connect it as "
								+ `${profile.login} instead, sign out of Chopin, then start again from the app.`,
							403,
						);
						response.headers.append("set-cookie", clear);
						return response;
					}
					let now = clock();
					await storage.users.put({ ...profile, now });
					try {
						session = await sessions.issue(profile.id, grant, exchanging, signIn);
					} catch (err) {
						if (!(err instanceof AuthorizationEnded)) throw err;
						await sessions.signInLost(signIn, { grant });
						let response = problem(
							"Sign in again",
							"GitHub ended the authorization this sign-in used while it was under way, as when "
								+ "the GitHub App for Chopin is revoked. Sign in again to authorize it anew.",
							409,
						);
						response.headers.append("set-cookie", clear);
						return response;
					}
				} catch (err) {
					// Not stored: what GitHub gave is revoked, as nothing holds it. Where storage didn't say
					// whether it kept the login, it isn't.
					await sessions.signInLost(
						signIn,
						err instanceof SignInUnsettled ? { unsettled: true } : { grant },
					);
					throw err;
				}
				dependencies.onSignedIn?.(signedIn);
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
					...(local ? { auth: "local" } : {}),
					...(config.demoPersonas ? { demo: { actors: demoRoster(config).list() } } : {}),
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
					...(local ? { auth: "local" } : {}),
					// A sign-in kept from before Chopin ordered GitHub's refusals on one clock, which a
					// refusal of theirs since may cover: its browser is asked to sign in again.
					...(sessions.signInAgain(request) ? { signInAgain: "refused-since" } : {}),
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
			// Everywhere: every login of the signed-in person ends, and everything resting on them.
			let url = new URL(request.url);
			if (url.searchParams.get("everywhere") === "1") {
				let signedIn = await sessions.authenticate(request);
				if (!signedIn) return json({ error: "sign in to sign out everywhere" }, 401);
				// `as` names the person who confirmed it: a browser whose cookie is another account's by
				// now (another tab signed in as them) signs nobody out. It never chooses whose sign-ins
				// end, which is the cookie's account alone.
				let as = url.searchParams.get("as");
				if (as !== null && as !== signedIn.user.id) {
					return json(
						{ error: "this browser is signed in to another account now, so nobody was signed out" },
						409,
					);
				}
				await sessions.signOutEverywhere(signedIn.user.id);
				console.info(`[sessions] @${signedIn.user.login} signed out everywhere`);
			}
			// The apps this login approved are disconnected first, so a sign-out that has to be asked
			// again never leaves them behind.
			let signingOut = context.oauth && await sessions.named(request);
			if (signingOut) await context.oauth!.signingOut(signingOut);
			await sessions.revoke(request);
			await local?.logout(request).catch(() => {});
			let response = empty(204, sessions.clearCookie());
			if (local) response.headers.append("set-cookie", local.clearBinding);
			return response;
		} catch (err) {
			// Not signed out yet, as by a process past its writer lease: the cookie stays, and the
			// browser asks again (Retry-After), which reaches the next writer.
			return failure(err);
		}
	});
	return context;
}
