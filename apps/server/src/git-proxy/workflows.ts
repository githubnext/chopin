/**
 * GitHub REST API reads and targeted writes used by the git proxy's receive-pack policy:
 * - default branch lookup;
 * - protected-branch check (classic branch protection via `branch.protection.enabled` PLUS active
 *   ruleset rules via `GET /repos/{o}/{r}/rules/branches/{b}`, leaving `update`/`creation`/
 *   `deletion`/`non_fast_forward` alone so every-branch bypass rulesets don't block document pushes);
 * - exact `.github/workflows` tree identity via non-recursive Git Trees API (no 300-file cap);
 * - fast-forward `PATCH /repos/{o}/{r}/git/refs/heads/{branch}` with `force: false`;
 * - deleting `refs/chopin/staging/*` refs after staging.
 */

import { readCapped } from "./internal";
import { UpstreamError } from "./upstream";

const MAX_API_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RULE_PAGES = 10;
const OWNER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

function hasNextPageLink(header: string | null): boolean {
	return header !== null && /;\s*rel\s*=\s*(?:"next"|next)(?:\s*;|\s*,|\s*$)/i.test(header);
}

function isValidFullName(fullName: string): boolean {
	let parts = fullName.split("/");
	if (parts.length !== 2) return false;
	let [owner, repo] = parts as [string, string];
	return OWNER_SEGMENT.test(owner) && REPO_SEGMENT.test(repo) && !/^\.+$/.test(repo);
}

/**
 * Thrown when Chopin cannot read or parse a branch's protection rules from GitHub so callers fail
 * closed with a clear retry message instead of treating the branch as unprotected.
 */
export class BranchRulesUnavailableError extends Error {
	override name = "BranchRulesUnavailableError";
	constructor(message = "Chopin couldn't read the branch's rules from GitHub. Try again.") {
		super(message);
	}
}

/**
 * Ruleset rule types that mark a branch as protected ("changes go through review or checks").
 * Leaves `update`, `creation`, `deletion`, and `non_fast_forward` alone to GitHub so owners who
 * put an every-branch `update` ruleset with Chopin's App on the bypass list can still push
 * document branches.
 */
export const PROTECTED_RULE_TYPES: ReadonlySet<string> = new Set([
	"pull_request",
	"required_status_checks",
	"merge_queue",
	"lock_branch",
	"required_deployments",
	"required_signatures",
	"code_scanning",
	"workflows",
]);

export type BranchSnapshot = {
	exists: boolean;
	sha?: string;
	protected: boolean;
	classicProtection: boolean;
};

export type PatchRefOutcome =
	| { ok: true }
	| { ok: false; nonFastForward: boolean; message: string };

export interface GitHubPushApi {
	defaultBranch(fullName: string, token: string): Promise<string>;
	branch(fullName: string, branch: string, token: string): Promise<BranchSnapshot>;
	branchRules(fullName: string, branch: string, token: string): Promise<Array<{ type: string }>>;
	/**
	 * Identity of `.github/workflows` at `commitSha` (`"<mode>:<type>:<sha>"`), or `null` when
	 * `.github/workflows` is absent. Fails closed if `commitSha` isn't a commit or a tree is truncated.
	 */
	workflowsTreeId(fullName: string, commitSha: string, token: string): Promise<string | null>;
	/** Whether `sha` equals or descends from `ancestor`. */
	descends(fullName: string, ancestor: string, sha: string, token: string): Promise<boolean>;
	/** Fast-forward-only ref update (`force: false`). Throws on 5xx/network/timeout (lost answer). */
	patchRefForceFalse(
		fullName: string,
		branch: string,
		sha: string,
		token: string,
	): Promise<PatchRefOutcome>;
	/**
	 * Deletes a `refs/chopin/staging/*` ref. Never touches any other ref. Resolves only after GitHub
	 * confirms deletion (`204`) or confirmed ref absence (`422 Reference does not exist`); throws on
	 * ambiguous or transient errors so the staging row stays for the server's sweep.
	 */
	deleteStagingRef(fullName: string, ref: string, token: string): Promise<void>;
}

