/**
 * Sweeps stale `refs/chopin/staging/*` refs left behind by a crashed push. Runs inside Chopin's
 * server so the git proxy never receives a write installation token without a live launch's token.
 * Reserves each eligible row under the current writer lease (`claimStagingSweep`), rechecks the
 * same claim, writer lease, and branch holds right before issuing GitHub's `DELETE`, and retires
 * only that exact claimed row generation on confirmed deletion or confirmed absence.
 */

import type { AppSigner } from "../github/app-signer";
import { WRITE_PERMISSIONS } from "../github/installation-tokens";
import { readCapped } from "../git-proxy/internal";
import { StorageError } from "../storage/errors";
import type { GitStagingRef, Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";

const STAGING_PREFIX = "refs/chopin/staging/";
const HOLDER_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const INDEX_SEGMENT = /^(?:[1-9][0-9]{0,15}-)?[0-9]{1,8}$/;
const OWNER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_ANSWER_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const CLAIM_TTL_MS = 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;

function isValidFullName(value: unknown): value is string {
	if (typeof value !== "string") return false;
	let parts = value.split("/");
	if (parts.length !== 2) return false;
	let [owner, repo] = parts as [string, string];
	return OWNER_SEGMENT.test(owner) && REPO_SEGMENT.test(repo) && !/^\.+$/.test(repo);
}

/**
 * The staging ref name for one commit of a push identified by `holder`. When `generation` is given
 * (the server's monotonic hold generation), the name embeds `<generation>-<index>` so two holds can
 * never collide on the same remote GitHub ref name even if `holder` is reused.
 */
export function stagingRefName(holder: string, index: number, generation?: number): string {
	if (
		!HOLDER_SEGMENT.test(holder) || holder === "." || holder === ".." || holder.includes("..")
		|| !Number.isInteger(index) || index < 0
		|| (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1))
	) {
		throw new Error("invalid staging ref components");
	}
	return generation === undefined
		? `${STAGING_PREFIX}${holder}/${index}`
		: `${STAGING_PREFIX}${holder}/${generation}-${index}`;
}

/** The push holder encoded in a staging ref `refs/chopin/staging/<holder>/<index>`, or undefined. */
export function stagingHolderOf(ref: string): string | undefined {
	if (!ref.startsWith(STAGING_PREFIX) || ref.includes("..")) return undefined;
	let parts = ref.slice(STAGING_PREFIX.length).split("/");
	if (parts.length !== 2) return undefined;
	let [holder, index] = parts;
	if (!holder || !index || !HOLDER_SEGMENT.test(holder) || !INDEX_SEGMENT.test(index)) {
		return undefined;
	}
	if (holder === "." || holder === "..") return undefined;
	return holder;
}

export type RemoteStagingDeleteResult = "deleted" | "missing" | "retry" | "aborted";

export type StagingSweepClaimContext = {
	generation: number;
	claim: string;
	/**
	 * Must be called immediately before sending the external GitHub DELETE request. Reconfirms
	 * under the current writer lease that this exact `(generation, claim)` is still reserved and
	 * that no active branch hold appeared; throws `StorageError` if the lease was lost.
	 */
	confirmBeforeDelete: () => Promise<boolean>;
};

export type StagingSweepDeps = {
	refs: DocumentRefStore;
	lease: () => Lease;
	now: () => Promise<Date>;
	deleteRemote: (
		staged: GitStagingRef,
		claim: StagingSweepClaimContext,
	) => Promise<RemoteStagingDeleteResult>;
	claimTtlMs?: number;
	retryBaseMs?: number;
	retryMaxMs?: number;
};

export type StagingSweepResult = { swept: number; skipped: number; failed: number };

/**
 * Deletes stale staging refs recorded before `now - olderThanMs` whose holder no longer holds any
 * branch in that repository. On startup (`olderThanMs === 0`), inspects all recorded staging refs
 * up to `limit` while still preserving any held by a concurrent live push. Claims each row under
 * the current writer lease before preparation, reconfirms the exact claim and writer right before
 * GitHub `DELETE`, and retires only that claimed row generation.
 */
