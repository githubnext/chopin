import { describe, expect, test } from "bun:test";

import { NOTE_MARKER } from "./attribution";
import { GitHubError } from "./client";
import { GitHubRefusal } from "./pull-requests";
import type { PullRequestView } from "./pull-requests";
import { DOCUMENT, DOCUMENT_URL, FORK_ID, MONA, OTHER, world } from "./as-app.test-fixtures";

const note =
	`Requested by @mona in ${DOCUMENT_URL}. Built by a coding agent with Chopin's GitHub App.`;

function done<T>(
	outcome: { kind: "done"; value: T } | { kind: "refused"; code: string; message: string },
): T {
	if (outcome.kind !== "done") throw new Error(`refused ${outcome.code}: ${outcome.message}`);
	return outcome.value;
}

function code(outcome: { kind: string; code?: string }) {
	return outcome.kind === "refused" ? outcome.code : "done";
}

describe("open_pull_request opens a draft only from a branch the document pushed", () => {
	test("a branch the document pushed, still at its push, opens a draft that credits the person", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let opened = done(
			await github.tools().openPullRequest({
				head: "chopin/fix",
				base: "main",
				title: "Fix the score",
				body: "What changed.",
			}),
		);
		expect(opened).toMatchObject({
			number: 1,
			draft: true,
			head: "chopin/fix",
			base: "main",
			recorded: true,
		});
		expect(opened.reviewers).toEqual({ requested: ["mona"] });
		let pull = github.pulls.get(1)!;
		expect(pull.draft).toBe(true);
		expect(pull.body).toBe(`What changed.\n\n${NOTE_MARKER}\n${note}`);
		expect(github.writes[0]!.body).toMatchObject({ draft: true });
		expect(github.rows.get(`${DOCUMENT}#1`)).toBe("refs/heads/chopin/fix");
		expect(github.logs).toEqual([
			"chopin: open_pull_request for run run-1 on machine machine-1 in octo-org/score, document "
			+ `${DOCUMENT}, for mona: #1 opened`,
		]);
	});

	test.each([
		[
			"a branch no document pushed",
			(g: ReturnType<typeof world>) => g.outside.recreate("chopin/fix", "p1"),
			"branch-not-owned",
		],
		[
			"another document's branch",
			(g: ReturnType<typeof world>) => g.push(OTHER, "chopin/fix", "c9"),
			"branch-not-owned",
		],
		[
			"its branch with a commit pushed outside Chopin",
			(g: ReturnType<typeof world>) => {
				g.push(DOCUMENT, "chopin/fix", "c1");
				g.outside.push("chopin/fix", "p2");
			},
			"branch-moved",
		],
		[
			"its branch deleted and recreated outside Chopin",
			(g: ReturnType<typeof world>) => {
				g.push(DOCUMENT, "chopin/fix", "c1");
				g.outside.delete("chopin/fix");
				g.outside.recreate("chopin/fix", "p3");
			},
			"branch-moved",
		],
	])("%s is refused before GitHub is asked to open anything", async (_name, arrange, refusal) => {
		let github = world();
		arrange(github);
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(code(outcome)).toBe(refusal);
		expect(github.writes).toEqual([]);
		expect(github.rows.size).toBe(0);
	});

	test.each([
		["owner:branch", "invalid-branch"],
		["refs/heads/chopin/fix", "invalid-branch"],
		["chopin/../fix", "invalid-branch"],
		["chopin/fix.lock", "invalid-branch"],
		["main", "same-branch"],
	])("head %s is refused", async (head, refusal) => {
		let github = world();
		let outcome = await github.tools().openPullRequest({ head, base: "main", title: "Fix" });
		expect(code(outcome)).toBe(refusal);
		expect(github.writes).toEqual([]);
	});

	test("a Planner call outside a turn, a prototype run, and a person who can't push are refused", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let input = { head: "chopin/fix", base: "main", title: "Fix" };
		const { person: _person, ...noPerson } = { person: MONA };
		expect(
			code(
				await github.tools({ ...noPerson, person: undefined, launch: { kind: "planner" } })
					.openPullRequest(input),
			),
		)
			.toBe("turn-required");
		expect(
			code(
				await github.tools({ launch: { kind: "run", runId: "run-2", readOnly: true } })
					.openPullRequest(input),
			),
		)
			.toBe("read-only-run");
		github.pushers.delete("mona");
		expect(code(await github.tools().openPullRequest(input))).toBe("person-cannot-push");
		github.pushers.add("mona");
		github.nodeIds.set("mona", "U_someone_else");
		expect(code(await github.tools().openPullRequest(input))).toBe("person-cannot-push");
		expect(github.writes).toEqual([]);
	});

	test("an App without pull request write, or not installed, is refused with what an admin does", async () => {
		let readOnly = world({
			permissions: { pull_requests: "read", contents: "read", metadata: "read" },
		});
		readOnly.push(DOCUMENT, "chopin/fix", "c1");
		let refused = await readOnly.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(refused).toMatchObject({ code: "app-cannot-write" });
		expect(refused.kind === "refused" && refused.message).toContain("pull_requests: write");
		let missing = world({ installed: false });
		missing.push(DOCUMENT, "chopin/fix", "c1");
		expect(
			code(
				await missing.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }),
			),
		)
			.toBe("app-not-installed");
	});

	test("its tokens never ask to write contents, and no answer carries one", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let opened = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		let read = await github.tools().readPullRequest({ pullNumber: 1 });
		expect(github.minted.length).toBeGreaterThan(0);
		for (let { token, permissions } of github.minted) {
			expect(permissions.contents === "write" || permissions.workflows !== undefined).toBe(false);
			expect(JSON.stringify([opened, read])).not.toContain(token);
		}
	});

	test("an earlier note in the body, pasted or the server's, is replaced by exactly one", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
			body:
				`Body.\n\nRequested by @someone in https://elsewhere.test/x. Built by a coding agent with Chopin's GitHub App.`,
		});
		expect(github.pulls.get(1)!.body).toBe(`Body.\n\n${NOTE_MARKER}\n${note}`);
	});

	test("reviewers are asked besides the person, never the App's bot; a refusal still leaves the draft open", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let opened = done(
			await github.tools().openPullRequest({
				head: "chopin/fix",
				base: "main",
				title: "Fix",
				reviewers: ["hubot", "chopin-test[bot]"],
			}),
		);
		expect(opened.reviewers).toEqual({ requested: ["hubot", "mona"] });
		github.push(DOCUMENT, "chopin/other", "c2");
		let second = done(
			await github.tools().openPullRequest({
				head: "chopin/other",
				base: "main",
				title: "Other",
				reviewers: ["stranger"],
			}),
		);
		expect(second.number).toBe(2);
		expect(second.reviewers).toMatchObject({ requested: [] });
		expect("message" in second.reviewers && second.reviewers.message).toContain("collaborators");
	});
});

