/**
 * The pull request tools on `/mcp`: `open_pull_request`, `update_pull_request`,
 * `read_pull_request` and `read_branch_rules`. Their names and arguments follow GitHub's own MCP
 * server (`create_pull_request`, `update_pull_request`, `pull_request_read`), so agents already know
 * their shape. They act in the launch's own repository through `githubAsApp`; this module only
 * describes them and checks their arguments.
 */

import { GITHUB_LOGIN } from "@chopin/protocol/github-login";

import { BODY_LIMIT } from "../github/attribution";
import { REVIEWERS_LIMIT, validReviewers } from "../github/as-app";

import type { OpenPullRequestInput, RefusalCode, UpdatePullRequestInput } from "../github/as-app";

/** The repository a caller may name, as GitHub's MCP server's tools take it; it must be the launch's. */
export type NamedRepository = { owner: string; name: string };

export type PullRequestCall =
	| { tool: "open_pull_request"; repository?: NamedRepository; input: OpenPullRequestInput }
	| { tool: "update_pull_request"; repository?: NamedRepository; input: UpdatePullRequestInput }
	| { tool: "read_pull_request"; repository?: NamedRepository; input: { pullNumber: number } }
	| { tool: "read_branch_rules"; repository?: NamedRepository; input: { branch: string } };

export type PullRequestOutcome =
	| { kind: "done"; value: unknown }
	| {
		kind: "refused";
		code: RefusalCode | "launch-required" | "tools-unavailable" | "repository-forbidden";
		message: string;
	};

export type PullRequestTools<Caller> = {
	call(caller: Caller, call: PullRequestCall): Promise<PullRequestOutcome>;
};

const TITLE_LIMIT = 256;
const BRANCH = { type: "string", minLength: 1, maxLength: 255 };
const PULL_NUMBER = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const REPOSITORY = {
	owner: {
		type: "string",
		minLength: 1,
		maxLength: 39,
		description: "Optional: the launch's repository owner. Any other is refused.",
	},
	repo: {
		type: "string",
		minLength: 1,
		maxLength: 100,
		description: "Optional: the launch's repository name. Any other is refused.",
	},
};
const REFUSAL = {
	type: "object",
	properties: { code: { type: "string" }, message: { type: "string" } },
	required: ["code", "message"],
	additionalProperties: false,
};
const SUMMARY = {
	number: { type: "integer" },
	url: { type: "string" },
	title: { type: "string" },
	state: { type: "string", enum: ["open", "closed"] },
	draft: { type: "boolean" },
	merged: { type: "boolean" },
	head: { type: "string" },
	base: { type: "string" },
};

const SCOPE = "in this launch's own repository, as Chopin's GitHub App. Only a launch on one of "
	+ "Chopin's machines can call it.";

