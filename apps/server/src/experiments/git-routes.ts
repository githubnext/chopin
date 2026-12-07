/**
 * The internal routes the git proxy's process asks Chopin's server, with the secret the two share
 * (GIT_PROXY_SECRET) as a bearer. They exist only while GIT_PROXY_SECRET is set, answer nothing
 * else, and set no cookie:
 *
 * - `GET /api/internal/git/keys`: the git audience's public keys that verify, by ID.
 * - `POST /api/internal/git/access` `{ token }`: whether a git token names a live launch now, its
 *   repository, its recorded base branch, and whether workflow edits are allowed (`gitAccess`).
 * - `POST /api/internal/git/installation-token` `{ token, repositoryId, permissions, repositoryFullName? }`:
 *   an installation token for exactly that launch's repository (`InstallationTokens`), with
 *   `workflows: write` only on write asks where workflow edits are allowed for the repository.
 * - `POST /api/internal/git/refs/*`: compare-and-swap branch ownership, pull-request branches, and
 *   branch holds (`DocumentRefStore`), fenced by the server's writer lease.
 * - `POST /api/internal/git/staging/*`: recording, deleting, and sweeping `refs/chopin/staging/*`
 *   refs left behind by a crashed push (`git_staging_refs`).
 */

import { timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { MintRefusal } from "./git-access";
import { stagingHolderOf, type StagingSweepResult } from "./git-staging-sweep";
import { type AccessDecision, isPlainBranchName } from "../git-proxy/access";
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from "../github/installation-tokens";
import type { InstallationTokens } from "../github/installation-tokens";
import type { Router } from "../http/router";
import type { Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";

export type GitProxyRefServices = {
	store: DocumentRefStore;
	lease(): Lease;
	now(): Promise<Date>;
	sweep(options: { olderThanMs: number; limit: number }): Promise<StagingSweepResult>;
};

export type GitProxyRoutes = {
	secret: string;
	/** The git audience's public keys that verify: each one's ID and raw key in base64url. */
	keys(): readonly { id: string; x: string }[];
	access(token: string): Promise<AccessDecision>;
	installations: InstallationTokens;
	/** Whether GITHUB_APP_WORKFLOW_REPOSITORIES allows workflow edits for `owner/name` (lowercase). */
	workflowEdits?(repository: string): boolean;
	/** Branch ownership, holds, and staging-ref persistence for pushes. */
	refs?: GitProxyRefServices;
};

const MAX_BODY_BYTES = 8 * 1024;
const MIN_HOLD_MS = 1_000;
const MAX_HOLD_MS = 5 * 60_000;
const MAX_SWEEP_AGE_MS = 24 * 60 * 60_000;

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
const repositoryId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_=-]+$/);
const repositoryFullName = z
	.string()
	.min(3)
	.max(140)
	.regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/);
const ownerSegment = z.string().min(1).max(39).regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
const nameSegment = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]{1,100}$/);
const branchRef = z
	.string()
	.min("refs/heads/".length + 1)
	.max(266)
	.refine(
		value =>
			value.startsWith("refs/heads/") && isPlainBranchName(value.slice("refs/heads/".length)),
		{ message: "must be a branch ref under refs/heads/" },
	);
const stagingRef = z
	.string()
	.min("refs/chopin/staging/".length + 3)
	.max(256)
	.refine(value => stagingHolderOf(value) !== undefined, {
		message: "must be a valid staging ref under refs/chopin/staging/",
	});