describe("the branch's lock fences open_pull_request against pushes through Chopin", () => {
	test("while it opens, a push through Chopin to that branch waits, and the lock is given back after", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let raced: boolean | undefined;
		github.hooks.beforeOpen = () => {
			raced = github.push(OTHER, "chopin/fix", "c9");
		};
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		expect(raced).toBe(false);
		expect(github.rows.get(`${DOCUMENT}#1`)).toBe("refs/heads/chopin/fix");
		expect(github.locks.size).toBe(0);
	});

	test("a push through Chopin that moves the branch just before the hold is caught on the read under the hold", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.beforeTake = () => {
			github.hooks.beforeTake = undefined;
			github.push(DOCUMENT, "chopin/fix", "c2");
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "branch-moved" });
		expect(github.writes).toEqual([]);
		expect(github.locks.size).toBe(0);
	});

	test("a branch another write holds is refused at once", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		await github.refs.take({
			repositoryId: "R_score",
			ref: "refs/heads/chopin/fix",
			holder: "proxy",
			documentId: OTHER,
			until: Date.parse("2026-12-05T12:01:00Z"),
		});
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "branch-busy" });
		expect(github.writes).toEqual([]);
	});

	test("after a lost answer the lock stays until it lapses, since GitHub may still open it", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.open = async () => {
			throw github.unavailable();
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "github-unavailable" });
		expect(github.locks.get("refs/heads/chopin/fix")?.holder).toBe("holder-1");
	});

	test("a GitHub refusal gives the lock back and says why", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.open = async () => {
			throw new (await import("./pull-requests")).GitHubRefusal(
				422,
				"A pull request already exists for octo-org:chopin/fix.",
			);
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "github-refused" });
		expect(outcome.kind === "refused" && outcome.message).toContain(
			"A pull request already exists",
		);
		expect(github.locks.size).toBe(0);
	});

	test("a pull request GitHub opened at another commit than the one checked is closed at once and not recorded", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.openedAt = "p7";
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "branch-moved" });
		expect(outcome.kind === "refused" && outcome.message).toContain(
			"Chopin closed pull request #1.",
		);
		expect(github.writes.map(write => write.op)).toEqual(["open", "close"]);
		expect(github.pulls.get(1)!.state).toBe("closed");
		expect(github.rows.size).toBe(0);
		expect(github.locks.size).toBe(0);
	});

	test("a close that fails is said plainly, and the pull request is still not recorded", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.openedAt = "p7";
		github.api.close = async () => {
			throw new GitHubRefusal(422, "Validation Failed");
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "branch-moved" });
		expect(outcome.kind === "refused" && outcome.message).toContain(
			"couldn't close pull request #1; close it on GitHub",
		);
		expect(github.rows.size).toBe(0);
	});

	test("a hold that lapsed while the call prepared sends nothing to GitHub", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let lapse = () => {
			github.clock.now += 61_000;
			expect(github.push(DOCUMENT, "chopin/fix", "c2")).toBe(true);
		};
		let api = github.api;
		let branchTip = api.branchTip.bind(api);
		api.branchTip = async (...args) => {
			let tip = await branchTip(...args);
			lapse();
			return tip;
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.writes).toEqual([]);
	});

	test("a launch that ended while the call prepared sends nothing to GitHub", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let outcome = await github.tools({}, { live: async () => false }).openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.writes).toEqual([]);
	});

	test("reviewers are asked while the branch is still held, before the record ends the hold", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let heldWhileAsked: boolean | undefined;
		let api = github.api;
		let ask = api.requestReviewers.bind(api);
		api.requestReviewers = async (...args) => {
			heldWhileAsked = github.locks.has("refs/heads/chopin/fix");
			return ask(...args);
		};
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		expect(heldWhileAsked).toBe(true);
		expect(github.locks.size).toBe(0);
	});

	test("a pull request the record refuses is closed, not left open as nobody's", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.add = () => false;
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.pulls.get(1)!.state).toBe("closed");
		expect(github.logs).toEqual([
			expect.stringMatching(/: #1 opened$/),
			expect.stringMatching(/: #1 not recorded, closed$/),
		]);
	});

	test("a call that outlives its hold records nothing and closes what GitHub opened", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.open = async () => {
			github.clock.now += 61_000;
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.pulls.get(1)!.state).toBe("closed");
		expect(github.rows.size).toBe(0);
	});

	test("a pull request that landed after another document took the branch over is closed and not recorded", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.open = async () => {
			github.clock.now += 61_000;
			github.outside.delete("chopin/fix");
			expect(github.push(OTHER, "chopin/fix", "c9")).toBe(true);
		};
		github.hooks.openedAt = "c1";
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.pulls.get(1)!.state).toBe("closed");
		expect(github.rows.size).toBe(0);
	});

	test("a hold that runs short while the launch is checked again sends nothing", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let outcome = await github.tools({}, {
			live: async () => {
				github.clock.now += 40_000;
				return true;
			},
		}).openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" });
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.writes).toEqual([]);
	});

	test("a close after the hold ended is only ever the pull request this call just opened", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/other", "c3");
		let theirs = github.outside.open("chopin/other");
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.hooks.open = async () => {
			github.clock.now += 61_000;
		};
		await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" });
		let closes = github.writes.filter(write => write.op === "close");
		expect(closes).toEqual([{
			op: "close",
			token: expect.any(String),
			body: { number: 2, state: "closed" },
		}]);
		expect(github.pulls.get(theirs)!.state).toBe("open");
	});

	test("a hold gone by the time its renewal reaches the store is never taken anew, and nothing is sent", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let asks = 0;
		// The renewal before the write is slow: meanwhile the hold lapsed, another write took the
		// branch and let it go, and no hold is left for the renewal to find.
		github.hooks.beforeTake = () => {
			if (++asks === 2) github.locks.delete("refs/heads/chopin/fix");
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.writes).toEqual([]);
		expect(github.locks.has("refs/heads/chopin/fix")).toBe(false);
	});

	test("an answer naming another pull request than the one asked for closes and records nothing", async () => {
		for (
			let [what, answer] of [
				[
					"another base",
					(pull: PullRequestView) => ({ ...pull, base: { ...pull.base, ref: "release" } }),
				],
				[
					"another head",
					(pull: PullRequestView) => ({ ...pull, head: { ...pull.head, ref: "theirs" } }),
				],
				[
					"another repository",
					(pull: PullRequestView) => ({ ...pull, base: { ...pull.base, repositoryId: "R_other" } }),
				],
			] as const
		) {
			let github = world();
			github.push(DOCUMENT, "chopin/fix", "c1");
			github.hooks.answer = answer;
			let outcome = await github.tools().openPullRequest({
				head: "chopin/fix",
				base: "main",
				title: "Fix",
			});
			expect(outcome, what).toMatchObject({ code: "github-unavailable" });
			expect(github.writes.map(write => write.op), what).toEqual(["open"]);
			expect(github.rows.size, what).toBe(0);
		}
	});

	test("no GitHub write starts with less of the hold left than the write can take", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		let takes = 0;
		github.hooks.afterTake = () => {
			if (++takes === 2) github.clock.now += 40_000;
		};
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "hold-lapsed" });
		expect(github.writes).toEqual([]);
	});
});