export const PULL_REQUEST_TOOLS = [
	{
		name: "open_pull_request",
		description: "Open a draft pull request " + SCOPE + " The head must be a branch this "
			+ "document pushed through Chopin, still at its last push. Chopin ends the body with the "
			+ "line that credits the person the work is for, and asks them to review it.",
		inputSchema: {
			type: "object",
			properties: {
				...REPOSITORY,
				head: { ...BRANCH, description: "The branch with the changes, such as chopin/my-change." },
				base: { ...BRANCH, description: "The branch to merge into, such as main." },
				title: { type: "string", minLength: 1, maxLength: TITLE_LIMIT },
				body: { type: "string", maxLength: BODY_LIMIT },
				reviewers: {
					type: "array",
					maxItems: REVIEWERS_LIMIT,
					items: { type: "string", pattern: `^${GITHUB_LOGIN}$` },
					description: "GitHub logins asked to review it, besides the person the work is for.",
				},
				draft: { type: "boolean", const: true, description: "Always a draft; leave it out." },
			},
			required: ["head", "base", "title"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						number: { type: "integer" },
						url: { type: "string" },
						draft: { type: "boolean", const: true },
						head: { type: "string" },
						base: { type: "string" },
						recorded: { type: "boolean" },
						reviewers: { type: "object" },
						note: { type: "string" },
					},
					required: ["number", "url", "draft", "head", "base", "recorded", "reviewers"],
					additionalProperties: false,
				},
				REFUSAL,
			],
		},
	},
	{
		name: "update_pull_request",
		description: "Change the title or body of one of this document's pull requests " + SCOPE
			+ " It edits pull requests the document opened with open_pull_request, or whose branch "
			+ "and latest commit are its own push. Base, state, draft and head can't be changed. Chopin "
			+ "replaces everything from <!-- chopin:requested-by --> onward with the line that credits "
			+ "the person at the end of a new body, so put any new content before that marker.",
		inputSchema: {
			type: "object",
			properties: {
				...REPOSITORY,
				pullNumber: PULL_NUMBER,
				title: { type: "string", minLength: 1, maxLength: TITLE_LIMIT },
				body: { type: "string", maxLength: BODY_LIMIT },
			},
			required: ["pullNumber"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: SUMMARY,
					required: Object.keys(SUMMARY),
					additionalProperties: false,
				},
				REFUSAL,
			],
		},
	},
	{
		name: "read_pull_request",
		description: "Read a pull request " + SCOPE + " It answers its title, body, state, whether "
			+ "its head branch is in this repository (false for forks), whether GitHub can merge it, "
			+ "and its head commit's check runs, statuses and workflow runs (up to 100 each).",
		inputSchema: {
			type: "object",
			properties: { ...REPOSITORY, pullNumber: PULL_NUMBER },
			required: ["pullNumber"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						...SUMMARY,
						body: { type: "string" },
						headInRepository: { type: "boolean" },
						mergeable: { type: ["boolean", "null"] },
						mergeableState: { type: "string" },
						headSha: { type: "string" },
						author: { type: "string" },
						checkRuns: {},
						status: {},
						workflowRuns: {},
					},
					required: [
						...Object.keys(SUMMARY),
						"body",
						"headInRepository",
						"mergeable",
						"mergeableState",
						"headSha",
						"checkRuns",
						"status",
						"workflowRuns",
					],
					additionalProperties: false,
				},
				REFUSAL,
			],
		},
	},
	{
		name: "read_branch_rules",
		description: "Read the rules GitHub applies to one branch " + SCOPE + " It answers its "
			+ "rulesets' and branch protection's rules, such as required reviews or status checks.",
		inputSchema: {
			type: "object",
			properties: { ...REPOSITORY, branch: BRANCH },
			required: ["branch"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: { branch: { type: "string" }, rules: { type: "array" } },
					required: ["branch", "rules"],
					additionalProperties: false,
				},
				REFUSAL,
			],
		},
	},
];

const NAMES = new Set(PULL_REQUEST_TOOLS.map(tool => tool.name));

export function isPullRequestTool(name: string): boolean {
	return NAMES.has(name);
}

function text(value: unknown, limit: number, minimum = 1): value is string {
	return typeof value === "string" && value.length >= minimum && value.length <= limit;
}

function pullNumber(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 1;
}

/** The arguments' `owner` and `repo`, both or neither; undefined where only one is given. */
function named(
	value: Record<string, unknown>,
): { repository?: NamedRepository } | undefined {
	let { owner, repo } = value;
	if (owner === undefined && repo === undefined) return {};
	return text(owner, 39) && text(repo, 100) ? { repository: { owner, name: repo } } : undefined;
}

function fail(error: string): { known: true; error: string } {
	return { known: true, error };
}

function unknownKeys(value: Record<string, unknown>, allowed: string[]): string[] {
	return Object.keys(value).filter(key => !allowed.includes(key));
}

/**
 * The call `name` with `value` makes: `known` false for another tool, `error` for arguments it
 * doesn't take, which says exactly what is wrong.
 */
