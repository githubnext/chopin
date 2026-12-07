/**
 * GitHub's pull request, check, status, workflow run and branch rule endpoints, called with an
 * installation token of Chopin's GitHub App. Only `githubAsApp` calls the writes here: it decides
 * whether a launch may make them, and holds the token.
 */

import { GitHubError } from "./client";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** How long one GitHub request may take before it is abandoned. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** The most check runs, statuses and workflow runs one read returns; GitHub's own page size. */
export const READ_LIMIT = 100;
const MESSAGE_LIMIT = 300;

export type RepositoryName = { owner: string; name: string };

export type PullRequestView = {
	number: number;
	url: string;
	title: string;
	body: string;
	state: "open" | "closed";
	draft: boolean;
	merged: boolean;
	/** GitHub's answer whether it can merge the head: null while it is still working it out. */
	mergeable: boolean | null;
	/** GitHub's `mergeable_state`, such as `clean`, `blocked`, `behind`, `dirty` or `unknown`. */
	mergeableState: string;
	head: {
		ref: string;
		sha: string;
		/** The GraphQL node ID of the repository the head branch is in; none once it was deleted. */
		repositoryId?: string;
	};
	base: { ref: string; repositoryId: string };
	author?: string;
};

export type CheckRun = {
	name: string;
	status: string;
	conclusion: string | null;
	url?: string;
};

export type CommitStatus = { context: string; state: string; description?: string; url?: string };

export type CombinedStatus = { state: string; statuses: CommitStatus[] };

export type WorkflowRun = {
	name: string;
	status: string;
	conclusion: string | null;
	event: string;
	url: string;
};

export type BranchRule = { type: string; parameters?: Record<string, unknown> };

/** A request GitHub refused with an explanation a caller can act on, such as a 422's message. */
export class GitHubRefusal extends GitHubError {
	readonly detail: string;

	constructor(status: number, detail: string) {
		super("GitHub refused the request", status);
		this.name = "GitHubRefusal";
		this.detail = detail;
	}
}

