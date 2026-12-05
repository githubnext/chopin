import { handler } from "../mcp";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { claimsMcpToken } from "../experiments/mcp-token";
import { GitHubError } from "../github/client";
import { hosted } from "./hosted";

import type { AuthConfig } from "../auth/config";
import type { HostedAuth } from "../auth/routes";
import type { Router } from "../http/router";
import type { HostedCallbacks, ImplementationPersistence } from "./hosted";

function failure(err: unknown): Response {
	if (err instanceof AdmissionDenied) return new Response("forbidden", { status: 403 });
	if (err instanceof GitHubError) {
		if (err.status === 401) return new Response("unauthorized", { status: 401 });
		if (err.status === 429 || err.status >= 500) {
			return new Response("GitHub access is temporarily unavailable", { status: 503 });
		}
	}
	return new Response("MCP request failed", { status: 500 });
}

/** The token an MCP request bears, as `hosted`'s caller reads it. */
const BEARER = /^Bearer\s+(\S+)$/i;

/**
 * What /mcp answers a request it takes as nobody's, as RFC 6750 and MCP's authorization spec ask: a
 * `Bearer` challenge in the server's realm, and, where the request bore a token, `invalid_token`
 * with why, in the header and in the body alike. A person's token whose sign-in has ended or expired
 * is told where they sign in again, the server's configured origin; a launch's token, which nobody
 * at its machine signs in for, only that it no longer works. Once Chopin serves its OAuth Protected
 * Resource Metadata, its address goes here too, as `resource_metadata`.
 */
function challenge(config: Pick<AuthConfig, "origin">, request: Request): Response {
	let origin = config.origin;
	let token = request.headers.get("authorization")?.match(BEARER)?.[1];
	let description = token === undefined
		? `Sign in at ${origin} to use these tools.`
		: claimsMcpToken(token) || token.startsWith("chopin_")
		? "This launch's Chopin token is no longer valid."
		: `Your ${new URL(origin).host} session has expired. Sign in again at ${origin}.`;
	// Only what RFC 6750 lets a challenge's quoted words hold.
	let quoted = description.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, "");
	let realm = `Bearer realm="${origin.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, "")}"`;
	return Response.json(
		token === undefined
			? { error_description: description }
			: { error: "invalid_token", error_description: description },
		{
			status: 401,
			headers: {
				"www-authenticate": token === undefined
					? realm
					: `${realm}, error="invalid_token", error_description="${quoted}"`,
			},
		},
	);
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
	let endpoint = handler(hosted(auth, persistence, callbacks));
	let route = async (request: Request): Promise<Response> => {
		if (request.headers.has("origin") && !ownOrigin(auth.config, request.headers.get("origin"))) {
			return protectedResponse(new Response("origin is not allowed", { status: 403 }));
		}
		let answered: Response;
		try {
			answered = await endpoint(request);
		} catch (err) {
			answered = failure(err);
		}
		return protectedResponse(answered.status === 401 ? challenge(auth.config, request) : answered);
	};
	router.on("GET", "/mcp", route);
	router.on("POST", "/mcp", route);
}
