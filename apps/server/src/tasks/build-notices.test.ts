import { expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";

import { buildNotices, pullRequestLink } from "./build-notices";
import { transition } from "./lifecycle";

import type { BuildRequest } from "@chopin/protocol/implementation";
import type { Graph, Run } from "./graphs";
import type { Lifecycle, LifecycleState } from "./lifecycle";

let tasks = ["scaffold", "proof"].map((id, index) => ({
	id,
	title: index === 0 ? "Scaffold the crate" : "Prove the contract",
	context: "The document.",
	goal: "Do it.",
	acceptance: ["It is done.", "It is checked."],
	dependsOn: index === 0 ? [] : ["scaffold"],
}));

let graph: Graph = {
	versions: [{ number: 1, revision: 1, planRevision: 3, state: "locked", definition: { tasks } }],
};

let run: Run = {
	id: "build-1",
	user: "U_ana",
	client: { name: "Fake", version: "1" },
	session: "s",
	planRevision: 3,
	graphVersion: 1,
	graphRevision: 1,
	repository: "octo/score",
	branch: "main",
	commit: "0".repeat(40),
	startedAt: "2026-11-12T10:00:00.000Z",
};

let build: BuildRequest = {
	id: "build-1",
	user: "U_ana",
	connectionId: "c",
	repositoryId: "R",
	checkout: { repository: "octo/score", commit: "0".repeat(40) },
	planRevision: 3,
	graphVersion: 1,
	graphRevision: 1,
	createdAt: "2026-11-12T10:00:00.000Z",
	expiresAt: 0,
	state: "running",
};

const PR = "https://github.com/octo/score/pull/12";

function step(state: LifecycleState, input: Record<string, unknown>): LifecycleState {
	let result = transition(state, { runId: run.id, ...input } as never);
	if (result.kind !== "accepted") throw new Error(result.kind);
	return result.state;
}

function started(): LifecycleState {
	let state: LifecycleState = { graph, execution: run, lifecycle: { history: [] } as Lifecycle };
	state = step(state, { kind: "start", taskId: "scaffold", idempotencyKey: "a" });
	return step(state, {
		kind: "report_pr",
		taskId: "scaffold",
		url: PR,
		state: "open",
		idempotencyKey: "b",
	});
}

test("a running build's pull request is one line, named for its first task, until the build ends", () => {
	let state = started();
	let notices = buildNotices({ ...state, builds: [build], live: undefined });
	expect(notices).toEqual([{
		id: `build-pr:build-1:${PR}`,
		text: `Build opened [#12](${PR}) for “Scaffold the crate”.`,
	}]);
	// The next task reporting the same pull request adds no second line.
	state = step(state, {
		kind: "complete",
		taskId: "scaffold",
		summary: "Done.",
		idempotencyKey: "c",
	});
	state = step(state, { kind: "start", taskId: "proof", idempotencyKey: "d" });
	state = step(state, {
		kind: "report_pr",
		taskId: "proof",
		url: PR,
		state: "open",
		idempotencyKey: "e",
	});
	expect(buildNotices({ ...state, builds: [build], live: undefined })).toEqual(notices);
});

test("a finished build says how many tasks and links its pull requests; a stopped one says why", () => {
	let state = started();
	state = step(state, {
		kind: "complete",
		taskId: "scaffold",
		summary: "Done.",
		idempotencyKey: "c",
	});
	state = step(state, { kind: "start", taskId: "proof", idempotencyKey: "d" });
	let second = "https://github.com/octo/score/pull/13";
	state = step(state, {
		kind: "report_pr",
		taskId: "proof",
		url: second,
		state: "open",
		idempotencyKey: "e",
	});
	state = step(state, { kind: "complete", taskId: "proof", summary: "Done.", idempotencyKey: "f" });
	state = step(state, {
		kind: "report_verification",
		passed: true,
		summary: "Both pass.",
		reviewerMethod: "Ran the checks.",
		evidence: tasks.map(task => ({ taskId: task.id, evidence: ["passed"] })),
		tasksNeedingWork: [],
		idempotencyKey: "v",
	});
	expect(state.execution).toBeUndefined();
	let ended = { ...build, state: "stopped" as const, finishedAt: "2026-11-12T11:00:00.000Z" };
	let notices = buildNotices({ ...state, builds: [ended], live: undefined });
	expect(notices.at(-1)).toEqual({
		id: "build-end:build-1",
		text: `Build finished: 2 tasks, [#12](${PR}) and [#13](${second}).`,
	});

	let blocked = step(started(), {
		kind: "request_revision",
		reason: "The verifier refused the crate.",
		idempotencyKey: "r",
	});
	expect(buildNotices({ ...blocked, builds: [ended], live: undefined }).at(-1)).toEqual({
		id: "build-end:build-1",
		text: "Build stopped: The verifier refused the crate.",
		handoff: {
			buildId: "build-1",
			kind: "returned",
			reason: "The verifier refused the crate.",
			pullRequests: [PR],
		},
	});

	let failed = {
		...build,
		state: "failed" as const,
		error: chopinWords("The agent did not start."),
	};
	expect(buildNotices({ graph, lifecycle: { history: [] }, builds: [failed], live: undefined }))
		.toEqual([{
			id: "build-end:build-1",
			text: "Build didn’t start: The agent did not start.",
			handoff: {
				buildId: "build-1",
				kind: "failed",
				reason: "The agent did not start.",
				pullRequests: [],
			},
		}]);
	// A build that failed on its model provider's wait says when it can run again, as its line's
	// `retryAt` and to its Planner.
	let retryAt = Date.UTC(2026, 11, 3, 15, 45);
	let limited = {
		...build,
		state: "failed" as const,
		error: chopinWords("Its AI provider's rate limit was reached (HTTP 429)."),
		retryAt,
	};
	expect(buildNotices({ graph, lifecycle: { history: [] }, builds: [limited], live: undefined }))
		.toEqual([{
			id: "build-end:build-1",
			text: "Build didn’t start: Its AI provider's rate limit was reached (HTTP 429).",
			handoff: {
				buildId: "build-1",
				kind: "failed",
				reason: "Its AI provider's rate limit was reached (HTTP 429).",
				pullRequests: [],
				retryAt,
			},
			retryAt,
		}]);
});

/** A reason longer than a Chat line keeps, as a proof run's report often is. */
const LONG = "Proof run 7 ended blocked after both reviews: the return-value contract verified "
	+ "(2 verified, 0 errors), but a panic before the return is not ruled out, so the banner can "
	+ "still crash the page when the clock is unreadable; the contract has to say what happens then "
	+ "before the proof can close.";

test("a build that stopped before it finished hands its Planner the whole story, a finished or stopped one nothing", () => {
	expect(LONG.length).toBeGreaterThan(200);
	let blocked = step(started(), {
		kind: "block",
		taskId: "scaffold",
		reason: LONG,
		idempotencyKey: "k",
	});
	blocked = step(blocked, { kind: "request_revision", reason: "Blocked.", idempotencyKey: "r" });
	let ended = { ...build, state: "stopped" as const, finishedAt: "2026-11-12T11:00:00.000Z" };
	let notice = buildNotices({ ...blocked, builds: [ended], live: undefined }).at(-1)!;
	// Chat's line is cut short; the Planner gets every word, the task, and what the build opened.
	expect(notice.text.length).toBeLessThan(LONG.length);
	expect(notice.handoff).toEqual({
		buildId: "build-1",
		kind: "blocked",
		task: "Scaffold the crate",
		reason: LONG,
		pullRequests: [PR],
	});

	// A failed build hands over its whole error; one a person stopped hands over nothing.
	let failed = { ...build, state: "failed" as const, error: chopinWords(LONG) };
	let returned = step(started(), {
		kind: "request_revision",
		reason: LONG,
		idempotencyKey: "r",
	});
	expect(buildNotices({ ...returned, builds: [failed], live: undefined }).at(-1)?.handoff)
		.toEqual({ buildId: "build-1", kind: "failed", reason: LONG, pullRequests: [PR] });
	let stopped = { ...failed, stoppedBy: "ana", error: chopinWords("Stopped in Chopin by @ana.") };
	expect(buildNotices({ ...returned, builds: [stopped], live: undefined }).at(-1)?.handoff)
		.toBeUndefined();
	// Nor does a Ctrl-C at the machine's terminal, a person's stop too.
	let terminal = { ...failed, error: chopinWords("Stopped from the connector terminal.") };
	expect(buildNotices({ ...returned, builds: [terminal], live: undefined }).at(-1)?.handoff)
		.toBeUndefined();
	// A build that failed while its run still held the tasks hands over what it had opened.
	let holding = buildNotices({ ...started(), builds: [failed], live: undefined }).at(-1)!;
	expect(holding.text).toEndWith("…. Open Build to retry or return it for changes.");
	expect(holding.handoff).toEqual({
		buildId: "build-1",
		kind: "failed",
		reason: LONG,
		pullRequests: [PR],
	});
});

test("a build whose agent ended with tasks left, or returned it for changes, hands its Planner that", () => {
	let ended = { ...build, state: "stopped" as const, finishedAt: "2026-11-12T11:00:00.000Z" };
	// What Chopin records when the agent ended its turn with tasks left and said nothing.
	let short = step(started(), {
		kind: "request_revision",
		reason: "The build stopped before it finished.",
		idempotencyKey: "r",
	});
	expect(buildNotices({ ...short, builds: [ended], live: undefined }).at(-1)).toEqual({
		id: "build-end:build-1",
		text: "Build stopped before it finished.",
		handoff: {
			buildId: "build-1",
			kind: "unfinished",
			reason: "The build stopped before it finished.",
			tasksLeft: ["Scaffold the crate", "Prove the contract"],
			pullRequests: [PR],
		},
	});
	let returned = step(started(), { kind: "request_revision", reason: LONG, idempotencyKey: "r" });
	expect(buildNotices({ ...returned, builds: [ended], live: undefined }).at(-1)?.handoff)
		.toEqual({ buildId: "build-1", kind: "returned", reason: LONG, pullRequests: [PR] });
	// Ctrl-C at the machine's terminal ends the run the same way, as a person's stop: nothing.
	let terminal = step(started(), {
		kind: "request_revision",
		reason: "Stopped from the connector terminal.",
		idempotencyKey: "r",
	});
	let cut = {
		...build,
		state: "failed" as const,
		error: chopinWords("Stopped from the connector terminal."),
	};
	expect(buildNotices({ ...terminal, builds: [cut], live: undefined }).at(-1)).toEqual({
		id: "build-end:build-1",
		text: "Build stopped: Stopped from the connector terminal.",
	});
	// A person's Stop in Chopin records its own reason, and hands nothing over either.
	let stopped = step(started(), {
		kind: "request_revision",
		reason: "Stopped in Chopin by @ana.",
		idempotencyKey: "r",
	});
	let pressed = {
		...ended,
		state: "failed" as const,
		stoppedBy: "ana",
		error: chopinWords("Stopped in Chopin by @ana."),
	};
	expect(buildNotices({ ...stopped, builds: [pressed], live: undefined }).at(-1)).toEqual({
		id: "build-end:build-1",
		text: "Build stopped by @ana.",
	});
});

test("a rebuild that failed hands its Planner the error; one that landed hands over nothing", () => {
	let rebuild: BuildRequest = {
		...build,
		id: "rebuild-1",
		kind: "rebuild",
		state: "failed",
		error: chopinWords("Your local agent disconnected."),
	};
	let state = {
		graph,
		lifecycle: { history: [] },
		live: { pullRequests: [PR], commits: [] } as never,
	};
	expect(buildNotices({ ...state, builds: [rebuild] })).toEqual([{
		id: "build-end:rebuild-1",
		text: "Build failed: Your local agent disconnected.",
		handoff: {
			buildId: "rebuild-1",
			kind: "failed",
			reason: "Your local agent disconnected.",
			pullRequests: [],
		},
	}]);
	let landed = { ...rebuild, state: "stopped" as const, error: undefined };
	expect(buildNotices({ ...state, builds: [landed] })[0]?.handoff).toBeUndefined();
});

test("a rebuild that lands says which pull requests it updated", () => {
	let at = "2026-11-12T12:00:00.000Z";
	let rebuild: BuildRequest = {
		...build,
		id: "rebuild-1",
		kind: "rebuild",
		state: "stopped",
		finishedAt: at,
	};
	let notices = buildNotices({
		graph,
		lifecycle: { history: [] },
		builds: [rebuild],
		live: {
			pullRequests: [PR],
			commits: [
				{
					pullRequest: PR,
					sha: "a",
					message: "older",
					revision: 2,
					at: "2026-11-12T11:00:00.000Z",
				},
				{ pullRequest: PR, sha: "b", message: "edit", revision: 4, at },
			],
		} as never,
	});
	expect(notices).toEqual([{
		id: "build-end:rebuild-1",
		text: `Build finished: updated [#12](${PR}).`,
	}]);
});

test("a pull request link is its number, and anything else is the link itself", () => {
	expect(pullRequestLink(PR)).toBe(`[#12](${PR})`);
	expect(pullRequestLink("https://example.com/x")).toBe("<https://example.com/x>");
});