export interface PullRequestApi {
	/** The repository `repository` names now: GitHub's number for it and its node ID; none if gone. */
	repository(
		token: string,
		repository: RepositoryName,
	): Promise<{ id: number; nodeId: string } | undefined>;
	/** Opens a draft pull request from `head` into `base`, both branches of `repository`. */
	open(
		token: string,
		repository: RepositoryName,
		input: { head: string; base: string; title: string; body: string },
	): Promise<PullRequestView>;
	/** The commit `branch` points at, or none where `repository` has no such branch. */
	branchTip(token: string, repository: RepositoryName, branch: string): Promise<string | undefined>;
	/**
	 * Whether commit `sha` is `ancestor` or descends from it; false where either is unknown to
	 * `repository` or they diverged.
	 */
	descends(
		token: string,
		repository: RepositoryName,
		ancestor: string,
		sha: string,
	): Promise<boolean>;
	/** Asks the people `reviewers` names, by login, to review pull request `number`. */
	requestReviewers(
		token: string,
		repository: RepositoryName,
		number: number,
		reviewers: string[],
	): Promise<void>;
	/** Pull request `number`, or none where `repository` has no such pull request. */
	get(
		token: string,
		repository: RepositoryName,
		number: number,
	): Promise<PullRequestView | undefined>;
	/** Closes pull request `number`, as when it opened from a branch that changed meanwhile. */
	close(token: string, repository: RepositoryName, number: number): Promise<void>;
	/** Changes pull request `number`'s title or body, and nothing else. */
	update(
		token: string,
		repository: RepositoryName,
		number: number,
		input: { title?: string; body?: string },
	): Promise<PullRequestView>;
	checkRuns(token: string, repository: RepositoryName, sha: string): Promise<CheckRun[]>;
	combinedStatus(token: string, repository: RepositoryName, sha: string): Promise<CombinedStatus>;
	workflowRuns(token: string, repository: RepositoryName, sha: string): Promise<WorkflowRun[]>;
	/** The rules GitHub applies to `branch`: rulesets and branch protection alike. */
	branchRules(token: string, repository: RepositoryName, branch: string): Promise<BranchRule[]>;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function invalid(what: string): never {
	throw new GitHubError(`GitHub returned an invalid ${what}`);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** GitHub's explanation of a refusal, as printable ASCII of bounded length. */
function explanation(value: unknown): string {
	let item = record(value);
	let messages = [
		optionalString(item?.message),
		...(Array.isArray(item?.errors)
			? item.errors.map(entry => optionalString(record(entry)?.message))
			: []),
	].filter((entry): entry is string => entry !== undefined);
	let text = messages.join(": ").replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();
	return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;
}

export function pullRequestView(value: unknown): PullRequestView {
	let item = record(value);
	let head = record(item?.head);
	let base = record(item?.base);
	let baseRepository = record(base?.repo);
	if (
		!item || !head || !base || !baseRepository || !Number.isSafeInteger(item.number)
		|| typeof item.html_url !== "string" || typeof item.title !== "string"
		|| (item.state !== "open" && item.state !== "closed") || typeof head.ref !== "string"
		|| typeof head.sha !== "string" || typeof base.ref !== "string"
		|| typeof baseRepository.node_id !== "string"
	) invalid("pull request");
	let headRepository = optionalString(record(head.repo)?.node_id);
	let author = optionalString(record(item.user)?.login);
	return {
		number: item.number as number,
		url: item.html_url,
		title: item.title,
		body: typeof item.body === "string" ? item.body : "",
		state: item.state,
		draft: item.draft === true,
		merged: item.merged === true || typeof item.merged_at === "string",
		mergeable: typeof item.mergeable === "boolean" ? item.mergeable : null,
		mergeableState: optionalString(item.mergeable_state) ?? "unknown",
		head: {
			ref: head.ref,
			sha: head.sha,
			...(headRepository ? { repositoryId: headRepository } : {}),
		},
		base: { ref: base.ref, repositoryId: baseRepository.node_id },
		...(author ? { author } : {}),
	};
}

export class GitHubPullRequestApi implements PullRequestApi {
	readonly #fetch: Fetch;
	readonly #api: string;

	constructor(options: { fetch?: Fetch; api?: string } = {}) {
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#api = options.api ?? "https://api.github.com";
	}

	async repository(
		token: string,
		repository: RepositoryName,
	): Promise<{ id: number; nodeId: string } | undefined> {
		let found = await this.#request(path(repository), token, { missing: true });
		if (!found) return undefined;
		let item = record(await found.json().catch(() => undefined));
		if (!item || !Number.isSafeInteger(item.id) || typeof item.node_id !== "string") {
			invalid("repository");
		}
		return { id: item.id as number, nodeId: item.node_id };
	}

	async open(
		token: string,
		repository: RepositoryName,
		input: { head: string; base: string; title: string; body: string },
	): Promise<PullRequestView> {
		let created = await this.#request(`${path(repository)}/pulls`, token, {
			method: "POST",
			body: { ...input, draft: true, maintainer_can_modify: false },
		});
		return pullRequestView(await created!.json().catch(() => undefined));
	}

