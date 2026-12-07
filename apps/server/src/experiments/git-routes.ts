/**
 * The internal routes the git proxy's process asks Chopin's server, with the secret the two share
 * (GIT_PROXY_SECRET) as a bearer. They exist only while GIT_PROXY_SECRET is set, answer nothing
 * else, and set no cookie:
 *
 * - `GET /api/internal/git/keys`: the git audience's public keys that verify, by ID.
 * - `POST /api/internal/git/access` `{ token }`: whether a git token names a live launch now, its
 *   repository, its recorded base branch, and whether workflow edits are allowed (`gitAccess`).
 * - `POST /api/internal/git/installation-token` `{ token, repositoryId, permissions }`:
 *   an installation token for exactly that launch's repository (`InstallationTokens`), with
 *   `workflows: write` only on write asks where Chopin's signing boundary confirms the repository's
 *   current canonical GitHub name is allowed workflow edits.
 * - `POST /api/internal/git/refs/*`: compare-and-swap branch ownership, pull-request branches, and
 *   branch holds (`DocumentRefStore`), bound to a live authorized launch token and server-signed
 *   hold-generation operation tokens, and fenced by the server's writer lease.
 * - `POST /api/internal/git/staging/*`: recording and deleting `refs/chopin/staging/*` refs bound
 *   to an active authorized hold generation and server-issued staging-row generation, and sweeping
 *   stale server-recorded staging refs after a crash (`git_staging_refs`).
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { MintRefusal } from "./git-access";
import { stagingHolderOf, stagingRefName, type StagingSweepResult } from "./git-staging-sweep";
import { type AccessContext, type AccessDecision, isPlainBranchName } from "../git-proxy/access";
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from "../github/installation-tokens";
import type { InstallationTokens } from "../github/installation-tokens";
import type { Router } from "../http/router";
import type { Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";

export type GitProxyRefServices = {
	store: DocumentRefStore;
	lease(): Lease;
	now(): Promise<Date>;
	/** Server-only HMAC key (>= 32 bytes, distinct from `GIT_PROXY_SECRET`) binding push operations. */
	operationKey: Uint8Array;
	sweep(options: { olderThanMs: number; limit: number }): Promise<StagingSweepResult>;
};

export type GitProxyRoutes = {
	secret: string;
	/** The git audience's public keys that verify: each one's ID and raw key in base64url. */
	keys(): readonly { id: string; x: string }[];
	access(token: string): Promise<AccessDecision>;
	installations: InstallationTokens;
	/** Branch ownership, holds, and staging-ref persistence for pushes. */
	refs?: GitProxyRefServices;
};

const MAX_BODY_BYTES = 8 * 1024;
const MIN_HOLD_MS = 1_000;
const MAX_HOLD_MS = 5 * 60_000;
const SETTLE_GRACE_MS = 60_000;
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
const operationToken = z.string().min(1).max(2048);
const stagingToken = z.string().min(1).max(2048);
const repositoryId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_=-]+$/);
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
const holder = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9._-]+$/)
	.refine(value => value !== "." && value !== ".." && !value.includes(".."), {
		message: "invalid holder",
	});
const documentId = z.string().min(1).max(256);
const sha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
const pushOperation = z.enum(["create", "update", "delete", "fast-forward"]);
const positiveInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const stagingIndex = z.number().int().min(0).max(10_000);
const holdMs = z.number().int().min(MIN_HOLD_MS).max(MAX_HOLD_MS);

const holdClaimsSchema = z.object({
	kind: z.literal("hold"),
	repositoryId,
	documentId,
	ref: branchRef,
	holder,
	operation: pushOperation,
	epoch: positiveInt.optional(),
	holdGeneration: positiveInt,
	expiresAt: positiveInt,
}).strict();

const stagingClaimsSchema = z.object({
	kind: z.literal("staging"),
	repositoryId,
	documentId,
	ref: stagingRef,
	holder,
	holdGeneration: positiveInt,
	stagingGeneration: positiveInt,
	expiresAt: positiveInt,
}).strict();