export function pullRequestCall(
	name: string,
	value: Record<string, unknown>,
): { known: false } | { known: true; error: string } | { known: true; call: PullRequestCall } {
	if (!isPullRequestTool(name)) return { known: false };
	let repository = named(value);
	if (!repository) return fail(`${name} takes owner and repo together, or neither`);
	if (name === "open_pull_request") {
		let extra = unknownKeys(value, [
			"owner",
			"repo",
			"head",
			"base",
			"title",
			"body",
			"reviewers",
			"draft",
		]);
		if (extra.length) return fail(`open_pull_request doesn't take ${extra.join(", ")}`);
		if (value.draft !== undefined && value.draft !== true) {
			return fail("open_pull_request opens drafts only: leave draft out, or pass true");
		}
		if (!text(value.head, 255) || !text(value.base, 255)) {
			return fail("open_pull_request requires a head and a base branch");
		}
		if (!text(value.title, TITLE_LIMIT)) {
			return fail(`open_pull_request requires a title of at most ${TITLE_LIMIT} characters`);
		}
		if (value.body !== undefined && !text(value.body, BODY_LIMIT, 0)) {
			return fail(`a body has at most ${BODY_LIMIT} characters`);
		}
		if (value.reviewers !== undefined && !validReviewers(value.reviewers)) {
			return fail(`reviewers is a list of at most ${REVIEWERS_LIMIT} GitHub logins`);
		}
		return {
			known: true,
			call: {
				tool: name,
				...repository,
				input: {
					head: value.head,
					base: value.base,
					title: value.title,
					...(value.body === undefined ? {} : { body: value.body as string }),
					...(value.reviewers === undefined ? {} : { reviewers: value.reviewers as string[] }),
				},
			},
		};
	}
	if (name === "update_pull_request") {
		let fixed = ["base", "state", "draft", "head"].filter(key => value[key] !== undefined);
		if (fixed.length) {
			return fail(
				`update_pull_request changes only title and body: ${fixed.join(", ")} can't be changed`,
			);
		}
		let extra = unknownKeys(value, ["owner", "repo", "pullNumber", "title", "body"]);
		if (extra.length) return fail(`update_pull_request doesn't take ${extra.join(", ")}`);
		if (!pullNumber(value.pullNumber)) return fail("update_pull_request requires a pullNumber");
		if (value.title !== undefined && !text(value.title, TITLE_LIMIT)) {
			return fail(`a title has 1 to ${TITLE_LIMIT} characters`);
		}
		if (value.body !== undefined && !text(value.body, BODY_LIMIT, 0)) {
			return fail(`a body has at most ${BODY_LIMIT} characters`);
		}
		if (value.title === undefined && value.body === undefined) {
			return fail("update_pull_request requires a title, a body, or both");
		}
		return {
			known: true,
			call: {
				tool: name,
				...repository,
				input: {
					pullNumber: value.pullNumber,
					...(value.title === undefined ? {} : { title: value.title as string }),
					...(value.body === undefined ? {} : { body: value.body as string }),
				},
			},
		};
	}
	if (name === "read_pull_request") {
		let extra = unknownKeys(value, ["owner", "repo", "pullNumber"]);
		if (extra.length) return fail(`read_pull_request doesn't take ${extra.join(", ")}`);
		if (!pullNumber(value.pullNumber)) return fail("read_pull_request requires a pullNumber");
		return {
			known: true,
			call: { tool: name, ...repository, input: { pullNumber: value.pullNumber } },
		};
	}
	let extra = unknownKeys(value, ["owner", "repo", "branch"]);
	if (extra.length) return fail(`read_branch_rules doesn't take ${extra.join(", ")}`);
	if (!text(value.branch, 255)) return fail("read_branch_rules requires a branch");
	return {
		known: true,
		call: { tool: "read_branch_rules", ...repository, input: { branch: value.branch } },
	};
}
