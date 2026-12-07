import { expect, test } from "bun:test";

import { implementationPrompt, rebuildPrompt } from "./implementation";

let worktrees = { root: "/work/run", extras: "/work/run-worktrees" };

test.each([
	["a build", implementationPrompt, "read_implementation"],
	["a rebuild", rebuildPrompt, "read_rebuild"],
])("%s builds on best judgment while decisions are open and lists them in pull requests", (
	_name,
	prompt,
	read,
) => {
	let text = prompt(worktrees);
	expect(text).toContain(`If ${read} returns unapprovedDecisions, those decisions are still open.`);
	expect(text).toContain("Never wait for one, block a task on one, or answer or close one");
	expect(text).toContain("use your best judgment");
	expect(text).toContain("pullRequestSection, unchanged");
});

test.each([
	["a build", implementationPrompt, "read_implementation"],
	["a rebuild", rebuildPrompt, "read_rebuild"],
])("%s asked for by a teammate says so in every pull request it opens", (_name, prompt, read) => {
	let text = prompt(worktrees);
	expect(text).toContain(`If ${read} returns requestedBy, a teammate asked for this build`);
	expect(text).toContain(
		"put its pullRequestNote, unchanged, at the end of the body of every pull request",
	);
});

test.each([
	["a build", implementationPrompt],
	["a rebuild", rebuildPrompt],
])("%s is told its repository is its sandbox's own, and to push what it keeps", (_name, prompt) => {
	let text = prompt(worktrees);
	expect(text).toContain(
		"Your repository is /work/run, a clone of its own in this machine's sandbox.",
	);
	expect(text).toContain("add them with `git worktree add` inside /work/run-worktrees");
	expect(text).toContain("gone when this run ends, so push what you keep");
	expect(text).not.toContain("CHOPIN_RUN_WORKTREES");
});

test("a rebuild never pushes to, reopens or recreates a pull request a person closed", () => {
	let text = rebuildPrompt(worktrees);
	expect(text).toContain("`gh pr view <url> --json state` says OPEN");
	expect(text).toContain(
		"Never push to, reopen or recreate the branch of a pull request a person closed or merged",
	);
	expect(text).toContain("closedPullRequests");
	expect(text).toContain("Never reopen a pull request.");
});

test("a rebuild links the document where it is now in every pull request body it touches", () => {
	let text = rebuildPrompt(worktrees);
	expect(text).toContain("link the document at document.url");
	expect(text).toContain("replace any of its document.earlierUrls there");
});

test("build and rebuild prompts switch from gh to Chopin's /mcp pull request tools with same-repo fork-head guard when githubTools is active", () => {
	let build = implementationPrompt(worktrees, { githubTools: true });
	expect(build).toContain("open_pull_request");
	expect(build).toContain("update_pull_request");
	expect(build).toContain("read_pull_request");
	expect(build).toContain("read_branch_rules");
	expect(build).toContain("Do not run gh");
	expect(build).not.toContain("gh pr");

	let rebuild = rebuildPrompt(worktrees, { githubTools: true });
	expect(rebuild).toContain("open_pull_request");
	expect(rebuild).toContain("update_pull_request");
	expect(rebuild).toContain("read_pull_request");
	expect(rebuild).toContain("read_branch_rules");
	expect(rebuild).toContain("headInRepository is true");
	expect(rebuild).toContain("headInRepository is false");
	expect(rebuild).toContain(
		"never open an extra replacement pull request for an open fork pull request",
	);
	expect(rebuild).toContain('git fetch origin -- "refs/heads/<head>"');
	expect(rebuild).toContain("git rev-parse FETCH_HEAD");
	expect(rebuild).toContain('git checkout -B "<head>" FETCH_HEAD');
	expect(rebuild).toContain("<!-- chopin:requested-by -->");
	expect(rebuild).toContain("Do not run gh");
	expect(rebuild).not.toContain("gh pr");
});