	async branchTip(
		token: string,
		repository: RepositoryName,
		branch: string,
	): Promise<string | undefined> {
		let found = await this.#request(
			`${path(repository)}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
			token,
			{ missing: true },
		);
		if (!found) return undefined;
		let item = record(await found.json().catch(() => undefined));
		let target = record(item?.object);
		if (!item || typeof item.ref !== "string" || typeof target?.sha !== "string") {
			invalid("reference");
		}
		return item.ref === `refs/heads/${branch}` ? target.sha : undefined;
	}

	async descends(
		token: string,
		repository: RepositoryName,
		ancestor: string,
		sha: string,
	): Promise<boolean> {
		if (ancestor === sha) return true;
		let found = await this.#request(
			`${path(repository)}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(sha)}`
				+ "?per_page=1",
			token,
			{ missing: true },
		);
		if (!found) return false;
		let item = record(await found.json().catch(() => undefined));
		if (!item || typeof item.status !== "string") invalid("comparison");
		return item.status === "ahead" || item.status === "identical";
	}

	async requestReviewers(
		token: string,
		repository: RepositoryName,
		number: number,
		reviewers: string[],
	): Promise<void> {
		await this.#request(`${path(repository)}/pulls/${number}/requested_reviewers`, token, {
			method: "POST",
			body: { reviewers },
		});
	}

	async get(
		token: string,
		repository: RepositoryName,
		number: number,
	): Promise<PullRequestView | undefined> {
		let found = await this.#request(`${path(repository)}/pulls/${number}`, token, {
			missing: true,
		});
		return found && pullRequestView(await found.json().catch(() => undefined));
	}

	async close(token: string, repository: RepositoryName, number: number): Promise<void> {
		await this.#request(`${path(repository)}/pulls/${number}`, token, {
			method: "PATCH",
			body: { state: "closed" },
		});
	}

	async update(
		token: string,
		repository: RepositoryName,
		number: number,
		input: { title?: string; body?: string },
	): Promise<PullRequestView> {
		let body = {
			...(input.title === undefined ? {} : { title: input.title }),
			...(input.body === undefined ? {} : { body: input.body }),
		};
		let updated = await this.#request(`${path(repository)}/pulls/${number}`, token, {
			method: "PATCH",
			body,
		});
		return pullRequestView(await updated!.json().catch(() => undefined));
	}

	async checkRuns(token: string, repository: RepositoryName, sha: string): Promise<CheckRun[]> {
		let found = await this.#request(
			`${path(repository)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=${READ_LIMIT}`,
			token,
		);
		let item = record(await found!.json().catch(() => undefined));
		if (!item || !Array.isArray(item.check_runs)) invalid("list of check runs");
		return item.check_runs.map(entry => {
			let run = record(entry);
			if (!run || typeof run.name !== "string" || typeof run.status !== "string") {
				invalid("check run");
			}
			let url = optionalString(run.html_url) ?? optionalString(run.details_url);
			return {
				name: run.name,
				status: run.status,
				conclusion: optionalString(run.conclusion) ?? null,
				...(url ? { url } : {}),
			};
		});
	}

	async combinedStatus(
		token: string,
		repository: RepositoryName,
		sha: string,
	): Promise<CombinedStatus> {
		let found = await this.#request(
			`${path(repository)}/commits/${encodeURIComponent(sha)}/status?per_page=${READ_LIMIT}`,
			token,
		);
		let item = record(await found!.json().catch(() => undefined));
		if (!item || typeof item.state !== "string" || !Array.isArray(item.statuses)) {
			invalid("combined status");
		}
		return {
			state: item.state,
			statuses: item.statuses.map(entry => {
				let status = record(entry);
				if (!status || typeof status.context !== "string" || typeof status.state !== "string") {
					invalid("commit status");
				}
				let description = optionalString(status.description);
				let url = optionalString(status.target_url);
				return {
					context: status.context,
					state: status.state,
					...(description ? { description } : {}),
					...(url ? { url } : {}),
				};
			}),
		};
	}

	async workflowRuns(
		token: string,
		repository: RepositoryName,
		sha: string,
	): Promise<WorkflowRun[]> {
		let found = await this.#request(
			`${path(repository)}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=${READ_LIMIT}`,
			token,
		);
		let item = record(await found!.json().catch(() => undefined));
		if (!item || !Array.isArray(item.workflow_runs)) invalid("list of workflow runs");
		return item.workflow_runs.map(entry => {
			let run = record(entry);
			if (
				!run || typeof run.status !== "string" || typeof run.html_url !== "string"
				|| typeof run.event !== "string"
			) invalid("workflow run");
			return {
				name: optionalString(run.name) ?? optionalString(run.display_title) ?? "workflow run",
				status: run.status,
				conclusion: optionalString(run.conclusion) ?? null,
				event: run.event,
				url: run.html_url,
			};
		});
	}

	async branchRules(
		token: string,
		repository: RepositoryName,
		branch: string,
	): Promise<BranchRule[]> {
		let found = await this.#request(
			`${path(repository)}/rules/branches/${encodeURIComponent(branch)}?per_page=${READ_LIMIT}`,
			token,
		);
		let rules = await found!.json().catch(() => undefined);
		if (!Array.isArray(rules)) invalid("list of branch rules");
		return rules.map(entry => {
			let rule = record(entry);
			if (!rule || typeof rule.type !== "string") invalid("branch rule");
			let parameters = record(rule.parameters);
			return { type: rule.type, ...(parameters ? { parameters } : {}) };
		});
	}

	async #request(
		route: string,
		token: string,
		options: { body?: unknown; method?: string; missing?: boolean } = {},
	): Promise<Response | undefined> {
		let response: Response;
		try {
			response = await this.#fetch(new URL(route, this.#api), {
				method: options.method ?? "GET",
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"user-agent": "chopin",
					"x-github-api-version": "2022-11-28",
					...(options.body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new GitHubError("GitHub API is unavailable");
		}
		if (options.missing && response.status === 404) return undefined;
		if (response.status === 422) {
			throw new GitHubRefusal(422, explanation(await response.json().catch(() => undefined)));
		}
		if (!response.ok) {
			let status = [401, 403, 404].includes(response.status)
				? response.status
				: response.status === 429
				? 429
				: 502;
			throw new GitHubError("GitHub API rejected the request", status);
		}
		return response;
	}
}

function path(repository: RepositoryName): string {
	return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
}