export async function sweepStaleStagingRefs(
	deps: StagingSweepDeps,
	options: { olderThanMs: number; limit: number },
): Promise<StagingSweepResult> {
	let now = await deps.now();
	let before = new Date(
		now.getTime() - options.olderThanMs + (options.olderThanMs === 0 ? 1 : 0),
	);
	let rows = await deps.refs.stagedBefore(before, options.limit, now);
	let swept = 0;
	let skipped = 0;
	let failed = 0;
	let claimTtlMs = deps.claimTtlMs ?? CLAIM_TTL_MS;
	let retryBaseMs = deps.retryBaseMs ?? RETRY_BASE_MS;
	let retryMaxMs = deps.retryMaxMs ?? RETRY_MAX_MS;
	for (let staged of rows) {
		let holder = stagingHolderOf(staged.ref);
		let claimId = crypto.randomUUID();
		let claimed = await deps.refs.claimStagingSweep(deps.lease(), {
			repositoryId: staged.repositoryId,
			ref: staged.ref,
			...(holder ? { holder } : {}),
			now,
			before,
			claim: claimId,
			claimTtlMs,
		});
		if (claimed.status === "gone") continue;
		if (claimed.status === "skip" || claimed.status === "claimed") {
			skipped++;
			continue;
		}
		let confirmBeforeDelete = async () =>
			await deps.refs.confirmStagingSweepClaim(deps.lease(), {
				repositoryId: staged.repositoryId,
				ref: staged.ref,
				generation: claimed.generation,
				claim: claimed.claim,
				...(holder ? { holder } : {}),
				now: await deps.now(),
			});
		let outcome: RemoteStagingDeleteResult;
		try {
			outcome = await deps.deleteRemote(staged, {
				generation: claimed.generation,
				claim: claimed.claim,
				confirmBeforeDelete,
			});
		} catch (error) {
			if (error instanceof StorageError) throw error;
			outcome = "retry";
		}
		if (outcome === "deleted" || outcome === "missing") {
			await deps.refs.unstaged(deps.lease(), {
				repositoryId: staged.repositoryId,
				ref: staged.ref,
				generation: claimed.generation,
				claim: claimed.claim,
			});
			swept++;
		} else if (outcome === "aborted") {
			await deps.refs.releaseStagingSweepClaim(deps.lease(), {
				repositoryId: staged.repositoryId,
				ref: staged.ref,
				generation: claimed.generation,
				claim: claimed.claim,
			}).catch(() => {});
			skipped++;
		} else {
			let retryNow = await deps.now().catch(() => now);
			await deps.refs.releaseStagingSweepClaim(deps.lease(), {
				repositoryId: staged.repositoryId,
				ref: staged.ref,
				generation: claimed.generation,
				claim: claimed.claim,
				backoff: { now: retryNow, baseMs: retryBaseMs, maxMs: retryMaxMs },
			}).catch(() => {});
			failed++;
		}
	}
	return { swept, skipped, failed };
}

export type DeleteGitHubStagingDeps = {
	signer: Pick<AppSigner, "mint">;
	revoke: (token: string) => Promise<void>;
	fetch?: typeof fetch;
	apiBase?: string;
};

/**
 * Deletes one `refs/chopin/staging/*` ref from GitHub using a short-lived `contents: write` token
 * minted for the row's repository node ID, resolving the current `owner/name` by node ID,
 * reconfirming sweep claim ownership via `confirmBeforeDelete` immediately before `DELETE`, and
 * revoking the token before returning. Never touches any ref outside `refs/chopin/staging/`, and
 * retains the staging record (`"retry"`) on any unavailable or ambiguous lookup, retiring only on
 * confirmed deletion (`204`) or confirmed ref absence (`422 Reference does not exist`).
 */
export async function deleteGitHubStagingRef(
	deps: DeleteGitHubStagingDeps,
	staged: GitStagingRef,
	confirmBeforeDelete?: () => Promise<boolean>,
): Promise<RemoteStagingDeleteResult> {
	if (!stagingHolderOf(staged.ref)) return "retry";
	let send = deps.fetch ?? fetch;
	let apiBase = (deps.apiBase ?? "https://api.github.com").replace(/\/$/, "");
	let minted;
	try {
		minted = await deps.signer.mint(
			{
				kind: "git",
				repository: { id: staged.repositoryId, owner: staged.owner, name: staged.name },
			},
			WRITE_PERMISSIONS,
		);
	} catch {
		return "retry";
	}
	try {
		let lookup = await send(`${apiBase}/graphql`, {
			method: "POST",
			headers: {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${minted.token}`,
				"content-type": "application/json",
				"user-agent": "chopin-git-proxy-sweep",
			},
			body: JSON.stringify({
				query: "query($id: ID!) { node(id: $id) { ... on Repository { id nameWithOwner } } }",
				variables: { id: staged.repositoryId },
			}),
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!lookup.ok) {
			await lookup.body?.cancel().catch(() => {});
			return "retry";
		}
		let raw = new TextDecoder().decode(await readCapped(lookup, MAX_ANSWER_BYTES));
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return "retry";
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "retry";
		let envelope = parsed as {
			data?: unknown;
			errors?: unknown;
		};
		if (Array.isArray(envelope.errors) && envelope.errors.length > 0) return "retry";
		if (!envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
			return "retry";
		}
		let node = (envelope.data as { node?: unknown }).node;
		if (!node || typeof node !== "object" || Array.isArray(node)) return "retry";
		let { id, nameWithOwner } = node as { id?: unknown; nameWithOwner?: unknown };
		if (id !== staged.repositoryId || !isValidFullName(nameWithOwner)) return "retry";

		if (confirmBeforeDelete) {
			let stillOwned = await confirmBeforeDelete();
			if (!stillOwned) return "aborted";
		}

		let refPath = staged.ref.slice("refs/".length)
			.split("/")
			.map(encodeURIComponent)
			.join("/");
		let response = await send(`${apiBase}/repos/${nameWithOwner}/git/refs/${refPath}`, {
			method: "DELETE",
			headers: {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${minted.token}`,
				"user-agent": "chopin-git-proxy-sweep",
				"x-github-api-version": "2022-11-28",
			},
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (response.status === 204) {
			await response.body?.cancel().catch(() => {});
			return "deleted";
		}
		if (response.status === 422) {
			let text = new TextDecoder().decode(await readCapped(response, 8192));
			let parsed422: unknown;
			try {
				parsed422 = JSON.parse(text);
			} catch {
				return "retry";
			}
			let message = parsed422 && typeof parsed422 === "object" && !Array.isArray(parsed422)
				? (parsed422 as { message?: unknown }).message
				: undefined;
			return typeof message === "string"
					&& message.toLowerCase().includes("reference does not exist")
				? "missing"
				: "retry";
		}
		await response.body?.cancel().catch(() => {});
		return "retry";
	} finally {
		await deps.revoke(minted.token).catch(() => {});
	}
}
