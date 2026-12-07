import type {
	GitHubIssueSummary,
	GitHubPullRequestSummary,
	GitHubReferenceAuthor,
	GitHubReferenceLabel,
} from "@chopin/protocol/github-reference";

import { TwoClockMoment } from "../two-clocks";

export type GitHubUser = {
	id: string;
	login: string;
	avatarUrl: string;
};

export type GitHubCollaborator = {
	login: string;
	avatarUrl: string;
};

export type GitHubOrganizationMembership = {
	state: "active" | "pending";
	role: "admin" | "member" | "billing_manager";
};

export type GitHubTeamMembership = {
	state: "active" | "pending";
	role: "member" | "maintainer";
};

/** A team by GitHub's ids for it and its organization, which no rename or new team takes over. */
export type GitHubTeamIds = { organizationId: number; teamId: number };

export type Repository = {
	id: string;
	owner: string;
	ownerAvatarUrl?: string;
	name: string;
	fullName: string;
	private: boolean;
	url: string;
	defaultBranch: string;
	permissions: {
		pull: boolean;
		push: boolean;
		admin: boolean;
	};
};

export type RepositoryPage = {
	repositories: Repository[];
	nextPage: number | undefined;
};

export type GitHubInstallation = {
	id: string;
	account: {
		login: string;
		avatarUrl: string;
		type: "user" | "organization";
	};
	repositorySelection: "all" | "selected";
	configureUrl: string;
	suspended: boolean;
	permissions: {
		contents: boolean;
		pullRequests: boolean;
		checks: boolean;
		statuses: boolean;
		issues: boolean;
	};
	/** Whether it may write contents and pull requests, so its users' tokens can push and open PRs. */
	writable?: { contents: boolean; pullRequests: boolean };
};

export type InstallationPage = {
	installations: GitHubInstallation[];
	nextPage: number | undefined;
};

export type GitHubCondition = {
	ifNoneMatch?: string;
};

export type GitHubConditional<T extends object> =
	| (T & { etag?: string })
	| { notModified: true; etag?: string };

export type InstalledRepository = {
	repository: Repository;
	installation: GitHubInstallation;
};

