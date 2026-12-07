import { describe, expect, test } from "bun:test";

import { GitHubError } from "../github/client";
import { handler, TOOLS } from "../mcp";
import { DOCUMENT, FORK_ID, MONA, REPOSITORY, world } from "../github/as-app.test-fixtures";
import { launchPullRequests } from "./hosted";
import { PULL_REQUEST_TOOLS } from "./pull-requests";

import type { DocumentReader } from "../mcp";
import type { HostedCaller } from "./hosted";

const reader: DocumentReader<HostedCaller> = {
	async list() {
		return [];
	},
	async read() {
		return undefined;
	},
};

type RepoAccess = Awaited<ReturnType<NonNullable<HostedCaller["launch"]>["repository"]>>;

const READABLE: NonNullable<RepoAccess> = {
	id: REPOSITORY.id,
	owner: REPOSITORY.owner,
	name: REPOSITORY.name,
	fullName: `${REPOSITORY.owner}/${REPOSITORY.name}`,
	private: true,
	url: `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}`,
	defaultBranch: "main",
	permissions: { pull: true, push: false, admin: false },
};

function launchCaller(
	github?: ReturnType<ReturnType<typeof world>["tools"]>,
	repository: () => Promise<RepoAccess> = async () => READABLE,
): HostedCaller {
	return {
		oauthToken: "",
		user: { id: MONA.id, login: MONA.login, avatarUrl: "" },
		launch: {
			repository,
			hasCommit: async () => false,
			allows: () => true,
			...(github ? { github } : {}),
		},
	};
}

function personCaller(): HostedCaller {
	return { oauthToken: "gho_person", user: { id: MONA.id, login: MONA.login, avatarUrl: "" } };
}

