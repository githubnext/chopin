/**
 * The internal routes the git proxy's process asks Chopin's server, with the secret the two share
 * (GIT_PROXY_SECRET) as a bearer. They exist only with GIT_PROXY=on, answer nothing else, and set
 * no cookie:
 *
 * - `GET /api/internal/git/keys`: the git audience's public keys that verify, by ID.
 * - `POST /api/internal/git/access` `{ token }`: whether a git token names a live launch now, and its
 *   repository (`gitAccess`).
 * - `POST /api/internal/git/installation-token` `{ token, repositoryId, permissions }`: an
 *   installation token for exactly that launch's repository (`InstallationTokens`).
 */

import { timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { MintRefusal, wirePermissions } from "./git-access";
import type { AccessDecision } from "../git-proxy/access";
import type { InstallationTokens } from "../github/installation-tokens";
import type { Router } from "../http/router";

export type GitProxyRoutes = {
	secret: string;
	/** The git audience's public keys that verify: each one's ID and raw key in base64url. */
	keys(): readonly { id: string; x: string }[];
	access(token: string): Promise<AccessDecision>;
	installations: InstallationTokens;
	/** Whether the repository `owner/name` allowed its launches' workflow edits. */
	workflowEdits(repository: string): boolean;
};

const MAX_BODY_BYTES = 8 * 1024;

function answer(value: unknown, status = 200): Response {
	return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

/** Whether a request carries the shared secret, compared in constant time. */
function holdsSecret(request: Request, secret: string): boolean {
	let expected = Buffer.from(`Bearer ${secret}`, "utf8");
	let given = Buffer.from(request.headers.get("authorization") ?? "", "utf8");
	return given.length === expected.length && timingSafeEqual(given, expected);
}

async function jsonBody(request: Request): Promise<unknown> {
	let text = await request.text();
	if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) throw new SyntaxError("too large");
	return JSON.parse(text);
}

const token = z.string().min(1).max(2048);

export function registerGitProxyRoutes(router: Router, routes: GitProxyRoutes): void {
	function internal(
		method: "GET" | "POST",
		path: string,
		action: (request: Request) => Promise<Response>,
	) {
		router.on(method, path, async request => {
			if (!holdsSecret(request, routes.secret)) {
				return answer({ error: "internal-forbidden" }, 403);
			}
			try {
				return await action(request);
			} catch (error) {
				if (error instanceof z.ZodError || error instanceof SyntaxError) {
					return answer({ error: "invalid-request" }, 400);
				}
				if (error instanceof MintRefusal) {
					return answer({ error: error.code, message: error.message }, error.status);
				}
				console.error(`chopin: ${method} ${path} failed -`, error);
				return answer({ error: "unavailable" }, 503);
			}
		});
	}
	internal("GET", "/api/internal/git/keys", async () => answer({ keys: routes.keys() }));
	internal("POST", "/api/internal/git/access", async request => {
		let asked = z.object({ token }).strict().parse(await jsonBody(request));
		let decision = await routes.access(asked.token);
		if (!decision.ok) {
			let { status, error, message } = decision.refusal;
			return answer({ error, message }, status);
		}
		return answer(decision.context);
	});
	internal("POST", "/api/internal/git/installation-token", async request => {
		let asked = z.object({
			token,
			repositoryId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_=-]+$/),
			permissions: z.enum(["read", "write"]),
		}).strict().parse(await jsonBody(request));
		let workflowEdits = false;
		if (asked.permissions === "write") {
			let decision = await routes.access(asked.token);
			if (!decision.ok) {
				let { status, error, message } = decision.refusal;
				return answer({ error, message }, status);
			}
			let { owner, name } = decision.context.repository;
			workflowEdits = routes.workflowEdits(`${owner}/${name}`.toLowerCase());
		}
		let minted = await routes.installations.mint({
			gitToken: asked.token,
			repositoryId: asked.repositoryId,
			permissions: wirePermissions(asked.permissions, workflowEdits),
		});
		return answer({ token: minted.token, expiresAt: minted.expiresAt });
	});
}