/** The narrow surface the GitHub reference summary route needs. */
export interface GitHubReferenceSource {
	/** Like `repositoryAccess`, but also names the installation that grants it. */
	installedRepository(
		token: string,
		owner: string,
		name: string,
	): Promise<InstalledRepository | undefined>;
	pullRequest(
		token: string,
		owner: string,
		name: string,
		number: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<GitHubPullRequestSummary>>;
	issue(
		token: string,
		owner: string,
		name: string,
		number: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<GitHubIssueSummary>>;
}

export type GitHubTokenGrant = {
	accessToken: string;
	accessExpiresIn: number;
	refreshToken: string;
	refreshExpiresIn: number;
};

export interface GitHub {
	authorize(input: {
		clientId: string;
		redirectUri: string;
		state: string;
		challenge: string;
	}): string;
	exchange(input: {
		clientId: string;
		clientSecret: string;
		redirectUri: string;
		code: string;
		verifier: string;
	}): Promise<GitHubTokenGrant>;
	refresh(input: {
		clientId: string;
		clientSecret?: string;
		refreshToken: string;
	}): Promise<GitHubTokenGrant>;
	/**
	 * Revokes a user's token at GitHub with the App's own credentials, so nobody can use it again:
	 * `revoked`, or `unknown` where GitHub no longer knows it, as after an earlier revocation or as
	 * the token ran out.
	 */
	revokeToken?(
		input: { clientId: string; clientSecret: string; accessToken: string },
	): Promise<"revoked" | "unknown" | void>;
	/**
	 * Whether GitHub still knows a user's token, asked with the App's own credentials ("Check a
	 * token"): false once it doesn't, as after the token was revoked, spent or expired. Throws where
	 * GitHub didn't say.
	 */
	checkToken?(
		input: { clientId: string; clientSecret: string; accessToken: string },
	): Promise<boolean>;
	user(token: string): Promise<GitHubUser>;
	organizationMembership(
		token: string,
		organization: string,
	): Promise<GitHubOrganizationMembership | undefined>;
	/**
	 * `login`'s membership of `team`, members of its child teams included as GitHub counts them; none
	 * where they aren't in it, or no team has those ids.
	 */
	teamMembership(
		token: string,
		team: GitHubTeamIds,
		login: string,
	): Promise<GitHubTeamMembership | undefined>;
	installations(token: string, page: number): Promise<InstallationPage>;
	installations(
		token: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<InstallationPage>>;
	installationRepositories(
		token: string,
		installationId: string,
		page: number,
	): Promise<RepositoryPage>;
	installationRepositories(
		token: string,
		installationId: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<RepositoryPage>>;
	/** Resolve the repository role granted directly to a bearer token. */
	repository(token: string, owner: string, name: string): Promise<Repository>;
	/** Resolve the repository role within this GitHub App's active installations. */
	repositoryAccess(token: string, owner: string, name: string): Promise<Repository | undefined>;
	/** The repository and the installation that covers it; a GitHub without it covers none. */
	installedRepository?(
		token: string,
		owner: string,
		name: string,
	): Promise<InstalledRepository | undefined>;
	/** The commit a repository's branch points at; optional for GitHubs that never start work. */
	branchHead?(token: string, owner: string, name: string, branch: string): Promise<string>;
	/** Whether a repository on GitHub has a commit; optional for GitHubs that never start work. */
	hasCommit?(token: string, owner: string, name: string, sha: string): Promise<boolean>;
	/** The human collaborators who can read a repository; optional where collaborators are not listed. */
	repositoryCollaborators?(
		token: string,
		owner: string,
		name: string,
	): Promise<GitHubCollaborator[]>;
	invalidate(token: string): void;
}

export class GitHubError extends Error {
	readonly status: number;
	/** GitHub refused for its rate limit (a Retry-After, or no requests left), not for who asked. */
	readonly rateLimited: boolean;

	constructor(
		message: string,
		status = 502,
		options: { rateLimited?: boolean; cause?: unknown } = {},
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "GitHubError";
		this.status = status;
		this.rateLimited = options.rateLimited ?? false;
	}
}

export class GitHubTokenError extends GitHubError {
	readonly terminal: boolean;
	/**
	 * GitHub answered with an OAuth error of its own, such as a code it doesn't take: it gave nothing.
	 * Otherwise, as for a server error or an answer Chopin can't use, it may have.
	 */
	readonly refused: boolean;

	constructor(message: string, status = 502, terminal = false, refused = terminal) {
		super(message, status);
		this.name = "GitHubTokenError";
		this.terminal = terminal;
		this.refused = refused;
	}
}

type Endpoints = {
	authorize: string;
	token: string;
	api: string;
};

type Options = {
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	endpoints?: Partial<Endpoints>;
	/** The wall clock, in milliseconds; `Date.now` unless a test gives another. */
	clock?: () => number;
	/**
	 * This process's monotonic clock, in milliseconds, which with `clock` bounds how long a token's
	 * installations and repositories are relied on (`ACCESS_CACHE_MS`); `performance.now()` unless a
	 * test gives another.
	 */
	monotonic?: () => number;
};

type CachedAccess = {
	asked: TwoClockMoment;
	installations: Promise<GitHubInstallation[]>;
	repositories: Map<string, RepositoryListing>;
};

type RepositoryListing = {
	complete: boolean;
	index: Map<string, Repository>;
	loading?: Promise<void>;
	nextPage: number;
	visited: Set<number>;
};

const DEFAULTS: Endpoints = {
	authorize: "https://github.com/login/oauth/authorize",
	token: "https://github.com/login/oauth/access_token",
	api: "https://api.github.com",
};

const REQUEST_TIMEOUT_MS = 15_000;
/**
 * How long a token's installations and repositories are relied on, by both the wall clock and this
 * process's monotonic clock (`TwoClockMoment`): setting the wall clock back doesn't keep a revoked
 * access longer, nor does a suspend.
 */
export const ACCESS_CACHE_MS = 30_000;
const MAX_LIST_PAGES = 100;

function tokenKey(token: string): string {
	return createHash("sha256").update(token).digest("base64url");
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function user(value: unknown): GitHubUser {
	let item = record(value);
	if (
		!item
		|| typeof item.node_id !== "string"
		|| typeof item.login !== "string"
		|| typeof item.avatar_url !== "string"
	) throw new GitHubError("GitHub returned an invalid user");
	return { id: item.node_id, login: item.login, avatarUrl: item.avatar_url };
}

function organizationMembership(value: unknown): GitHubOrganizationMembership {
	let item = record(value);
	if (
		!item
		|| (item.state !== "active" && item.state !== "pending")
		|| (item.role !== "admin" && item.role !== "member" && item.role !== "billing_manager")
	) throw new GitHubError("GitHub returned an invalid organization membership");
	return { state: item.state, role: item.role };
}

function teamMembership(value: unknown): GitHubTeamMembership {
	let item = record(value);
	if (
		!item
		|| (item.state !== "active" && item.state !== "pending")
		|| (item.role !== "member" && item.role !== "maintainer")
	) throw new GitHubError("GitHub returned an invalid team membership");
	return { state: item.state, role: item.role };
}

function repository(value: unknown): Repository {
	let item = record(value);
	let owner = record(item?.owner);
	let permissions = record(item?.permissions);
	if (
		!item
		|| !owner
		|| !permissions
		|| typeof item.node_id !== "string"
		|| typeof owner.login !== "string"
		|| typeof item.name !== "string"
		|| typeof item.full_name !== "string"
		|| typeof item.private !== "boolean"
		|| typeof item.html_url !== "string"
		|| typeof item.default_branch !== "string"
		|| typeof permissions.pull !== "boolean"
		|| typeof permissions.push !== "boolean"
		|| typeof permissions.admin !== "boolean"
	) throw new GitHubError("GitHub returned an invalid repository");
	return {
		id: item.node_id,
		owner: owner.login,
		...(typeof owner.avatar_url === "string" ? { ownerAvatarUrl: owner.avatar_url } : {}),
		name: item.name,
		fullName: item.full_name,
		private: item.private,
		url: item.html_url,
		defaultBranch: item.default_branch,
		permissions: {
			pull: permissions.pull,
			push: permissions.push,
			admin: permissions.admin,
		},
	};
}

function installation(value: unknown): GitHubInstallation {
	let item = record(value);
	let account = record(item?.account);
	let permissions = record(item?.permissions);
	let type: "user" | "organization" | undefined = account?.type === "User"
		? "user"
		: account?.type === "Organization"
		? "organization"
		: undefined;
	if (
		!item
		|| !account
		|| !permissions
		|| !Number.isSafeInteger(item.id)
		|| (item.id as number) <= 0
		|| typeof account.login !== "string"
		|| typeof account.avatar_url !== "string"
		|| !type
		|| (item.repository_selection !== "all" && item.repository_selection !== "selected")
		|| typeof item.html_url !== "string"
		|| !(item.suspended_at === null || typeof item.suspended_at === "string")
	) throw new GitHubError("GitHub returned an invalid installation");
	let allowed = (name: string) => permissions[name] === "read" || permissions[name] === "write";
	return {
		id: String(item.id),
		account: { login: account.login, avatarUrl: account.avatar_url, type },
		repositorySelection: item.repository_selection,
		configureUrl: item.html_url,
		suspended: item.suspended_at !== null,
		permissions: {
			contents: allowed("contents"),
			pullRequests: allowed("pull_requests"),
			checks: allowed("checks"),
			statuses: allowed("statuses"),
			issues: allowed("issues"),
		},
		writable: {
			contents: permissions.contents === "write",
			pullRequests: permissions.pull_requests === "write",
		},
	};
}

const MAX_SUMMARY_TITLE = 500;
const MAX_SUMMARY_LABELS = 20;

function timestamp(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	let time = Date.parse(value);
	return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function optionalTimestamp(value: unknown): string | null | undefined {
	return value === null || value === undefined ? null : timestamp(value);
}

function author(value: unknown): GitHubReferenceAuthor | null | undefined {
	if (value === null) return null;
	let item = record(value);
	if (!item || typeof item.login !== "string" || typeof item.avatar_url !== "string") {
		return undefined;
	}
	return { login: item.login, avatarUrl: item.avatar_url };
}

function labels(value: unknown): GitHubReferenceLabel[] | undefined {
	if (!Array.isArray(value)) return undefined;
	let result: GitHubReferenceLabel[] = [];
	for (let entry of value) {
		let item = record(entry);
		if (
			!item
			|| typeof item.name !== "string"
			|| typeof item.color !== "string"
			|| !/^[0-9a-fA-F]{6}$/.test(item.color)
		) continue;
		result.push({ name: item.name, color: item.color.toLowerCase() });
		if (result.length >= MAX_SUMMARY_LABELS) break;
	}
	return result;
}

function summaryBase(item: Record<string, unknown>, owner: string, name: string, path: string) {
	let createdAt = timestamp(item.created_at);
	let updatedAt = timestamp(item.updated_at);
	let closedAt = optionalTimestamp(item.closed_at);
	let user = author(item.user);
	let labelList = labels(item.labels);
	if (
		!Number.isSafeInteger(item.number)
		|| (item.number as number) <= 0
		|| typeof item.title !== "string"
		|| !Number.isSafeInteger(item.comments)
		|| (item.comments as number) < 0
		|| !createdAt
		|| !updatedAt
		|| closedAt === undefined
		|| user === undefined
		|| !labelList
	) return undefined;
	return {
		owner,
		repository: name,
		number: item.number as number,
		url: `https://github.com/${owner}/${name}/${path}/${item.number}`,
		title: item.title.slice(0, MAX_SUMMARY_TITLE),
		author: user,
		labels: labelList,
		comments: item.comments as number,
		createdAt,
		updatedAt,
		closedAt,
	};
}

function pullRequestSummary(value: unknown, owner: string, name: string): GitHubPullRequestSummary {
	let item = record(value);
	let base = item && summaryBase(item, owner, name, "pull");
	let head = record(item?.head);
	let target = record(item?.base);
	let mergedAt = optionalTimestamp(item?.merged_at);
	if (
		!item
		|| !base
		|| (item.state !== "open" && item.state !== "closed")
		|| typeof item.draft !== "boolean"
		|| mergedAt === undefined
		|| typeof head?.ref !== "string"
		|| typeof target?.ref !== "string"
	) throw new GitHubError("GitHub returned an invalid pull request");
	return {
		...base,
		kind: "pull",
		state: mergedAt ? "merged" : item.state,
		draft: item.draft,
		mergedAt,
		headBranch: head.ref,
		baseBranch: target.ref,
	};
}

function issueSummary(value: unknown, owner: string, name: string): GitHubIssueSummary {
	let item = record(value);
	let base = item && summaryBase(item, owner, name, "issues");
	if (!item || !base || (item.state !== "open" && item.state !== "closed")) {
		throw new GitHubError("GitHub returned an invalid issue");
	}
	// The issues endpoint also serves pull requests; those belong to the pull summary.
	if (item.pull_request !== undefined) throw new GitHubError("issue not found", 404);
	let reason = item.state_reason;
	return {
		...base,
		kind: "issue",
		state: item.state,
		stateReason: item.state === "open"
			? null
			: reason === "not_planned" || reason === "duplicate"
			? "not_planned"
			: "completed",
	};
}

async function body(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw new GitHubError("GitHub returned an unreadable response");
	}
}

async function isRateLimited(response: Response): Promise<boolean> {
	if (response.status === 429) return true;
	if (response.status !== 403) return false;
	if (
		response.headers.get("x-ratelimit-remaining") === "0"
		|| response.headers.has("retry-after")
	) return true;
	try {
		let value = record(await response.clone().json());
		return (typeof value?.message === "string"
			&& /(rate limit|abuse detection)/i.test(value.message))
			|| (typeof value?.documentation_url === "string"
				&& /(rate-limits|rate_limit)/i.test(value.documentation_url));
	} catch {
		return false;
	}
}

function nextPage(link: string | null, api: string, path: string): number | undefined {
	if (!link) return undefined;
	let next = link.split(",").map(part => part.trim()).find(part => /;\s*rel="next"$/.test(part));
	let match = next?.match(/^<([^>]+)>/);
	if (!match) return undefined;
	try {
		let url = new URL(match[1]!);
		let expected = new URL(api);
		if (url.origin !== expected.origin || url.pathname !== path) return undefined;
		let page = Number(url.searchParams.get("page"));
		return Number.isSafeInteger(page) && page > 0 ? page : undefined;
	} catch {
		return undefined;
	}
}

/** Narrow GitHub OAuth and repository API client with validated responses. */
export class GitHubClient implements GitHub, GitHubReferenceSource {
	readonly #fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	readonly #endpoints: Endpoints;
	readonly #clock: () => number;
	readonly #monotonic: () => number;
	readonly #access = new Map<string, CachedAccess>();

	constructor(options: Options = {}) {
		this.#fetch = options.fetch ?? fetch;
		this.#endpoints = { ...DEFAULTS, ...options.endpoints };
		this.#clock = options.clock ?? Date.now;
		this.#monotonic = options.monotonic ?? (() => performance.now());
	}

	authorize(input: {
		clientId: string;
		redirectUri: string;
		state: string;
		challenge: string;
	}): string {
		let url = new URL(this.#endpoints.authorize);
		url.searchParams.set("client_id", input.clientId);
		url.searchParams.set("redirect_uri", input.redirectUri);
		url.searchParams.set("state", input.state);
		url.searchParams.set("code_challenge", input.challenge);
		url.searchParams.set("code_challenge_method", "S256");
		return url.href;
	}

	async exchange(input: {
		clientId: string;
		clientSecret: string;
		redirectUri: string;
		code: string;
		verifier: string;
	}): Promise<GitHubTokenGrant> {
		return this.#token({
			client_id: input.clientId,
			client_secret: input.clientSecret,
			code: input.code,
			redirect_uri: input.redirectUri,
			code_verifier: input.verifier,
		}, false);
	}

	async refresh(input: {
		clientId: string;
		clientSecret?: string;
		refreshToken: string;
	}): Promise<GitHubTokenGrant> {
		return this.#token({
			client_id: input.clientId,
			...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
			grant_type: "refresh_token",
			refresh_token: input.refreshToken,
		}, true);
	}

	/**
	 * Revokes a user's token: `revoked` where GitHub revoked it, `unknown` where GitHub no longer
	 * knows it, which a token that ran out also is. Throws where GitHub did neither.
	 */
	async revokeToken(input: {
		clientId: string;
		clientSecret: string;
		accessToken: string;
	}): Promise<"revoked" | "unknown"> {
		let status = await this.#applicationToken(
			"DELETE",
			input,
			"GitHub token revocation is unavailable",
		);
		if (status >= 200 && status < 300) return "revoked";
		// 404: GitHub no longer knows the token, as once it was revoked or has expired.
		if (status === 404) return "unknown";
		// 422 is GitHub refusing to answer ("Validation failed, or the endpoint has been spammed"), not
		// proof the token is gone: it is only where GitHub's check then doesn't know it.
		if (status === 422 && !await this.checkToken(input)) return "unknown";
		throw new GitHubError("GitHub didn't revoke the token", status >= 500 ? 502 : status);
	}

	async checkToken(input: {
		clientId: string;
		clientSecret: string;
		accessToken: string;
	}): Promise<boolean> {
		let status = await this.#applicationToken(
			"POST",
			input,
			"GitHub's token check is unavailable",
		);
		if (status === 200) return true;
		if (status === 404) return false;
		// 422 is GitHub refusing to answer ("Validation failed, or the endpoint has been spammed").
		throw new GitHubError("GitHub didn't check the token", status >= 500 ? 502 : status);
	}