async function rpc(
	endpoint: (request: Request) => Promise<Response>,
	method: string,
	params: unknown,
): Promise<Record<string, any>> {
	let response = await endpoint(
		new Request("https://chopin.test/mcp", {
			method: "POST",
			headers: { authorization: "Bearer allowed", "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
	);
	return await response.json() as Record<string, any>;
}

function endpoint(caller: HostedCaller, tools = true) {
	return handler<HostedCaller>({
		caller: () => caller,
		documents: reader,
		...(tools ? { pullRequests: launchPullRequests() } : {}),
	});
}

function names(listed: Record<string, any>): string[] {
	return listed.result.tools.map((tool: { name: string }) => tool.name);
}

describe("the pull request tools on /mcp", () => {
	test("are listed only where the server offers them, with GitHub's MCP argument names", async () => {
		let off = await rpc(endpoint(launchCaller(), false), "tools/list", {});
		expect(names(off)).not.toContain("open_pull_request");
		let on = await rpc(endpoint(launchCaller()), "tools/list", {});
		expect(names(on)).toEqual(expect.arrayContaining(PULL_REQUEST_TOOLS.map(tool => tool.name)));
		let update = TOOLS.find(tool => tool.name === "update_pull_request")!;
		expect(Object.keys((update.inputSchema as { properties: object }).properties)).toEqual([
			"owner",
			"repo",
			"pullNumber",
			"title",
			"body",
		]);
	});

	test.each([
		[
			"update_pull_request",
			{ pullNumber: 1, base: "main" },
			"update_pull_request changes only title and body: base can't be changed",
		],
		[
			"update_pull_request",
			{ pullNumber: 1, state: "closed", title: "x" },
			"update_pull_request changes only title and body: state can't be changed",
		],
		[
			"update_pull_request",
			{ pullNumber: 1 },
			"update_pull_request requires a title, a body, or both",
		],
		[
			"open_pull_request",
			{ head: "a", base: "main", title: "x", draft: false },
			"open_pull_request opens drafts only: leave draft out, or pass true",
		],
		[
			"open_pull_request",
			{ head: "a", base: "main", title: "x", owner: "octo-org" },
			"open_pull_request takes owner and repo together, or neither",
		],
		[
			"open_pull_request",
			{ head: "a", base: "main", title: "x", reviewers: ["not a login"] },
			"reviewers is a list of at most 15 GitHub logins",
		],
		["read_pull_request", { pullNumber: 0 }, "read_pull_request requires a pullNumber"],
	])("%s with %j is refused as invalid: %s", async (name, args, message) => {
		let answer = await rpc(endpoint(launchCaller()), "tools/call", { name, arguments: args });
		expect(answer.error).toEqual({ code: -32602, message });
	});

	test("a person's own token is told the tools act for launches", async () => {
		let answer = await rpc(endpoint(personCaller()), "tools/call", {
			name: "read_pull_request",
			arguments: { pullNumber: 1 },
		});
		expect(answer.result.isError).toBe(true);
		expect(answer.result.structuredContent.code).toBe("launch-required");
	});

	test("another repository is refused, and the launch's own may be named in any case", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let call = (owner: string, repo: string) =>
			rpc(endpoint(launchCaller(github.tools())), "tools/call", {
				name: "open_pull_request",
				arguments: { owner, repo, head: "chopin/fix", base: "main", title: "Fix" },
			});
		let other = await call("octo-org", "elsewhere");
		expect(other.result.structuredContent).toMatchObject({ code: "repository-mismatch" });
		expect(github.writes).toEqual([]);
		let own = await call("Octo-Org", "SCORE");
		expect(own.result.isError).toBeUndefined();
		expect(own.result.structuredContent).toMatchObject({ number: 1, draft: true, recorded: true });
	});

	test("read_pull_request exposes and returns the pull request body over /mcp", async () => {
		let readTool = TOOLS.find(tool => tool.name === "read_pull_request")!;
		let okBranch = (readTool.outputSchema as {
			oneOf: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
		}).oneOf[0]!;
		expect(okBranch.properties).toHaveProperty("body", { type: "string" });
		expect(okBranch.required).toContain("body");
		expect(okBranch.properties).toHaveProperty("headInRepository", { type: "boolean" });
		expect(okBranch.required).toContain("headInRepository");
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		await rpc(endpoint(launchCaller(github.tools())), "tools/call", {
			name: "open_pull_request",
			arguments: { head: "chopin/fix", base: "main", title: "Fix", body: "Section A" },
		});
		let read = await rpc(endpoint(launchCaller(github.tools())), "tools/call", {
			name: "read_pull_request",
			arguments: { pullNumber: 1 },
		});
		expect(read.result.isError).toBeUndefined();
		expect(read.result.structuredContent.headInRepository).toBe(true);
		expect(read.result.structuredContent.body).toContain("Section A");
		expect(read.result.structuredContent.body).toContain("Requested by @mona");

		let forkPr = github.outside.open("chopin/fix", FORK_ID, "fork1");
		let readFork = await rpc(endpoint(launchCaller(github.tools())), "tools/call", {
			name: "read_pull_request",
			arguments: { pullNumber: forkPr },
		});
		expect(readFork.result.isError).toBeUndefined();
		expect(readFork.result.structuredContent.head).toBe("chopin/fix");
		expect(readFork.result.structuredContent.headInRepository).toBe(false);
	});

	test("read_pull_request and read_branch_rules refuse when the requester's current repository read access cannot be confirmed", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		await rpc(endpoint(launchCaller(github.tools())), "tools/call", {
			name: "open_pull_request",
			arguments: { head: "chopin/fix", base: "main", title: "Fix", body: "Private PR body" },
		});
		let cases: Array<[string, () => Promise<RepoAccess>, string]> = [
			["requester lost access", async () => undefined, "repository-forbidden"],
			[
				"pull permission absent",
				async () => ({ ...READABLE, permissions: { pull: false, push: false, admin: false } }),
				"repository-forbidden",
			],
			[
				"repository node ID mismatch",
				async () => ({ ...READABLE, id: "R_someone_elses" }),
				"repository-forbidden",
			],
			[
				"GitHub 403 on access check",
				async () => {
					throw new GitHubError("Forbidden", 403);
				},
				"repository-forbidden",
			],
			[
				"transient failure on access check",
				async () => {
					throw new GitHubError("Service unavailable", 503);
				},
				"github-unavailable",
			],
		];
		for (let [label, check, expectedCode] of cases) {
			let mintedBefore = github.minted.length;
			let readPr = await rpc(endpoint(launchCaller(github.tools(), check)), "tools/call", {
				name: "read_pull_request",
				arguments: { pullNumber: 1 },
			});
			expect(readPr.result.isError, label).toBe(true);
			expect(readPr.result.structuredContent, label).toMatchObject({ code: expectedCode });
			expect(JSON.stringify(readPr.result), label).not.toContain("Private PR body");

			let readRules = await rpc(endpoint(launchCaller(github.tools(), check)), "tools/call", {
				name: "read_branch_rules",
				arguments: { branch: "main" },
			});
			expect(readRules.result.isError, label).toBe(true);
			expect(readRules.result.structuredContent, label).toMatchObject({ code: expectedCode });
			expect(github.minted.length, label).toBe(mintedBefore);
		}
	});

	test("a launch without the tools is told so and how to go on", async () => {
		let answer = await rpc(endpoint(launchCaller()), "tools/call", {
			name: "read_branch_rules",
			arguments: { branch: "main" },
		});
		expect(answer.result.structuredContent).toMatchObject({ code: "tools-unavailable" });
	});
});