type HoldClaims = z.infer<typeof holdClaimsSchema>;
type StagingClaims = z.infer<typeof stagingClaimsSchema>;

function signClaims(key: Uint8Array, claims: HoldClaims | StagingClaims): string {
	let payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
	let sig = createHmac("sha256", key).update(payload).digest().toString("base64url");
	return `${payload}.${sig}`;
}

function verifyClaims<T extends { expiresAt: number }>(
	key: Uint8Array,
	raw: string,
	nowMs: number,
	schema: z.ZodType<T>,
): T | undefined {
	let parts = raw.split(".");
	if (parts.length !== 2) return undefined;
	let [payload, sig] = parts as [string, string];
	if (!payload || !sig || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(sig)) {
		return undefined;
	}
	let expected = createHmac("sha256", key).update(payload).digest();
	let given = Buffer.from(sig, "base64url");
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
	let decoded: unknown;
	try {
		decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		return undefined;
	}
	let parsed = schema.safeParse(decoded);
	if (!parsed.success || parsed.data.expiresAt <= nowMs) return undefined;
	return parsed.data;
}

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
		}).strict().parse(await jsonBody(request));
		let wantsWrite = asked.permissions === "write";
		let minted = await routes.installations.mint({
			gitToken: asked.token,
			repositoryId: asked.repositoryId,
			permissions: wantsWrite ? WRITE_PERMISSIONS : READ_PERMISSIONS,
		});
		return answer({
			token: minted.token,
			expiresAt: minted.expiresAt,
			...(minted.workflowEdits ? { workflowEdits: true } : {}),
		});
	});

	let refs = routes.refs;
	if (!refs) return;
	if (refs.operationKey.byteLength < 32) {
		throw new Error("git proxy operationKey must be at least 32 bytes");
	}
	let secretBytes = Buffer.from(routes.secret, "utf8");
	if (
		refs.operationKey.byteLength === secretBytes.byteLength
		&& timingSafeEqual(refs.operationKey, secretBytes)
	) {
		throw new Error("git proxy operationKey must not reuse GIT_PROXY_SECRET");
	}
	let activeRefs = refs;

	async function requireLaunch(
		gitToken: string,
		expected: { repositoryId: string; documentId?: string; writable?: boolean },
	): Promise<{ ok: true; context: AccessContext } | { ok: false; response: Response }> {
		let decision = await routes.access(gitToken);
		if (!decision.ok) {
			let { status, error, message } = decision.refusal;
			return { ok: false, response: answer({ error, message }, status) };
		}
		let { context } = decision;
		if (expected.writable && context.readOnly) {
			return {
				ok: false,
				response: answer(
					{
						error: "read-only-run",
						message: "A prototype run only reads its repository, so it can't push.",
					},
					403,
				),
			};
		}
		if (context.repository.id !== expected.repositoryId) {
			return {
				ok: false,
				response: answer(
					{ error: "repository-forbidden", message: "This git token is for another repository." },
					403,
				),
			};
		}
		if (expected.documentId !== undefined && context.documentId !== expected.documentId) {
			return {
				ok: false,
				response: answer(
					{ error: "document-forbidden", message: "This git token is for another document." },
					403,
				),
			};
		}
		return { ok: true, context };
	}

	function requireHoldOperation(
		raw: string,
		nowMs: number,
		expected: {
			repositoryId: string;
			holder: string;
			ref?: string;
			documentId?: string;
			operation?: HoldClaims["operation"];
			epoch?: number;
			matchEpoch?: boolean;
		},
	): { ok: true; claims: HoldClaims } | { ok: false; response: Response } {
		let claims = verifyClaims(activeRefs.operationKey, raw, nowMs, holdClaimsSchema);
		if (
			!claims || claims.repositoryId !== expected.repositoryId || claims.holder !== expected.holder
			|| (expected.ref !== undefined && claims.ref !== expected.ref)
			|| (expected.documentId !== undefined && claims.documentId !== expected.documentId)
			|| (expected.operation !== undefined && claims.operation !== expected.operation)
			|| (expected.matchEpoch && claims.epoch !== expected.epoch)
		) {
			return {
				ok: false,
				response: answer(
					{
						error: "operation-forbidden",
						message: "This push operation isn't authorized for that ref.",
					},
					403,
				),
			};
		}
		return { ok: true, claims };
	}

	function requireStagingOperation(
		raw: string,
		nowMs: number,
		expected: { repositoryId: string; ref: string; holder: string },
	): { ok: true; claims: StagingClaims } | { ok: false; response: Response } {
		let claims = verifyClaims(activeRefs.operationKey, raw, nowMs, stagingClaimsSchema);
		if (
			!claims || claims.repositoryId !== expected.repositoryId || claims.ref !== expected.ref
			|| claims.holder !== expected.holder
		) {
			return {
				ok: false,
				response: answer(
					{
						error: "operation-forbidden",
						message: "This staging token isn't authorized for that staging ref.",
					},
					403,
				),
			};
		}
		return { ok: true, claims };
	}

	internal("POST", "/api/internal/git/refs/owner", async request => {
		let asked = z.object({ token, repositoryId, ref: branchRef }).strict().parse(
			await jsonBody(request),
		);
		let launch = await requireLaunch(asked.token, { repositoryId: asked.repositoryId });
		if (!launch.ok) return launch.response;
		let owner = await activeRefs.store.owner({
			repositoryId: launch.context.repository.id,
			ref: asked.ref,
		});
		return answer({ owner: owner ?? null });
	});
	internal("POST", "/api/internal/git/refs/in-pr-branches", async request => {
		let asked = z
			.object({ token, repositoryId, ref: branchRef, documentId })
			.strict()
			.parse(await jsonBody(request));
		let launch = await requireLaunch(asked.token, {
			repositoryId: asked.repositoryId,
			documentId: asked.documentId,
		});
		if (!launch.ok) return launch.response;
		let inPullRequestBranches = await activeRefs.store.inPullRequestBranches({
			repositoryId: launch.context.repository.id,
			ref: asked.ref,
			documentId: launch.context.documentId,
		});
		return answer({ inPullRequestBranches });
	});
	internal("POST", "/api/internal/git/refs/take", async request => {
		let asked = z.object({
			token,
			repositoryId,
			ref: branchRef,
			holder,
			documentId,
			operation: pushOperation,
			epoch: positiveInt.optional(),
			holdMs,
		}).strict().parse(await jsonBody(request));
		let launch = await requireLaunch(asked.token, {
			repositoryId: asked.repositoryId,
			documentId: asked.documentId,
			writable: true,
		});
		if (!launch.ok) return launch.response;
		let now = await activeRefs.now();
		let until = new Date(now.getTime() + asked.holdMs);
		let taken = await activeRefs.store.takeHold(activeRefs.lease(), {
			repositoryId: launch.context.repository.id,
			ref: asked.ref,
			holder: asked.holder,
			documentId: launch.context.documentId,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			now,
			until,
		});
		if (!taken) return answer({ taken: false });
		let signed = signClaims(activeRefs.operationKey, {
			kind: "hold",
			repositoryId: launch.context.repository.id,
			documentId: launch.context.documentId,
			ref: asked.ref,
			holder: asked.holder,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			holdGeneration: taken.generation,
			expiresAt: until.getTime() + SETTLE_GRACE_MS,
		});
		return answer({ taken: true, operationToken: signed });
	});
	internal("POST", "/api/internal/git/refs/renew", async request => {
		let asked = z.object({
			token,
			operationToken,
			repositoryId,
			ref: branchRef,
			holder,
			documentId,
			operation: pushOperation,
			epoch: positiveInt.optional(),
			holdMs,
		}).strict().parse(await jsonBody(request));
		let launch = await requireLaunch(asked.token, {
			repositoryId: asked.repositoryId,
			documentId: asked.documentId,
			writable: true,
		});
		if (!launch.ok) return launch.response;
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: launch.context.repository.id,
			documentId: launch.context.documentId,
			ref: asked.ref,
			holder: asked.holder,
			operation: asked.operation,
			epoch: asked.epoch,
			matchEpoch: true,
		});
		if (!op.ok) return op.response;
		let until = new Date(now.getTime() + asked.holdMs);
		let renewed = await activeRefs.store.renew(activeRefs.lease(), {
			repositoryId: launch.context.repository.id,
			ref: asked.ref,
			holder: asked.holder,
			documentId: launch.context.documentId,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			generation: op.claims.holdGeneration,
			now,
			until,
		});
		if (!renewed) return answer({ renewed: false });
		let signed = signClaims(activeRefs.operationKey, {
			kind: "hold",
			repositoryId: launch.context.repository.id,
			documentId: launch.context.documentId,
			ref: asked.ref,
			holder: asked.holder,
			operation: asked.operation,
			...(asked.epoch === undefined ? {} : { epoch: asked.epoch }),
			holdGeneration: op.claims.holdGeneration,
			expiresAt: until.getTime() + SETTLE_GRACE_MS,
		});
		return answer({ renewed: true, operationToken: signed });
	});
	internal("POST", "/api/internal/git/refs/release", async request => {
		let asked = z
			.object({ operationToken, repositoryId, ref: branchRef, holder })
			.strict()
			.parse(await jsonBody(request));
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
		});
		if (!op.ok) return op.response;
		await activeRefs.store.release(activeRefs.lease(), {
			repositoryId: op.claims.repositoryId,
			ref: op.claims.ref,
			holder: op.claims.holder,
			generation: op.claims.holdGeneration,
			documentId: op.claims.documentId,
			epoch: op.claims.epoch,
			matchEpoch: true,
		});
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/refs/created", async request => {
		let asked = z
			.object({ operationToken, repositoryId, ref: branchRef, holder, sha })
			.strict()
			.parse(await jsonBody(request));
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
			operation: "create",
		});
		if (!op.ok) return op.response;
		let owner = await activeRefs.store.created(activeRefs.lease(), {
			repositoryId: op.claims.repositoryId,
			ref: op.claims.ref,
			holder: op.claims.holder,
			sha: asked.sha,
			generation: op.claims.holdGeneration,
			documentId: op.claims.documentId,
			epoch: op.claims.epoch,
			matchEpoch: true,
		});
		return answer({ owner: owner ?? null });
	});
	internal("POST", "/api/internal/git/refs/updated", async request => {
		let asked = z
			.object({ operationToken, repositoryId, ref: branchRef, holder, old: sha, sha })
			.strict()
			.parse(await jsonBody(request));
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
			operation: "update",
		});
		if (!op.ok) return op.response;
		let updated = await activeRefs.store.updated(activeRefs.lease(), {
			repositoryId: op.claims.repositoryId,
			ref: op.claims.ref,
			holder: op.claims.holder,
			old: asked.old,
			sha: asked.sha,
			generation: op.claims.holdGeneration,
			documentId: op.claims.documentId,
			epoch: op.claims.epoch,
			matchEpoch: true,
		});
		return answer({ updated });
	});
	internal("POST", "/api/internal/git/refs/deleted", async request => {
		let asked = z
			.object({ operationToken, repositoryId, ref: branchRef, holder, old: sha })
			.strict()
			.parse(await jsonBody(request));
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
			operation: "delete",
		});
		if (!op.ok) return op.response;
		await activeRefs.store.deleted(activeRefs.lease(), {
			repositoryId: op.claims.repositoryId,
			ref: op.claims.ref,
			holder: op.claims.holder,
			old: asked.old,
			generation: op.claims.holdGeneration,
			documentId: op.claims.documentId,
			epoch: op.claims.epoch,
			matchEpoch: true,
		});
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/refs/unknown", async request => {
		let asked = z
			.object({ operationToken, repositoryId, ref: branchRef, holder })
			.strict()
			.parse(await jsonBody(request));
		let now = await activeRefs.now();
		let op = requireHoldOperation(asked.operationToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: asked.holder,
		});
		if (!op.ok) return op.response;
		await activeRefs.store.unknown(activeRefs.lease(), {
			repositoryId: op.claims.repositoryId,
			ref: op.claims.ref,
			holder: op.claims.holder,
			generation: op.claims.holdGeneration,
			documentId: op.claims.documentId,
			epoch: op.claims.epoch,
			matchEpoch: true,
		});
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/staging/record", async request => {
		let asked = z
			.object({ token, operationToken, repositoryId, index: stagingIndex })
			.strict()
			.parse(await jsonBody(request));
		let launch = await requireLaunch(asked.token, {
			repositoryId: asked.repositoryId,
			writable: true,
		});
		if (!launch.ok) return launch.response;
		let now = await activeRefs.now();
		let claims = verifyClaims(
			activeRefs.operationKey,
			asked.operationToken,
			now.getTime(),
			holdClaimsSchema,
		);
		if (
			!claims || claims.repositoryId !== launch.context.repository.id
			|| claims.documentId !== launch.context.documentId
		) {
			return answer(
				{
					error: "operation-forbidden",
					message: "This push operation isn't authorized for staging.",
				},
				403,
			);
		}
		let ref = stagingRefName(claims.holder, asked.index, claims.holdGeneration);
		let recorded = await activeRefs.store.recordStagingForHold(activeRefs.lease(), {
			repositoryId: launch.context.repository.id,
			owner: launch.context.repository.owner,
			name: launch.context.repository.name,
			ref,
			createdAt: now,
			holdRef: claims.ref,
			holder: claims.holder,
			documentId: launch.context.documentId,
			holdGeneration: claims.holdGeneration,
			now,
		});
		if (!recorded) {
			return answer(
				{
					error: "hold-required",
					message: "Staging requires an active authorized branch hold for this push.",
				},
				403,
			);
		}
		let signedStaging = signClaims(activeRefs.operationKey, {
			kind: "staging",
			repositoryId: launch.context.repository.id,
			documentId: launch.context.documentId,
			ref,
			holder: claims.holder,
			holdGeneration: claims.holdGeneration,
			stagingGeneration: recorded.generation,
			expiresAt: claims.expiresAt,
		});
		return answer({ ok: true, ref, stagingToken: signedStaging });
	});
	internal("POST", "/api/internal/git/staging/delete", async request => {
		let asked = z
			.object({ stagingToken, repositoryId, ref: stagingRef })
			.strict()
			.parse(await jsonBody(request));
		let stagedHolder = stagingHolderOf(asked.ref)!;
		let now = await activeRefs.now();
		let st = requireStagingOperation(asked.stagingToken, now.getTime(), {
			repositoryId: asked.repositoryId,
			ref: asked.ref,
			holder: stagedHolder,
		});
		if (!st.ok) return st.response;
		await activeRefs.store.unstaged(activeRefs.lease(), {
			repositoryId: st.claims.repositoryId,
			ref: st.claims.ref,
			generation: st.claims.stagingGeneration,
		});
		return answer({ ok: true });
	});
	internal("POST", "/api/internal/git/staging/sweep", async request => {
		let asked = z.object({
			olderThanMs: z.number().int().min(0).max(MAX_SWEEP_AGE_MS),
			limit: z.number().int().min(1).max(100).optional(),
		}).strict().parse(await jsonBody(request));
		let result = await activeRefs.sweep({
			olderThanMs: asked.olderThanMs,
			limit: asked.limit ?? 50,
		});
		return answer(result);
	});
}
