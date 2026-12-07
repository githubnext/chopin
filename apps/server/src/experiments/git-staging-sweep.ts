/**
 * Sweeps stale `refs/chopin/staging/*` refs left behind by a crashed push. Runs inside Chopin's
 * server so the git proxy never receives a write installation token without a live launch's token.
 * Claims each eligible row under the current writer lease and rechecks `document_ref_holds` before
 * issuing any external GitHub deletion, so a fenced-out worker never starts a delete and a startup
 * or periodic sweep never deletes a draining proxy's live push.
 */

import type { AppSigner } from "../github/app-signer";
import { WRITE_PERMISSIONS } from "../github/installation-tokens";
import { readCapped } from "../git-proxy/internal";
import type { GitStagingRef, Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";

const STAGING_PREFIX = "refs/chopin/staging/";
const HOLDER_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const INDEX_SEGMENT = /^[0-9]{1,8}$/;
const OWNER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_ANSWER_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

function isValidFullName(value: unknown): value is string {
	if (typeof value !== "string") return false;
	let parts = value.split("/");
	if (parts.length !== 2) return false;
	let [owner, repo] = parts as [string, string];
	return OWNER_SEGMENT.test(owner) && REPO_SEGMENT.test(repo) && !/^\.+$/.test(repo);
}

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
 * branch in that repository. On startup (`olderThanMs === 0`), inspects all recorded staging refs
 * up to `limit` while still preserving any held by a concurrent live push. Claims each row under
 * the current writer lease before issuing any external GitHub deletion.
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
		let claim = await deps.refs.claimStagingSweep(deps.lease(), {
			repositoryId: staged.repositoryId,
			ref: staged.ref,
			...(holder ? { holder } : {}),
			now,
			before,
		});
		if (claim === "gone") continue;
		if (claim === "skip") {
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
 * revoking the token before returning. Never touches any ref outside `refs/chopin/staging/`, and
 * retains the staging record (`"retry"`) on any unavailable or ambiguous lookup, retiring only on
 * confirmed deletion (`204`) or confirmed ref absence (`422 Reference does not exist`).
 */
export async function deleteGitHubStagingRef(
	deps: DeleteGitHubStagingDeps,
	staged: GitStagingRef,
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
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return "retry";
			}
			let message = parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as { message?: unknown }).message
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