describe("update_pull_request edits only the document's own pull requests, title and body only", () => {
	async function opened() {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(
			await github.tools().openPullRequest({
				head: "chopin/fix",
				base: "main",
				title: "Fix",
				body: "First.",
			}),
		);
		return github;
	}

	test("its own pull request, with a push of its own or a person's commit on top, takes a new title and body", async () => {
		let github = await opened();
		github.push(DOCUMENT, "chopin/fix", "c2");
		github.outside.push("chopin/fix", "p1");
		let updated = done(
			await github.tools().updatePullRequest({
				pullNumber: 1,
				title: "Fix, again",
				body: "Second.",
			}),
		);
		expect(updated).toMatchObject({
			number: 1,
			title: "Fix, again",
			head: "chopin/fix",
			base: "main",
		});
		expect(github.pulls.get(1)!.body).toBe(`Second.\n\n${NOTE_MARKER}\n${note}`);
		let patch = github.writes.find(write => write.op === "update")!;
		expect(Object.keys(patch.body!).sort()).toEqual(["body", "title"]);
	});

	test("deleted outside Chopin, recreated by someone else and reopened, it is no longer the document's", async () => {
		let github = await opened();
		github.outside.delete("chopin/fix");
		github.outside.recreate("chopin/fix", "p9");
		github.outside.reopen(1);
		let outcome = await github.tools().updatePullRequest({ pullNumber: 1, title: "Mine?" });
		expect(outcome).toMatchObject({ code: "branch-changed" });
		expect(github.rows.has(`${DOCUMENT}#1`)).toBe(false);
		expect(github.writes.filter(write => write.op === "update")).toEqual([]);
		expect(code(await github.tools().updatePullRequest({ pullNumber: 1, title: "Mine?" }))).toBe(
			"not-this-documents",
		);
	});

	test("its branch deleted outside Chopin, the pull request is dropped and the edit refused", async () => {
		let github = await opened();
		github.outside.delete("chopin/fix");
		expect(code(await github.tools().updatePullRequest({ pullNumber: 1, body: "x" }))).toBe(
			"branch-changed",
		);
		expect(github.rows.size).toBe(0);
	});

	test("another document's creation of the branch ends the document's pull request", async () => {
		let github = await opened();
		github.outside.delete("chopin/fix");
		github.push(OTHER, "chopin/fix", "c9");
		github.outside.reopen(1);
		expect(code(await github.tools().updatePullRequest({ pullNumber: 1, title: "x" }))).toBe(
			"not-this-documents",
		);
		expect(
			code(
				await github.tools({ documentId: OTHER }).updatePullRequest({ pullNumber: 1, title: "x" }),
			),
		).toBe("done");
	});

	test.each([
		["a person's pull request from a branch no document pushed", (g: ReturnType<typeof world>) => {
			g.outside.recreate("people/change", "p1");
			return g.outside.open("people/change");
		}, "not-this-documents"],
		[
			"a person's pull request from the document's branch, at the document's last push",
			(g: ReturnType<typeof world>) => {
				g.push(DOCUMENT, "chopin/fix", "c1");
				return g.outside.open("chopin/fix");
			},
			"done",
		],
		[
			"a person's pull request from the document's branch, with their commit on top",
			(g: ReturnType<typeof world>) => {
				g.push(DOCUMENT, "chopin/fix", "c1");
				g.outside.push("chopin/fix", "p2");
				return g.outside.open("chopin/fix");
			},
			"not-this-documents",
		],
		[
			"a fork's pull request whose branch has the document's branch name",
			(g: ReturnType<typeof world>) => {
				g.push(DOCUMENT, "chopin/fix", "c1");
				return g.outside.open("chopin/fix", FORK_ID, "c1");
			},
			"not-this-documents",
		],
		["another document's pull request", (g: ReturnType<typeof world>) => {
			g.push(OTHER, "chopin/theirs", "c9");
			return g.outside.open("chopin/theirs");
		}, "not-this-documents"],
	])("%s", async (_name, arrange, outcome) => {
		let github = world();
		let number = arrange(github);
		expect(code(await github.tools().updatePullRequest({ pullNumber: number, title: "Renamed" })))
			.toBe(outcome);
	});

	test("a branch changed outside Chopin between the first read and the hold is caught on the reread", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		github.hooks.beforeTake = () => {
			github.hooks.beforeTake = undefined;
			github.outside.delete("chopin/fix");
			github.outside.recreate("chopin/fix", "p9");
			github.outside.reopen(1);
		};
		let outcome = await github.tools().updatePullRequest({ pullNumber: 1, title: "Mine?" });
		expect(outcome).toMatchObject({ code: "branch-changed" });
		expect(github.writes.filter(write => write.op === "update")).toEqual([]);
	});

	test("a closed pull request whose branch was recreated outside Chopin is no longer the document's", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		github.outside.delete("chopin/fix");
		github.outside.recreate("chopin/fix", "p9");
		expect(github.pulls.get(1)!.state).toBe("closed");
		expect(code(await github.tools().updatePullRequest({ pullNumber: 1, title: "Mine?" }))).toBe(
			"branch-changed",
		);
	});

	test("a pull request whose head GitHub names differently on the reread is refused under the old hold", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		github.push(DOCUMENT, "chopin/other", "c5");
		github.hooks.beforeTake = () => {
			github.hooks.beforeTake = undefined;
			github.pulls.get(1)!.head.ref = "chopin/other";
		};
		expect(code(await github.tools().updatePullRequest({ pullNumber: 1, title: "Moved" }))).toBe(
			"not-this-documents",
		);
		expect(github.writes.filter(write => write.op === "update")).toEqual([]);
	});

	test("a pull request that doesn't exist is said to be missing", async () => {
		let github = world();
		expect(code(await github.tools().updatePullRequest({ pullNumber: 99, title: "x" }))).toBe(
			"pull-request-not-found",
		);
	});
});

