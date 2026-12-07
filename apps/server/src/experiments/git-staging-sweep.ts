/**
 * Sweeps stale `refs/chopin/staging/*` refs left behind by a crashed push. Runs inside Chopin's
 * server so the git proxy never receives a write installation token without a live launch's token.
 * Skips any staging ref whose push holder still has an active, unexpired branch hold in
 * `document_ref_holds`, so a startup or periodic sweep never deletes a draining proxy's live push.
 */

import { type AppSigner, SignerRefusal } from "../github/app-signer";
import { WRITE_PERMISSIONS } from "../github/installation-tokens";
import { readCapped } from "../git-proxy/internal";
import type { GitStagingRef, Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";

const STAGING_PREFIX = "refs/chopin/staging/";
const HOLDER_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const INDEX_SEGMENT = /^[0-9]{1,8}$/;
const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const MAX_ANSWER_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

/** The staging ref name for one commit of a push identified by `holder`. */
export function stagingRefName(holder: string, index: number): string {
	if (!HOLDER_SEGMENT.test(holder) || !Number.isInteger(index) || index < 0) {
		throw new Error("invalid staging ref components");
	}
	return `${STAGING_PREFIX}${holder}/${index}`;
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

export type RemoteStagingDeleteResult = "deleted" | "missing" | "retry";

export type StagingSweepDeps = {
	refs: DocumentRefStore;
	lease: () => Lease;
	now: () => Promise<Date>;
	deleteRemote: (staged: GitStagingRef) => Promise<RemoteStagingDeleteResult>;
};

export type StagingSweepResult = { swept: number; skipped: number; failed: number };

/**
 * Deletes stale staging refs recorded before `now - olderThanMs` whose holder no longer holds any
 * branch. On startup (`olderThanMs === 0`), inspects all recorded staging refs up to `limit` while
 * still preserving any held by a concurrent live push.
 */
export async function sweepStaleStagingRefs(
	deps: StagingSweepDeps,
	options: { olderThanMs: number; limit: number },
): Promise<StagingSweepResult> {
	let now = await deps.now();
	let before = new Date(
		now.getTime() - options.olderThanMs + (options.olderThanMs === 0 ? 1 : 0),
	);
	let rows = await deps.refs.stagedBefore(before, options.limit);
	let swept = 0;
	let skipped = 0;
	let failed = 0;
	for (let staged of rows) {
		let holder = stagingHolderOf(staged.ref);
		if (holder && await deps.refs.hasActiveHold(holder, now)) {
			skipped++;
			continue;
		}
		let outcome = await deps.deleteRemote(staged).catch(() => "retry" as const);
		if (outcome === "deleted" || outcome === "missing") {
			await deps.refs.unstaged(deps.lease(), {
				repositoryId: staged.repositoryId,
				ref: staged.ref,
			});
			swept++;
		} else {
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
 * minted for the row's repository node ID, resolving the current `owner/name` by node ID and
 * revoking the token before returning. Never touches any ref outside `refs/chopin/staging/`.
 */
export async function deleteGitHubStagingRef(
	deps: DeleteGitHubStagingDeps,
	staged: GitStagingRef,
): Promise<RemoteStagingDeleteResult> {
	if (!stagingHolderOf(staged.ref)) return "missing";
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
	} catch (error) {
		if (
			error instanceof SignerRefusal
			&& (error.reason === "app-not-installed" || error.reason === "repository-not-found")
		) return "missing";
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
			return lookup.status === 404 ? "missing" : "retry";
		}
		let parsed = JSON.parse(
			new TextDecoder().decode(await readCapped(lookup, MAX_ANSWER_BYTES)),
		) as { data?: { node?: { id?: unknown; nameWithOwner?: unknown } | null } };
		let node = parsed.data?.node;
		if (node === null || node === undefined) return "missing";
		if (
			node.id !== staged.repositoryId || typeof node.nameWithOwner !== "string"
			|| !FULL_NAME.test(node.nameWithOwner)
		) return "missing";
		let refPath = staged.ref.slice("refs/".length)
			.split("/")
			.map(encodeURIComponent)
			.join("/");
		let response = await send(`${apiBase}/repos/${node.nameWithOwner}/git/refs/${refPath}`, {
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
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return "missing";
		}
		if (response.status === 422) {
			let text = new TextDecoder().decode(await readCapped(response, 8192)).toLowerCase();
			return text.includes("reference does not exist") ? "missing" : "retry";
		}
		await response.body?.cancel().catch(() => {});
		return "retry";
	} finally {
		await deps.revoke(minted.token).catch(() => {});
	}
}
