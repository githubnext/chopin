import { describe, expect, test } from "bun:test";

import { GitHubError } from "./client";
import { GitHubPullRequestApi, GitHubRefusal } from "./pull-requests";

type Call = { method: string; path: string; search: string; bearer: string; body?: unknown };

const REPOSITORY = { owner: "octo-org", name: "score" };

const PULL = {
	number: 7,
	html_url: "https://github.com/octo-org/score/pull/7",
	title: "Fix",
	body: "First line\n\nSecond line",
	state: "open",
	draft: true,
	merged: false,
	mergeable: null,
	mergeable_state: "unknown",
	user: { login: "chopin-test[bot]" },
	head: { ref: "chopin/fix", sha: "c1", repo: { node_id: "R_score" } },
	base: { ref: "main", repo: { node_id: "R_score" } },
};

/** A GitHub API answering each `METHOD /path` from `answers`, and 404 otherwise. */
function github(answers: Record<string, [number, unknown?]>) {
	let calls: Call[] = [];
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		let method = init?.method ?? "GET";
		calls.push({
			method,
			path: url.pathname,
			search: url.search,
			bearer: new Headers(init?.headers).get("authorization")!,
			...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
		});
		let [status, body] = answers[`${method} ${url.pathname}`] ?? [404];
		return new Response(body === undefined ? null : JSON.stringify(body), { status });
	};
	return { api: new GitHubPullRequestApi({ fetch, api: "https://api.github.test" }), calls };
}

describe("GitHub's pull request endpoints, as Chopin's App calls them", () => {
	test("a pull request opens as a draft that maintainers can't push to", async () => {
		let { api, calls } = github({ "POST /repos/octo-org/score/pulls": [201, PULL] });
		let pull = await api.open("ghs_1", REPOSITORY, {
			head: "chopin/fix",
			base: "main",
			title: "Fix",
			body: "b",
		});
		expect(calls).toEqual([{
			method: "POST",
			path: "/repos/octo-org/score/pulls",
			search: "",
			bearer: "Bearer ghs_1",
			body: {
				head: "chopin/fix",
				base: "main",
				title: "Fix",
				body: "b",
				draft: true,
				maintainer_can_modify: false,
			},
		}]);
		expect(pull).toEqual({
			number: 7,
			url: "https://github.com/octo-org/score/pull/7",
			title: "Fix",
			body: "First line\n\nSecond line",
			state: "open",
			draft: true,
			merged: false,
			mergeable: null,
			mergeableState: "unknown",
			head: { ref: "chopin/fix", sha: "c1", repositoryId: "R_score" },
			base: { ref: "main", repositoryId: "R_score" },
			author: "chopin-test[bot]",
		});
	});

	test("a pull request with a null or omitted body reads as an empty string", async () => {
		let { api } = github({
			"GET /repos/octo-org/score/pulls/7": [200, { ...PULL, body: null }],
			"GET /repos/octo-org/score/pulls/8": [200, (({ body: _b, ...rest }) => rest)(PULL)],
		});
		expect((await api.get("ghs_1", REPOSITORY, 7))?.body).toBe("");
		expect((await api.get("ghs_1", REPOSITORY, 8))?.body).toBe("");
	});

	test("an edit sends only the title and body it was given", async () => {
		let { api, calls } = github({ "PATCH /repos/octo-org/score/pulls/7": [200, PULL] });
		await api.update("ghs_1", REPOSITORY, 7, { title: "New" });
		expect(calls[0]!.body).toEqual({ title: "New" });
	});

	test("GitHub's 422 comes back with its own explanation, in printable words", async () => {
		let { api } = github({
			"POST /repos/octo-org/score/pulls": [422, {
				message: "Validation Failed",
				errors: [{ message: "A pull request already exists for octo-org:chopin/fix.\u0007" }],
			}],
		});
		let refused = await api.open("ghs_1", REPOSITORY, {
			head: "chopin/fix",
			base: "main",
			title: "x",
			body: "",
		})
			.catch(error => error);
		expect(refused).toBeInstanceOf(GitHubRefusal);
		expect(refused.detail).toBe(
			"Validation Failed: A pull request already exists for octo-org:chopin/fix.",
		);
	});

	test("other failures are GitHub errors with the status a caller can act on", async () => {
		let { api } = github({ "GET /repos/octo-org/score/pulls/7": [500] });
		let failed = await api.get("ghs_1", REPOSITORY, 7).catch(error => error);
		expect(failed).toBeInstanceOf(GitHubError);
		expect(failed.status).toBe(502);
		expect(await github({}).api.get("ghs_1", REPOSITORY, 8)).toBeUndefined();
	});

	test("a branch's tip is read by its exact name, slashes kept", async () => {
		let { api, calls } = github({
			"GET /repos/octo-org/score/git/ref/heads/chopin/fix": [200, {
				ref: "refs/heads/chopin/fix",
				object: { sha: "c1" },
			}],
		});
		expect(await api.branchTip("ghs_1", REPOSITORY, "chopin/fix")).toBe("c1");
		expect(calls[0]!.path).toBe("/repos/octo-org/score/git/ref/heads/chopin/fix");
		expect(await api.branchTip("ghs_1", REPOSITORY, "chopin/gone")).toBeUndefined();
	});

	test.each([
		["ahead", true],
		["identical", true],
		["behind", false],
		["diverged", false],
	])("GitHub comparing the push to a commit %s answers descends %p", async (status, descends) => {
		let { api, calls } = github({ "GET /repos/octo-org/score/compare/c1...c2": [200, { status }] });
		expect(await api.descends("ghs_1", REPOSITORY, "c1", "c2")).toBe(descends);
		expect(calls[0]!.path).toBe("/repos/octo-org/score/compare/c1...c2");
	});

	test("a commit GitHub doesn't know descends from nothing, and a commit descends from itself", async () => {
		let { api, calls } = github({});
		expect(await api.descends("ghs_1", REPOSITORY, "c1", "c9")).toBe(false);
		expect(await api.descends("ghs_1", REPOSITORY, "c1", "c1")).toBe(true);
		expect(calls).toHaveLength(1);
	});
});