function encodeRefSegments(ref: string): string {
	return ref.split("/").map(encodeURIComponent).join("/");
}

/**
 * Whether `branch` is protected: the default branch, classic branch protection, or a ruleset rule
 * in `PROTECTED_RULE_TYPES`. For a branch that doesn't exist yet (`branches/{b}` -> 404), decides
 * from `rules/branches/{b}` alone. Fails closed (`BranchRulesUnavailableError`) if either read
 * fails or omits classic protection status on an existing branch.
 */
export async function isBranchProtected(
	api: Pick<GitHubPushApi, "branch" | "branchRules">,
	fullName: string,
	branch: string,
	defaultBranch: string,
	token: string,
	existingBranch?: BranchSnapshot,
): Promise<{ protected: boolean; branch: BranchSnapshot }> {
	let info: BranchSnapshot;
	try {
		info = existingBranch ?? (await api.branch(fullName, branch, token));
	} catch (error) {
		if (error instanceof BranchRulesUnavailableError) throw error;
		throw new BranchRulesUnavailableError();
	}
	if (branch === defaultBranch) return { protected: true, branch: info };
	let rules: Array<{ type: string }>;
	try {
		rules = await api.branchRules(fullName, branch, token);
	} catch (error) {
		if (error instanceof BranchRulesUnavailableError) throw error;
		throw new BranchRulesUnavailableError();
	}
	if (info.classicProtection) return { protected: true, branch: info };
	if (rules.length === 0 && info.protected) return { protected: true, branch: info };
	if (rules.some(rule => PROTECTED_RULE_TYPES.has(rule.type))) {
		return { protected: true, branch: info };
	}
	return { protected: false, branch: info };
}

export class RestGitHubPushApi implements GitHubPushApi {
	#apiBase: string;
	#fetch: typeof fetch;
	#timeoutMs: number;