const holder = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/);
const documentId = z.string().min(1).max(256);
const sha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
const pushOperation = z.enum(["create", "update", "delete", "fast-forward"]);
const epoch = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const holdMs = z.number().int().min(MIN_HOLD_MS).max(MAX_HOLD_MS);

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
			repositoryId,
			permissions: z.enum(["read", "write"]),
			repositoryFullName: repositoryFullName.optional(),
		}).strict().parse(await jsonBody(request));
		let wantsWrite = asked.permissions === "write";
		let allowWorkflows = wantsWrite
			&& (asked.repositoryFullName === undefined
				? !!routes.workflowEdits
				: !!routes.workflowEdits?.(asked.repositoryFullName.toLowerCase()));
		let minted = await routes.installations.mint({
			gitToken: asked.token,
			repositoryId: asked.repositoryId,
			permissions: wantsWrite ? WRITE_PERMISSIONS : READ_PERMISSIONS,
			...(allowWorkflows ? { allowWorkflows: true } : {}),
		});
		return answer({
			token: minted.token,
			expiresAt: minted.expiresAt,
			...(minted.workflowEdits ? { workflowEdits: true } : {}),
		});
	});

	let refs = routes.refs;
	if (!refs) return;

	internal("POST", "/api/internal/git/refs/owner", async request => {
		let asked = z.object({ repositoryId, ref: branchRef }).strict().parse(await jsonBody(request));
		let owner = await refs.store.owner(asked);
		return answer({ owner: owner ?? null });
	});
	internal("POST", "/api/internal/git/refs/in-pr-branches", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, documentId })
			.strict()
			.parse(await jsonBody(request));
		let inPullRequestBranches = await refs.store.inPullRequestBranches(asked);
		return answer({ inPullRequestBranches });
	});
	internal("POST", "/api/internal/git/refs/take", async request => {
		let asked = z.object({
			repositoryId,
			ref: branchRef,
			holder,
			documentId,
			operation: pushOperation,
			epoch: epoch.optional(),
			holdMs,
		}).strict().parse(await jsonBody(request));
		let now = await refs.now();
		let taken = await refs.store.take(refs.lease(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
			documentId: asked.documentId,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			now,
			until: new Date(now.getTime() + asked.holdMs),
		});
		return answer({ taken });
	});
	internal("POST", "/api/internal/git/refs/renew", async request => {
		let asked = z.object({
			repositoryId,
			ref: branchRef,
			holder,
			documentId,
			operation: pushOperation,
			epoch: epoch.optional(),
			holdMs,
		}).strict().parse(await jsonBody(request));
		let now = await refs.now();
		let renewed = await refs.store.renew(refs.lease(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
			documentId: asked.documentId,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			now,
			until: new Date(now.getTime() + asked.holdMs),
		});
		return answer({ renewed });
	});
	internal("POST", "/api/internal/git/refs/release", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, holder })
			.strict()
			.parse(await jsonBody(request));
		await refs.store.release(refs.lease(), asked);
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/refs/created", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, holder, sha })
			.strict()
			.parse(await jsonBody(request));
		let owner = await refs.store.created(refs.lease(), asked);
		return answer({ owner: owner ?? null });
	});
	internal("POST", "/api/internal/git/refs/updated", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, holder, old: sha, sha })
			.strict()
			.parse(await jsonBody(request));
		let updated = await refs.store.updated(refs.lease(), asked);
		return answer({ updated });
	});
	internal("POST", "/api/internal/git/refs/deleted", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, holder, old: sha })
			.strict()
			.parse(await jsonBody(request));
		await refs.store.deleted(refs.lease(), asked);
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/refs/unknown", async request => {
		let asked = z
			.object({ repositoryId, ref: branchRef, holder })
			.strict()
			.parse(await jsonBody(request));
		await refs.store.unknown(refs.lease(), asked);
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/staging/record", async request => {
		let asked = z
			.object({ repositoryId, owner: ownerSegment, name: nameSegment, ref: stagingRef })
			.strict()
			.parse(await jsonBody(request));
		await refs.store.staging(refs.lease(), { ...asked, createdAt: await refs.now() });
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/staging/delete", async request => {
		let asked = z
			.object({ repositoryId, ref: stagingRef })
			.strict()
			.parse(await jsonBody(request));
		await refs.store.unstaged(refs.lease(), asked);
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/staging/sweep", async request => {
		let asked = z.object({
			olderThanMs: z.number().int().min(0).max(MAX_SWEEP_AGE_MS),
			limit: z.number().int().min(1).max(100).optional(),
		}).strict().parse(await jsonBody(request));
		let result = await refs.sweep({ olderThanMs: asked.olderThanMs, limit: asked.limit ?? 50 });
		return answer(result);
	});
}
