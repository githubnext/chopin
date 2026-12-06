import { handler } from "../mcp";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { claimsMcpToken } from "../experiments/mcp-token";
import { BASELINE } from "../oauth/scopes";
import {
	AuthorizationPending,
	PENDING_RETRY_S,
	STORAGE_RETRY_S,
	TokenCheckUnavailable,
} from "../oauth/server";
import { claimsAccessToken } from "../oauth/tokens";
import { GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { BEARER, hosted } from "./hosted";

import type { HostedAuth } from "../auth/routes";
import type { Router } from "../http/router";
import type { HostedCallbacks, ImplementationPersistence } from "./hosted";

/**
 * What an MCP call is answered when storage was unavailable for it, as while PostgreSQL fails over
 * and refuses or resets connections, or once this process no longer holds the writer lease: a
 * JSON-RPC error a client shows as it is, beside the HTTP 503 and Retry-After. Its request's id
 * isn't read here, so the error names none.
 */
const STORAGE_UNREACHABLE = JSON.stringify({
	jsonrpc: "2.0",
	id: null,
	error: {
		code: -32000,
		message: "Chopin couldn't complete this request just now. Send it again in a few seconds. A "
			+ "call that changes something may already have made part or all of its change, so check "
			+ "what it changes before you send it again.",
		data: { retryAfterSeconds: STORAGE_RETRY_S },
	},
});

function failure(err: unknown): Response {
	if (err instanceof AdmissionDenied) return new Response("forbidden", { status: 403 });
	// The person's token stays good; GitHub's answer about them isn't in yet.
	if (err instanceof AuthorizationPending) {
		return new Response(err.message, {
			status: 503,
			headers: { "retry-after": String(PENDING_RETRY_S) },
		});
	}
	// The app's token may still be good: it keeps it and calls again, rather than signing in anew.
	if (err instanceof TokenCheckUnavailable) {
		return new Response(err.message, {
			status: 503,
			headers: { "retry-after": String(STORAGE_RETRY_S) },
		});
	}
	if (err instanceof StorageError && err.failure === "unavailable") {
		return new Response(STORAGE_UNREACHABLE, {
			status: 503,
			headers: { "content-type": "application/json", "retry-after": String(STORAGE_RETRY_S) },
		});
	}
	if (err instanceof GitHubError) {
		if (err.status === 401) return new Response("unauthorized", { status: 401 });
		if (err.status === 429 || err.status >= 500) {
			return new Response("GitHub access is temporarily unavailable", {
				status: 503,
				headers: { "retry-after": "5" },
			});
		}
	}
	return new Response("MCP request failed", { status: 500 });
}

/** Only what RFC 6750 lets a challenge's quoted words hold. */
function quotable(value: string): string {
	return value.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, "");
}

/**
 * The start of every challenge /mcp makes: a `Bearer` challenge in the server's realm and, where
 * Chopin is the authorization server, where its Protected Resource Metadata is (RFC 9728 §5.1).
 */
function bearer(auth: Pick<HostedAuth, "config" | "oauth">): string {
	let realm = `Bearer realm="${quotable(auth.config.origin)}"`;
	return auth.oauth ? `${realm}, resource_metadata="${quotable(auth.oauth.metadata)}"` : realm;
}

/**
 * What /mcp answers a request whose own bearer names nobody, as RFC 6750 and MCP's authorization
 * spec ask: a `Bearer` challenge naming the Protected Resource Metadata and, with no token, the
 * scopes to ask for; where the request bore a token, `invalid_token` with why, in the header and in
 * the body alike; a bearer token that isn't one, `invalid_request`. A person whose sign-in has
 * ended or expired is told where they sign in again, the server's configured origin; a launch's
 * token, which nobody at its machine signs in for, only that it no longer works.
 */
function challenge(auth: Pick<HostedAuth, "config" | "oauth">, request: Request): Response {
	let origin = auth.config.origin;
	let realm = bearer(auth);
	let authorization = request.headers.get("authorization");
	let token = authorization?.match(BEARER)?.[1];
	// A bearer token that isn't one as RFC 6750 writes it is a malformed request, not a token that
	// has stopped working. Another scheme altogether is answered as no token is (its section 3).
	if (authorization !== null && token === undefined && /^Bearer(?:\s|$)/i.test(authorization)) {
		let description = "This request's bearer token isn't one.";
		return Response.json({ error: "invalid_request", error_description: description }, {
			status: 400,
			headers: {
				"www-authenticate": `${realm}, error="invalid_request", error_description="${description}"`,
			},
		});
	}
	let description = token === undefined
		? `Sign in at ${origin} to use these tools.`
		: claimsAccessToken(token)
		? `This app's sign-in to ${
			new URL(origin).host
		} has ended or expired, or is for another of its `
			+ `services. Sign in at ${origin}, or connect the app again.`
		: claimsMcpToken(token) || token.startsWith("chopin_")
		? "This launch's Chopin token is no longer valid."
		: `Your ${new URL(origin).host} session has expired. Sign in again at ${origin}.`;
	let scope = auth.oauth ? `, scope="${BASELINE.join(" ")}"` : "";
	return Response.json(
		token === undefined
			? { error_description: description }
			: { error: "invalid_token", error_description: description },
		{
			status: 401,
			headers: {
				"www-authenticate": token === undefined
					? `${realm}${scope}`
					: `${realm}, error="invalid_token", error_description="${quotable(description)}"`,
			},
		},
	);
}

/** A tool call whose token lacks the scope it needs: which one, to ask for at a new sign-in. */
function insufficient(auth: Pick<HostedAuth, "config" | "oauth">, scope: string): Response {
	let description =
		`This call needs the scopes ${scope}, which this app's sign-in doesn't all hold.`;
	return Response.json({ error: "insufficient_scope", error_description: description }, {
		status: 403,
		headers: {
			"www-authenticate": `${bearer(auth)}, error="insufficient_scope", scope="${
				quotable(scope)
			}", error_description="${quotable(description)}"`,
		},
	});
}

function protectedResponse(response: Response): Response {
	let headers = new Headers(response.headers);
	headers.set("cache-control", "no-store");
	headers.set("x-content-type-options", "nosniff");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/** Register the hosted MCP endpoint. */
export function registerMcpRoutes(
	router: Router,
	auth: HostedAuth,
	persistence?: ImplementationPersistence,
	callbacks?: HostedCallbacks,
): void {
	// Only a request whose own bearer names nobody is challenged: a 401 from a credential the server
	// holds, which a tool's work met, says nothing of the caller's token.
	let endpoint = handler({
		...hosted(auth, persistence, callbacks),
		refuse: request => challenge(auth, request),
		insufficient: (_request, scope) => insufficient(auth, scope),
	});
	let route = async (request: Request): Promise<Response> => {
		if (request.headers.has("origin") && !ownOrigin(auth.config, request.headers.get("origin"))) {
			return protectedResponse(new Response("origin is not allowed", { status: 403 }));
		}
		try {
			return protectedResponse(await endpoint(request));
		} catch (err) {
			return protectedResponse(failure(err));
		}
	};
	router.on("GET", "/mcp", route);
	router.on("POST", "/mcp", route);
}