	constructor(options: { apiBase?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
		this.#apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/$/, "");
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	}

	async #request(
		method: "GET" | "PATCH" | "DELETE",
		path: string,
		token: string,
		body?: unknown,
	): Promise<Response> {
		return await this.#fetch(`${this.#apiBase}${path}`, {
			method,
			headers: {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${token}`,
				"user-agent": "chopin-git-proxy",
				"x-github-api-version": "2022-11-28",
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			redirect: "manual",
			signal: AbortSignal.timeout(this.#timeoutMs),
		});
	}

	async #json(response: Response): Promise<unknown> {
		let bytes = await readCapped(response, MAX_API_BYTES);
		return bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
	}

	async defaultBranch(fullName: string, token: string): Promise<string> {
		if (!isValidFullName(fullName)) throw new Error("not a repository name");
		let response = await this.#request("GET", `/repos/${fullName}`, token);
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new UpstreamError(response);
		}
		let parsed = (await this.#json(response)) as { default_branch?: unknown } | undefined;
		if (typeof parsed?.default_branch !== "string" || !parsed.default_branch) {
			throw new Error("GitHub answered without default_branch");
		}
		return parsed.default_branch;
	}

	async branch(fullName: string, branch: string, token: string): Promise<BranchSnapshot> {
		if (!isValidFullName(fullName)) throw new Error("not a repository name");
		let response: Response;
		try {
			response = await this.#request(
				"GET",
				`/repos/${fullName}/branches/${encodeURIComponent(branch)}`,
				token,
			);
		} catch {
			throw new BranchRulesUnavailableError();
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return { exists: false, protected: false, classicProtection: false };
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new BranchRulesUnavailableError();
		}
		let parsed: unknown;
		try {
			parsed = await this.#json(response);
		} catch {
			throw new BranchRulesUnavailableError();
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new BranchRulesUnavailableError();
		}
		let record = parsed as {
			protected?: unknown;
			protection?: unknown;
			commit?: { sha?: unknown };
		};
		if (typeof record.protected !== "boolean") {
			throw new BranchRulesUnavailableError();
		}
		if (
			!record.protection || typeof record.protection !== "object"
			|| Array.isArray(record.protection)
			|| typeof (record.protection as { enabled?: unknown }).enabled !== "boolean"
		) {
			throw new BranchRulesUnavailableError();
		}
		let sha = record.commit?.sha;
		if (typeof sha !== "string" || !SHA.test(sha)) {
			throw new BranchRulesUnavailableError();
		}
		return {
			exists: true,
			sha,
			protected: record.protected,
			classicProtection: (record.protection as { enabled: boolean }).enabled,
		};
	}

	async branchRules(
		fullName: string,
		branch: string,
		token: string,
	): Promise<Array<{ type: string }>> {
		if (!isValidFullName(fullName)) throw new Error("not a repository name");
		let out: Array<{ type: string }> = [];
		for (let page = 1; page <= MAX_RULE_PAGES; page++) {
			let response: Response;
			try {
				response = await this.#request(
					"GET",
					`/repos/${fullName}/rules/branches/${
						encodeURIComponent(branch)
					}?per_page=100&page=${page}`,
					token,
				);
			} catch {
				throw new BranchRulesUnavailableError();
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new BranchRulesUnavailableError();
			}
			let parsed: unknown;
			try {
				parsed = await this.#json(response);
			} catch {
				throw new BranchRulesUnavailableError();
			}
			if (!Array.isArray(parsed)) throw new BranchRulesUnavailableError();
			for (let item of parsed) {
				if (typeof item !== "object" || item === null || Array.isArray(item)) {
					throw new BranchRulesUnavailableError();
				}
				let type = (item as { type?: unknown }).type;
				if (typeof type !== "string" || type.length === 0) {
					throw new BranchRulesUnavailableError();
				}
				out.push({ type });
			}
			let hasNext = hasNextPageLink(response.headers.get("link"));
			if (parsed.length === 0 && hasNext) throw new BranchRulesUnavailableError();
			if (parsed.length < 100 && !hasNext) return out;
			if (page === MAX_RULE_PAGES) throw new BranchRulesUnavailableError();
		}
		throw new BranchRulesUnavailableError();
	}

	async #readTree(
		fullName: string,
		treeSha: string,
		token: string,
	): Promise<Array<{ path: string; mode: string; type: string; sha: string }>> {
		let response = await this.#request("GET", `/repos/${fullName}/git/trees/${treeSha}`, token);
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new UpstreamError(response);
		}
		let parsed = (await this.#json(response)) as {
			truncated?: unknown;
			tree?: unknown;
		} | undefined;
		if (parsed?.truncated !== false && parsed?.truncated !== undefined) {
			throw new Error("GitHub returned a truncated or indeterminate Git tree");
		}
		if (!Array.isArray(parsed?.tree)) {
			throw new Error("GitHub answered Git tree without entries");
		}
		let entries: Array<{ path: string; mode: string; type: string; sha: string }> = [];
		for (let item of parsed.tree) {
			if (typeof item !== "object" || item === null || Array.isArray(item)) {
				throw new Error("GitHub answered Git tree with a malformed entry");
			}
			let { path, mode, type, sha } = item as Record<string, unknown>;
			if (
				typeof path !== "string" || path.length === 0
				|| typeof mode !== "string" || mode.length === 0
				|| typeof type !== "string" || type.length === 0
				|| typeof sha !== "string" || !SHA.test(sha)
			) {
				throw new Error("GitHub answered Git tree with a malformed entry");
			}
			entries.push({ path, mode, type, sha });
		}
		return entries;
	}

	async workflowsTreeId(
		fullName: string,
		commitSha: string,
		token: string,
	): Promise<string | null> {
		if (!isValidFullName(fullName) || !SHA.test(commitSha)) {
			throw new Error("invalid repository or commit SHA");
		}
		let commitRes = await this.#request(
			"GET",
			`/repos/${fullName}/git/commits/${commitSha}`,
			token,
		);
		if (!commitRes.ok) {
			await commitRes.body?.cancel().catch(() => {});
			throw new UpstreamError(commitRes);
		}
		let commit = (await this.#json(commitRes)) as { tree?: { sha?: unknown } } | undefined;
		let rootTreeSha = commit?.tree?.sha;
		if (typeof rootTreeSha !== "string" || !SHA.test(rootTreeSha)) {
			throw new Error("commit has no valid root tree SHA");
		}
		let rootEntries = await this.#readTree(fullName, rootTreeSha, token);
		let dotGithub = rootEntries.find(entry => entry.path === ".github");
		if (!dotGithub) return null;
		if (dotGithub.type !== "tree") {
			return `.github:${dotGithub.mode}:${dotGithub.type}:${dotGithub.sha}`;
		}
		let ghEntries = await this.#readTree(fullName, dotGithub.sha, token);
		let workflows = ghEntries.find(entry => entry.path === "workflows");
		if (!workflows) return null;
		return `${workflows.mode}:${workflows.type}:${workflows.sha}`;
	}

	async descends(
		fullName: string,
		ancestor: string,
		sha: string,
		token: string,
	): Promise<boolean> {
		if (!isValidFullName(fullName) || !SHA.test(ancestor) || !SHA.test(sha)) {
			throw new Error("invalid repository or commit SHA");
		}
		if (ancestor === sha) return true;
		let response = await this.#request(
			"GET",
			`/repos/${fullName}/compare/${ancestor}...${sha}`,
			token,
		);
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return false;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new UpstreamError(response);
		}
		let parsed = (await this.#json(response)) as { status?: unknown } | undefined;
		return parsed?.status === "ahead" || parsed?.status === "identical";
	}

	async patchRefForceFalse(
		fullName: string,
		branch: string,
		sha: string,
		token: string,
	): Promise<PatchRefOutcome> {
		if (!isValidFullName(fullName) || !SHA.test(sha)) {
			throw new Error("invalid repository or commit SHA");
		}
		let response = await this.#request(
			"PATCH",
			`/repos/${fullName}/git/refs/heads/${encodeRefSegments(branch)}`,
			token,
			{ sha, force: false },
		);
		if (response.ok) {
			await response.body?.cancel().catch(() => {});
			return { ok: true };
		}
		if (response.status >= 500 || response.status === 429) {
			await response.body?.cancel().catch(() => {});
			throw new UpstreamError(response);
		}
		let body = (await this.#json(response).catch(() => undefined)) as
			| { message?: unknown }
			| undefined;
		let rawMessage = typeof body?.message === "string"
			? body.message
			: `GitHub refused (${response.status})`;
		if (response.status === 422 && rawMessage.toLowerCase().includes("fast forward")) {
			return { ok: false, nonFastForward: true, message: "non-fast-forward" };
		}
		return { ok: false, nonFastForward: false, message: rawMessage };
	}

	async deleteStagingRef(fullName: string, ref: string, token: string): Promise<void> {
		if (
			!isValidFullName(fullName) || !ref.startsWith("refs/chopin/staging/") || ref.includes("..")
		) {
			throw new Error("refusing to delete non-staging ref");
		}
		let refPath = encodeRefSegments(ref.slice("refs/".length));
		let response = await this.#request(
			"DELETE",
			`/repos/${fullName}/git/refs/${refPath}`,
			token,
		);
		if (response.status === 204) {
			await response.body?.cancel().catch(() => {});
			return;
		}
		if (response.status === 422) {
			let body = (await this.#json(response).catch(() => undefined)) as
				| { message?: unknown }
				| undefined;
			if (
				typeof body?.message === "string"
				&& body.message.toLowerCase().includes("reference does not exist")
			) return;
		} else {
			await response.body?.cancel().catch(() => {});
		}
		throw new UpstreamError(response);
	}
}