	/**
	 * Sends a user's token to GitHub's `/applications/{client_id}/token` with the App's own
	 * credentials, and returns the status GitHub answered with. The answer's body, which can echo the
	 * token, is never read.
	 */
	async #applicationToken(
		method: "POST" | "DELETE",
		input: { clientId: string; clientSecret: string; accessToken: string },
		unavailable: string,
	): Promise<number> {
		let response: Response;
		try {
			response = await this.#fetch(
				new URL(`/applications/${encodeURIComponent(input.clientId)}/token`, this.#endpoints.api),
				{
					method,
					headers: {
						accept: "application/vnd.github+json",
						authorization: `Basic ${
							Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")
						}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ access_token: input.accessToken }),
					redirect: "error",
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				},
			);
		} catch {
			throw new GitHubError(unavailable);
		}
		await response.body?.cancel().catch(() => {});
		return response.status;
	}

	async #token(parameters: Record<string, string>, refreshing: boolean): Promise<GitHubTokenGrant> {
		let response: Response;
		try {
			response = await this.#fetch(this.#endpoints.token, {
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams(parameters),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new GitHubError("GitHub OAuth is unavailable");
		}
		let value = record(await body(response));
		let terminal = refreshing && value?.error === "bad_refresh_token";
		if (!response.ok || value?.error) {
			throw new GitHubTokenError(
				refreshing ? "GitHub rejected the token refresh" : "GitHub rejected the OAuth exchange",
				terminal ? 401 : response.status === 429 ? 429 : 502,
				terminal,
				// An OAuth error GitHub named, not a server's failure: it gave nothing.
				typeof value?.error === "string" && response.status < 500 && response.status !== 429,
			);
		}
		if (
			typeof value?.access_token !== "string"
			|| !value.access_token
			|| typeof value.refresh_token !== "string"
			|| !value.refresh_token
			|| !Number.isSafeInteger(value.expires_in)
			|| (value.expires_in as number) <= 0
			|| !Number.isSafeInteger(value.refresh_token_expires_in)
			|| (value.refresh_token_expires_in as number) <= 0
			|| value.token_type !== "bearer"
		) {
			throw new GitHubTokenError("GitHub returned an invalid expiring user token");
		}
		return {
			accessToken: value.access_token,
			accessExpiresIn: value.expires_in as number,
			refreshToken: value.refresh_token,
			refreshExpiresIn: value.refresh_token_expires_in as number,
		};
	}

	async user(token: string): Promise<GitHubUser> {
		return user(await this.#api("/user", token));
	}

	async organizationMembership(
		token: string,
		organization: string,
	): Promise<GitHubOrganizationMembership | undefined> {
		try {
			return organizationMembership(
				await this.#api(`/user/memberships/orgs/${encodeURIComponent(organization)}`, token),
			);
		} catch (err) {
			if (err instanceof GitHubError && err.status === 404) return undefined;
			throw err;
		}
	}

	async teamMembership(
		token: string,
		team: GitHubTeamIds,
		login: string,
	): Promise<GitHubTeamMembership | undefined> {
		let path = `/organizations/${team.organizationId}/team/${team.teamId}`
			+ `/memberships/${encodeURIComponent(login)}`;
		try {
			return teamMembership(await this.#api(path, token));
		} catch (err) {
			if (err instanceof GitHubError && err.status === 404) return undefined;
			throw err;
		}
	}

	installations(token: string, page: number): Promise<InstallationPage>;
	installations(
		token: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<InstallationPage>>;
	async installations(
		token: string,
		page: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<InstallationPage>> {
		let path = "/user/installations";
		let url = new URL(path, this.#endpoints.api);
		url.searchParams.set("per_page", "100");
		url.searchParams.set("page", String(page));
		let response = await this.#request(url, token, condition?.ifNoneMatch);
		if (response.status === 304) {
			let etag = response.headers.get("etag") ?? condition?.ifNoneMatch;
			return { notModified: true, ...(etag ? { etag } : {}) };
		}
		let value = record(await body(response));
		if (!Array.isArray(value?.installations)) {
			throw new GitHubError("GitHub returned an invalid installation list");
		}
		let result: InstallationPage = {
			installations: value.installations.map(installation),
			nextPage: nextPage(response.headers.get("link"), this.#endpoints.api, path),
		};
		let etag = condition && response.headers.get("etag");
		return etag ? { ...result, etag } : result;
	}

	installationRepositories(
		token: string,
		installationId: string,
		page: number,
	): Promise<RepositoryPage>;
	installationRepositories(
		token: string,
		installationId: string,
		page: number,
		condition: GitHubCondition,
	): Promise<GitHubConditional<RepositoryPage>>;
	async installationRepositories(
		token: string,
		installationId: string,
		page: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<RepositoryPage>> {
		if (!/^\d+$/.test(installationId)) throw new GitHubError("installation not found", 404);
		let path = `/user/installations/${installationId}/repositories`;
		let url = new URL(path, this.#endpoints.api);
		url.searchParams.set("per_page", "100");
		url.searchParams.set("page", String(page));
		let response = await this.#request(url, token, condition?.ifNoneMatch);
		if (response.status === 304) {
			let etag = response.headers.get("etag") ?? condition?.ifNoneMatch;
			return { notModified: true, ...(etag ? { etag } : {}) };
		}
		let value = record(await body(response));
		if (!Array.isArray(value?.repositories)) {
			throw new GitHubError("GitHub returned an invalid repository list");
		}
		let result: RepositoryPage = {
			repositories: value.repositories.map(repository),
			nextPage: nextPage(response.headers.get("link"), this.#endpoints.api, path),
		};
		let etag = condition && response.headers.get("etag");
		return etag ? { ...result, etag } : result;
	}

	async repository(token: string, owner: string, name: string): Promise<Repository> {
		let path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
		return repository(await this.#api(path, token));
	}

	async branchHead(token: string, owner: string, name: string, branch: string): Promise<string> {
		let path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${
			encodeURIComponent(branch)
		}`;
		let sha = record(await this.#api(path, token))?.sha;
		if (typeof sha !== "string" || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha)) {
			throw new GitHubError("GitHub returned an invalid commit");
		}
		return sha;
	}

	async hasCommit(token: string, owner: string, name: string, sha: string): Promise<boolean> {
		let url = new URL(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${
				encodeURIComponent(sha)
			}`,
			this.#endpoints.api,
		);
		// GitHub answers 422 for a SHA it has no commit for, and 404 for a repository it hides.
		let response = await this.#request(url, token, undefined, [404, 422]);
		if (!response.ok) return false;
		return record(await body(response))?.sha === sha;
	}

	/**
	 * The files of a branch: the blobs of its tree, as GitHub lists them, and whether it cut the
	 * list short. A branch name is encoded as one path segment.
	 */
	async repositoryFiles(
		token: string,
		owner: string,
		name: string,
		ref: string,
	): Promise<{ paths: string[]; truncated: boolean }> {
		let tree = record(
			await this.#api(
				`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${
					encodeURIComponent(ref)
				}?recursive=1`,
				token,
			),
		);
		if (!tree || !Array.isArray(tree.tree)) {
			throw new GitHubError("GitHub returned an invalid tree");
		}
		let paths: string[] = [];
		for (let entry of tree.tree) {
			let item = record(entry);
			if (item?.type === "blob" && typeof item.path === "string") paths.push(item.path);
		}
		return { paths, truncated: tree.truncated === true };
	}

	/**
	 * The human collaborators who can read a repository, with their GitHub avatars, bounded to three
	 * pages so a giant organization repository never stalls a mention menu.
	 */
	async repositoryCollaborators(
		token: string,
		owner: string,
		name: string,
	): Promise<GitHubCollaborator[]> {
		let path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators`;
		let collaborators: GitHubCollaborator[] = [];
		let seen = new Set<string>();
		let page: number | undefined = 1;
		let visited = new Set<number>();
		while (page && !visited.has(page) && visited.size < 3) {
			visited.add(page);
			let url = new URL(path, this.#endpoints.api);
			url.searchParams.set("per_page", "100");
			url.searchParams.set("page", String(page));
			let response = await this.#request(url, token);
			let list = await body(response);
			if (!Array.isArray(list)) {
				throw new GitHubError("GitHub returned an invalid collaborator list");
			}
			for (let entry of list) {
				let item = record(entry);
				if (
					!item
					|| typeof item.login !== "string"
					|| typeof item.avatar_url !== "string"
					|| item.type === "Bot"
				) continue;
				let permissions = record(item.permissions);
				if (permissions && permissions.pull === false) continue;
				let key = item.login.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				collaborators.push({ login: item.login, avatarUrl: item.avatar_url });
			}
			page = nextPage(response.headers.get("link"), this.#endpoints.api, path);
		}
		return collaborators;
	}

	async repositoryAccess(
		token: string,
		owner: string,
		name: string,
	): Promise<Repository | undefined> {
		return (await this.installedRepository(token, owner, name))?.repository;
	}

	async installedRepository(
		token: string,
		owner: string,
		name: string,
	): Promise<InstalledRepository | undefined> {
		let fullName = `${owner}/${name}`.toLowerCase();
		for (let [key, entry] of this.#access) {
			if (entry.asked.left(ACCESS_CACHE_MS) <= 0) this.#access.delete(key);
		}
		let key = tokenKey(token);
		let cached = this.#access.get(key);
		if (!cached || cached.asked.left(ACCESS_CACHE_MS) <= 0) {
			cached = {
				asked: new TwoClockMoment(this.#clock, this.#monotonic),
				installations: this.#installationIndex(token),
				repositories: new Map(),
			};
			this.#access.set(key, cached);
		}
		try {
			let installations = await cached.installations;
			for (let installed of installations) {
				if (
					installed.suspended
					|| !installed.permissions.contents
					|| installed.account.login.toLowerCase() !== owner.toLowerCase()
				) continue;
				let listing = cached.repositories.get(installed.id);
				if (!listing) {
					listing = {
						complete: false,
						index: new Map(),
						nextPage: 1,
						visited: new Set(),
					};
					cached.repositories.set(installed.id, listing);
				}
				let found = await this.#findRepository(token, installed.id, fullName, listing);
				if (found) return { repository: found, installation: installed };
			}
			return undefined;
		} catch (err) {
			if (this.#access.get(key) === cached) this.#access.delete(key);
			throw err;
		}
	}

	pullRequest(
		token: string,
		owner: string,
		name: string,
		number: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<GitHubPullRequestSummary>> {
		return this.#summary(token, owner, name, "pulls", number, condition, pullRequestSummary);
	}

	issue(
		token: string,
		owner: string,
		name: string,
		number: number,
		condition?: GitHubCondition,
	): Promise<GitHubConditional<GitHubIssueSummary>> {
		return this.#summary(token, owner, name, "issues", number, condition, issueSummary);
	}

	async #summary<T extends object>(
		token: string,
		owner: string,
		name: string,
		collection: "pulls" | "issues",
		number: number,
		condition: GitHubCondition | undefined,
		parse: (value: unknown, owner: string, name: string) => T,
	): Promise<GitHubConditional<T>> {
		if (!Number.isSafeInteger(number) || number <= 0) {
			throw new GitHubError(`${collection} not found`, 404);
		}
		let url = new URL(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${collection}/${number}`,
			this.#endpoints.api,
		);
		let response = await this.#request(url, token, condition?.ifNoneMatch);
		let etag = response.headers.get("etag") ?? undefined;
		if (response.status === 304) {
			etag ??= condition?.ifNoneMatch;
			return { notModified: true, ...(etag ? { etag } : {}) };
		}
		let result = parse(await body(response), owner, name);
		return etag ? { ...result, etag } : result;
	}

	invalidate(token: string): void {
		this.#access.delete(tokenKey(token));
	}

	async #installationIndex(token: string): Promise<GitHubInstallation[]> {
		let index: GitHubInstallation[] = [];
		let installationPage = 1;
		let installationPages = new Set<number>();
		while (!installationPages.has(installationPage)) {
			if (installationPages.size >= MAX_LIST_PAGES) {
				throw new GitHubError("GitHub installation listing exceeded its safety limit");
			}
			installationPages.add(installationPage);
			let result = await this.installations(token, installationPage);
			index.push(...result.installations);
			if (!result.nextPage) return index;
			installationPage = result.nextPage;
		}
		return index;
	}

	async #findRepository(
		token: string,
		installationId: string,
		fullName: string,
		listing: RepositoryListing,
	): Promise<Repository | undefined> {
		while (true) {
			let found = listing.index.get(fullName);
			if (found || listing.complete) return found;
			if (listing.loading) {
				await listing.loading;
				continue;
			}
			if (listing.visited.size >= MAX_LIST_PAGES || listing.visited.has(listing.nextPage)) {
				throw new GitHubError("GitHub repository listing exceeded its safety limit");
			}
			let page = listing.nextPage;
			listing.visited.add(page);
			let loading = this.installationRepositories(token, installationId, page).then(result => {
				for (let item of result.repositories) {
					listing.index.set(item.fullName.toLowerCase(), item);
				}
				if (result.nextPage) listing.nextPage = result.nextPage;
				else listing.complete = true;
			});
			listing.loading = loading;
			try {
				await loading;
			} finally {
				if (listing.loading === loading) listing.loading = undefined;
			}
		}
	}

	async #api(path: string, token: string): Promise<unknown> {
		return body(await this.#request(new URL(path, this.#endpoints.api), token));
	}

	async #request(
		url: URL,
		token: string,
		ifNoneMatch?: string,
		/** Statuses returned to the caller rather than thrown. */
		answered: number[] = [],
	): Promise<Response> {
		let response: Response;
		try {
			let headers = new Headers({
				accept: "application/vnd.github+json",
				authorization: `Bearer ${token}`,
				"user-agent": "chopin",
				"x-github-api-version": "2022-11-28",
			});
			if (ifNoneMatch) headers.set("if-none-match", ifNoneMatch);
			response = await this.#fetch(url, {
				headers,
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new GitHubError("GitHub API is unavailable");
		}
		if (response.status === 304 && ifNoneMatch || answered.includes(response.status)) {
			return response;
		}
		if (!response.ok) {
			let rateLimited = await isRateLimited(response);
			let status = rateLimited
				? 429
				: response.status === 401
						|| response.status === 403
						|| response.status === 404
				? response.status
				: 502;
			throw new GitHubError("GitHub API rejected the request", status);
		}
		return response;
	}
}
import { createHash } from "node:crypto";
