import {
	AI_PROXY_PATH,
	isAiProvider,
	isSubscriptionProvider,
} from "@chopin/protocol/ai-credentials";

import { ownOrigin } from "../auth/config";
import { StorageError } from "../storage/errors";
import { CredentialKeyUnavailable } from "../auth/sealing";
import { AiCredentialError } from "./credentials";

import type {
	AiCredentialList,
	AiSignInFinish,
	AiSignInStart,
	ConnectAiCredential,
} from "@chopin/protocol/ai-credentials";
import type { HostedAuth } from "../auth/routes";
import type { Router } from "../http/router";
import type { AiPlaceholder } from "../storage/model";
import type { AiCredentials } from "./credentials";
import type { AiUsage } from "./usage";

const BODY_LIMIT = 8 * 1024;

function json(value: unknown, status = 200): Response {
	return Response.json(value, {
		status,
		headers: {
			"cache-control": "no-store",
			"content-type": "application/json; charset=utf-8",
			"x-content-type-options": "nosniff",
		},
	});
}

function empty(status: number): Response {
	return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

function failed(err: unknown): Response {
	if (err instanceof AiCredentialError) {
		return json({ error: err.message, ...(err.restart ? { restart: true } : {}) }, err.status);
	}
	// Key Vault can't open a stored credential now: it is kept, and works again once Key Vault answers.
	if (err instanceof CredentialKeyUnavailable) {
		return json({
			error: "Chopin can't open this account's stored credentials now. Try again in a moment.",
		}, 503);
	}
	if (err instanceof StorageError && err.failure === "unavailable") {
		return json({ error: "storage is unavailable" }, 503);
	}
	return json({ error: "request failed" }, 500);
}

async function jsonObject(request: Request): Promise<Record<string, unknown> | undefined> {
	let declared = Number(request.headers.get("content-length") || "0");
	if (Number.isFinite(declared) && declared > BODY_LIMIT) return undefined;
	let source = await request.text();
	if (new TextEncoder().encode(source).length > BODY_LIMIT) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

async function connection(request: Request): Promise<ConnectAiCredential | undefined> {
	let body = await jsonObject(request);
	if (!body) return undefined;
	if (body.kind === "github-sign-in") return { kind: "github-sign-in" };
	if (body.kind === "api-key" && typeof body.secret === "string") {
		return { kind: "api-key", secret: body.secret };
	}
	return undefined;
}

/**
 * The current GitHub token of the person a launch runs for, which Chopin renews: their live browser
 * sign-in, wherever the launch runs, or, for the Planner session's turn still finishing after they
 * signed out of the browser, the sign-in that very turn rests on (`Sessions.forWork`): only the
 * launch that turn started with, or the one its session renewed it to (`owner` `session:<id>`), and
 * only while that turn runs. No machine holds a GitHub authorization of its own.
 */
export function githubSignIn(auth: HostedAuth) {
	return async (
		launch: Pick<AiPlaceholder, "userId" | "channelId" | "owner"> & { launchId?: string },
	): Promise<string | undefined> => {
		let session = launch.owner?.startsWith(SESSION_OWNER)
			? launch.owner.slice(SESSION_OWNER.length)
			: undefined;
		let login = launch.channelId === undefined || session === undefined
			? await auth.sessions.forUser(launch.userId)
			: await auth.sessions.forWork(launch.userId, {
				document: launch.channelId,
				session,
				...(launch.launchId === undefined ? {} : { launch: launch.launchId }),
			});
		return login?.access.token;
	};
}

/** How a Planner session's AI launch names what it is for (`AiPlaceholder.owner`). */
const SESSION_OWNER = "session:";

/**
 * The AI credentials a signed-in person connects, and Chopin's credential proxy. The list says
 * which providers are connected and how, never a secret; connecting, signing in to a subscription
 * and disconnecting take a request from Chopin's own origin. The proxy (see `aiProxy`) takes a launch's placeholder, not a
 * sign-in. With `usage`, a person reads the totals of their own launches' requests, and nobody
 * else's.
 */
export function registerAiRoutes(
	router: Router,
	auth: HostedAuth,
	options: {
		credentials: AiCredentials;
		proxy: (request: Request, url: URL) => Promise<Response>;
		usage?: AiUsage;
	},
): void {
	let { credentials, usage } = options;

	router.on("GET", "/api/ai/credentials", async request => {
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let listed = await credentials.list(session.user.id, session.access.token);
			return json({ credentials: listed } as AiCredentialList);
		} catch (err) {
			return failed(err);
		}
	});

	router.on("PUT", "/api/ai/credentials/:provider", async (request, _url, params) => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let provider = params.provider;
			if (!isAiProvider(provider)) return json({ error: "unknown provider" }, 404);
			let input = await connection(request);
			if (!input) return json({ error: "invalid request" }, 400);
			return json(
				await credentials.connect(session.user.id, provider, input, session.access.token),
			);
		} catch (err) {
			return failed(err);
		}
	});

	router.on("POST", "/api/ai/credentials/github-copilot/check", async request => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			return json(await credentials.check(session.user.id, session.access.token));
		} catch (err) {
			return failed(err);
		}
	});

	router.on("POST", "/api/ai/sign-ins/:provider", async (request, _url, params) => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let provider = params.provider;
			if (!isSubscriptionProvider(provider)) return json({ error: "unknown sign-in" }, 404);
			return json(credentials.startSignIn(session.user.id, provider) as AiSignInStart);
		} catch (err) {
			return failed(err);
		}
	});

	router.on("POST", "/api/ai/sign-ins/:provider/finish", async (request, _url, params) => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let provider = params.provider;
			if (!isSubscriptionProvider(provider)) return json({ error: "unknown sign-in" }, 404);
			let body = await jsonObject(request);
			let input = (body as Partial<AiSignInFinish> | undefined)?.input;
			if (typeof input !== "string" || !input.trim()) {
				return json({ error: "invalid request" }, 400);
			}
			return json(await credentials.completeSignIn(session.user.id, provider, input));
		} catch (err) {
			return failed(err);
		}
	});

	router.on("DELETE", "/api/ai/credentials/:provider", async (request, _url, params) => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let provider = params.provider;
			if (!isAiProvider(provider)) return json({ error: "unknown provider" }, 404);
			return empty(await credentials.disconnect(session.user.id, provider) ? 204 : 404);
		} catch (err) {
			return failed(err);
		}
	});

	if (usage) {
		router.on("GET", "/api/ai/usage", async request => {
			try {
				let session = await auth.sessions.authenticate(request);
				if (!session) return json({ error: "authentication required" }, 401);
				return json(await usage.summary(session.user.id));
			} catch (err) {
				return failed(err);
			}
		});
	}

	router.prefix(`${AI_PROXY_PATH}/`, (request, url) => options.proxy(request, url));
}