describe("read_pull_request and read_branch_rules read the launch's repository", () => {
	test("a pull request's state, checks, statuses and workflow runs, with reads only", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(
			await github.tools().openPullRequest({
				head: "chopin/fix",
				base: "main",
				title: "Fix",
				body: "Initial summary",
			}),
		);
		let report = done(
			await github.tools({ person: undefined, launch: { kind: "planner" } }).readPullRequest({
				pullNumber: 1,
			}),
		);
		expect(report).toMatchObject({
			number: 1,
			state: "open",
			draft: true,
			headSha: "c1",
			mergeableState: "unknown",
		});
		expect(report.body).toContain("Initial summary");
		expect(report.body).toContain("Requested by @mona");
		expect(report.checkRuns).toEqual([{
			name: "test",
			status: "completed",
			conclusion: "success",
		}]);
		let read = github.minted.at(-1)!.permissions;
		expect(Object.values(read).every(level => level === "read")).toBe(true);
	});

	test("a token GitHub no longer accepts is minted anew on the next call", async () => {
		let github = world();
		github.outside.recreate("people/change", "p1");
		let number = github.outside.open("people/change");
		let read = () => github.tools({ person: undefined, launch: { kind: "planner" } });
		done(await read().readPullRequest({ pullNumber: number }));
		let first = github.minted.length;
		// Shared across calls while GitHub takes it.
		done(await read().readPullRequest({ pullNumber: number }));
		expect(github.minted.length).toBe(first);
		let get = github.api.get.bind(github.api);
		github.api.get = async () => {
			throw new GitHubError("Bad credentials", 401);
		};
		expect(await read().readPullRequest({ pullNumber: number })).toMatchObject({
			code: "github-unavailable",
		});
		github.api.get = get;
		done(await read().readPullRequest({ pullNumber: number }));
		expect(github.minted.length).toBe(first + 1);
	});

	test("what the App can't read is said to be unavailable, with the permission to grant", async () => {
		let github = world({
			permissions: { pull_requests: "write", contents: "write", metadata: "read" },
		});
		github.outside.recreate("people/change", "p1");
		let number = github.outside.open("people/change");
		let report = done(await github.tools().readPullRequest({ pullNumber: number }));
		expect(report.checkRuns).toMatchObject({
			unavailable: expect.stringContaining("checks: read"),
		});
		expect(report.workflowRuns).toMatchObject({
			unavailable: expect.stringContaining("actions: read"),
		});
	});

	test("a repository renamed or replaced under the same name is refused, never reached", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		github.named.nodeId = "R_someone_elses";
		let outcome = await github.tools().openPullRequest({
			head: "chopin/fix",
			base: "main",
			title: "Fix",
		});
		expect(outcome).toMatchObject({ code: "repository-moved" });
		expect(code(await github.tools().readBranchRules({ branch: "main" }))).toBe("repository-moved");
		expect(github.writes).toEqual([]);
		expect(github.minted.filter(token => token.by === "id")).toEqual([]);
	});

	test("every token that acts is scoped to the repository's number; the name is only used to find it", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/fix", "c1");
		done(await github.tools().openPullRequest({ head: "chopin/fix", base: "main", title: "Fix" }));
		for (let token of github.minted.filter(minted => minted.by === "name")) {
			expect(token.permissions).toEqual({ metadata: "read" });
			expect(github.revoked).toContain(token.token);
		}
		for (let write of github.writes) {
			expect(github.minted.find(token => token.token === write.token)?.by).toBe("id");
		}
	});

	test("a builder reads the body through read_pull_request and replaces one task section without gh, while another document is refused", async () => {
		let github = world();
		github.push(DOCUMENT, "chopin/build", "c1");
		let opened = done(
			await github.tools().openPullRequest({
				head: "chopin/build",
				base: "main",
				title: "Build",
				body: [
					"<!-- task:t1 -->",
					"Task 1 v1",
					"<!-- /task:t1 -->",
					"",
					"<!-- task:t2 -->",
					"Task 2 kept",
					"<!-- /task:t2 -->",
				].join("\n"),
			}),
		);
		let before = done(await github.tools().readPullRequest({ pullNumber: opened.number }));
		expect(before.headInRepository).toBe(true);
		expect(before.body).toContain("Task 1 v1");
		expect(before.body).toContain("Task 2 kept");
		// A fork PR with the exact same branch name reports headInRepository: false so rebuilds never fetch/push origin/<head>.
		let forkPr = github.outside.open("chopin/build", FORK_ID, "f1");
		let forkRead = done(await github.tools().readPullRequest({ pullNumber: forkPr }));
		expect(forkRead.head).toBe("chopin/build");
		expect(forkRead.headInRepository).toBe(false);
		let updatedBody = before.body.replace(
			/<!-- task:t1 -->[\s\S]*?<!-- \/task:t1 -->/,
			"<!-- task:t1 -->\nTask 1 v2\n<!-- /task:t1 -->",
		);
		done(
			await github.tools().updatePullRequest({
				pullNumber: opened.number,
				body: updatedBody,
			}),
		);
		let after = done(await github.tools().readPullRequest({ pullNumber: opened.number }));
		expect(after.body).toContain("Task 1 v2");
		expect(after.body).toContain("Task 2 kept");
		expect(after.body).not.toContain("Task 1 v1");
		expect(after.body.match(/Requested by @mona/g)).toHaveLength(1);
		// Another document's launch in the same repository cannot edit the PR or open from the branch.
		expect(
			code(
				await github.tools({ documentId: OTHER }).updatePullRequest({
					pullNumber: opened.number,
					body: "hijacked",
				}),
			),
		).toBe("not-this-documents");
		expect(
			code(
				await github.tools({ documentId: OTHER }).openPullRequest({
					head: "chopin/build",
					base: "main",
					title: "Other",
				}),
			),
		).toBe("branch-not-owned");
	});

	test("a branch's rules", async () => {
		let github = world();
		let rules = done(await github.tools().readBranchRules({ branch: "main" }));
		expect(rules).toEqual({
			branch: "main",
			rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }],
		});
		expect(github.minted.at(-1)).toMatchObject({ permissions: { metadata: "read" }, by: "id" });
	});
});

function now(): Date {
	return new Date("2026-12-05T12:00:00Z");
}

describe("with Chopin's stored branch records", () => {
	async function stored() {
		let { MemoryStorage } = await import("../storage/memory/adapter");
		let { storedPullRequestRefs } = await import("./as-app");
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		await storage.users.put({ id: MONA.id, login: MONA.login, avatarUrl: "", now: now() });
		for (let id of [DOCUMENT, OTHER]) {
			await storage.channels.create({
				id,
				repositoryId: "R_score",
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: id,
				createdBy: MONA.id,
				now: now(),
			});
		}
		let refs = storedPullRequestRefs(storage.documentRefs, () => lease, now);
		let key = { repositoryId: "R_score", ref: "refs/heads/chopin/fix" };
		let until = new Date("2026-12-05T12:01:00Z");
		/** A push through the git proxy, as it holds, records and lets go of the branch. */
		let proxy = async (
			documentId: string,
			operation: "create" | "delete",
			sha: string,
			epoch?: number,
		) => {
			let holder = `proxy-${documentId}-${operation}`;
			let taken = await storage.documentRefs.take(lease, {
				...key,
				holder,
				documentId,
				operation,
				...(epoch === undefined ? {} : { epoch }),
				now: now(),
				until,
			});
			if (!taken) return false;
			if (operation === "create") {
				return storage.documentRefs.created(lease, { ...key, holder, sha });
			}
			await storage.documentRefs.deleted(lease, { ...key, holder, old: sha });
			return true;
		};
		return { refs, key, proxy };
	}

	test("a pull request is recorded only while the held document still owns the branch in the epoch it read", async () => {
		let { refs, key, proxy } = await stored();
		let first = (await proxy(DOCUMENT, "create", "c1")) as { epoch: number };
		let hold = {
			...key,
			documentId: DOCUMENT,
			epoch: first.epoch,
			until: Date.parse("2026-12-05T12:01:00Z"),
		};
		expect(await refs.take({ ...hold, holder: "tool-1" })).toBe(true);
		expect(await refs.addPullRequestBranch({ ...key, holder: "tool-1", pullRequest: 1 })).toBe(
			true,
		);
		expect(
			await refs.pullRequestBranch({
				documentId: DOCUMENT,
				repositoryId: key.repositoryId,
				pullRequest: 1,
			}),
		)
			.toEqual({ ref: key.ref });
		expect(await proxy(DOCUMENT, "delete", "c1", first.epoch)).toBe(true);
		expect(await refs.take({ ...hold, holder: "tool-2" })).toBe(true);
		expect(await refs.addPullRequestBranch({ ...key, holder: "tool-2", pullRequest: 2 })).toBe(
			false,
		);
	});

	test("while the tool holds the branch, the proxy can't take it, and it can once the tool lets go", async () => {
		let { refs, key, proxy } = await stored();
		let hold = {
			...key,
			holder: "tool",
			documentId: DOCUMENT,
			until: Date.parse("2026-12-05T12:01:00Z"),
		};
		expect(await refs.take(hold)).toBe(true);
		expect(await proxy(OTHER, "create", "c9")).toBe(false);
		await refs.release({ ...key, holder: "tool" });
		expect(await proxy(OTHER, "create", "c9")).toMatchObject({ documentId: OTHER, sha: "c9" });
	});

	test("after a lost answer the hold stays until it lapses", async () => {
		let { refs, key, proxy } = await stored();
		expect(
			await refs.take({
				...key,
				holder: "tool",
				documentId: DOCUMENT,
				until: Date.parse("2026-12-05T12:01:00Z"),
			}),
		)
			.toBe(true);
		await refs.unknown({ ...key, holder: "tool" });
		expect(await proxy(OTHER, "create", "c9")).toBe(false);
	});
});
