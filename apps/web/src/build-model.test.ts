import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { describe, expect, it } from "bun:test";

import {
	advanceFirstBuild,
	ago,
	attentionHint,
	blockerLabelled,
	blockerText,
	buildAgo,
	buildLabel,
	buildLook,
	buildPhase,
	buildRefusalCopy,
	buildRun,
	buildTabReady,
	builtCount,
	builtDetail,
	draftRefusalCopy,
	elapsed,
	endedCard,
	endedReason,
	firstBuildStep,
	linkParts,
	liveTaskGroups,
	liveTaskState,
	NO_MACHINE,
	planSourceLine,
	planStateBlocker,
	pullRequestCommits,
	pullRequestNumber,
	shortUrl,
	startedBy,
	startingHint,
	syncStatus,
	taskRowName,
	taskStartsOpen,
	unfinishedReason,
} from "./build-model";
import { inlineText } from "./chat/inline-text";
import { clockTime } from "@chopin/protocol/provider-wait";

import type { RefusalCode } from "@chopin/protocol/reasons";
import type {
	BuildRequest,
	ImplementationSnapshot,
	LiveSnapshot,
	PlanStateView,
	WaitingForPlanner,
} from "@chopin/protocol/implementation";

type History = ImplementationSnapshot["lifecycle"]["history"][number];

function snapshot(change: Partial<ImplementationSnapshot> = {}): ImplementationSnapshot {
	return {
		revision: 1,
		planRevision: 4,
		graph: {
			number: 2,
			revision: 3,
			planRevision: 4,
			state: "draft",
			definition: {
				tasks: [{
					id: "a",
					title: "First",
					context: "",
					goal: "Do it",
					acceptance: [],
					dependsOn: [],
				}],
			},
		},
		blockers: [],
		buildReady: true,
		lifecycle: { execution: { state: "idle" }, history: [] },
		...change,
	};
}

function build(state: BuildRequest["state"]): BuildRequest {
	return {
		id: "b",
		user: "u",
		connectionId: "c",
		repositoryId: "r",
		checkout: { repository: "o/r", commit: "0".repeat(40) },
		planRevision: 4,
		graphVersion: 2,
		graphRevision: 3,
		createdAt: "2026-10-10T10:00:00.000Z",
		expiresAt: 0,
		state,
	};
}

function run(outcome: History["outcome"], pullRequests = 0): History {
	return {
		run: {
			id: "b",
			user: "u",
			client: { name: "c", version: "1" },
			session: "s",
			planRevision: 4,
			graphVersion: 2,
			graphRevision: 3,
			repository: "o/r",
			branch: "main",
			commit: "0".repeat(40),
			startedAt: "2026-10-10T10:00:00.000Z",
		},
		progress: {
			tasks: Array.from({ length: pullRequests }, (_, index) => ({
				id: `t${index}`,
				state: "completed" as const,
				pullRequest: { url: `https://github.com/o/r/pull/${index + 1}`, state: "open" as const },
			})),
			events: [],
		},
		outcome,
	};
}

describe("endedCard", () => {
	let returned = (
		ended: BuildRequest,
		reason: string,
		tasks: History["progress"]["tasks"] = [],
	) =>
		endedCard(snapshot({
			build: ended,
			lifecycle: {
				execution: { state: "idle" },
				history: [{
					...run({ kind: "revision_requested", reason }),
					progress: { tasks, events: [] },
				}],
			},
		}));

	it("says who stopped a build in Chopin, and when", () => {
		let at = "2026-10-10T17:54:55.000Z";
		let time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
		expect(returned(
			{
				...build("failed"),
				error: chopinWords("Stopped in Chopin."),
				stoppedBy: "ana",
				finishedAt: at,
			},
			"Stopped in Chopin by @ana.",
		)).toEqual({ title: "Stopped by @ana", detail: `At ${time}. Build plan builds it again.` });
	});

	it("says its agent blocked a task, leading with the agent's reason", () => {
		expect(returned(build("stopped"), "“First” is blocked: Missing source: the files", [{
			id: "a",
			state: "blocked",
			blocker: "Missing source: the files",
		}])).toEqual({
			title: "Blocked",
			detail: "Missing source: the files. Build plan builds it again.",
		});
	});

	it("says a build failed, and why", () => {
		expect(returned(
			{ ...build("failed"), error: chopinWords("Your local agent disconnected.") },
			"Your local agent disconnected.",
		)).toEqual({
			title: "Build failed",
			detail: "Its session disconnected. Build plan builds it again.",
		});
		// A connector Chopin forgot the connection of asks nobody to connect again.
		expect(returned(
			{
				...build("failed"),
				error: chopinWords(
					"Chopin no longer recognizes this connection (it may have restarted). Run `chopin connect` again.",
				),
			},
			"Chopin no longer recognizes this connection (it may have restarted). Run `chopin connect` again.",
		)).toEqual({
			title: "Build failed",
			detail: "Its machine lost its link to Chopin. Build plan builds it again.",
		});
		expect(returned(
			{ ...build("failed"), error: chopinWords("Stopped from the connector terminal.") },
			"Stopped from the connector terminal.",
		)).toEqual({
			title: "Stopped on its machine",
			detail: "Build plan builds it again.",
		});
	});

	it("says a build that failed on its model provider's wait when to try again, until then", () => {
		let now = Date.UTC(2026, 11, 3, 15, 0);
		let retryAt = Date.UTC(2026, 11, 3, 15, 20);
		let limited = {
			...build("failed"),
			error: chopinWords("Provider rate limit reached (HTTP 429)."),
			retryAt,
		};
		expect(endedCard(snapshot({ build: limited }), now)).toEqual({
			title: "Build failed",
			detail: `Provider rate limit reached (HTTP 429). Try again at ${
				clockTime(retryAt, now)
			}. Build plan builds it again.`,
		});
		expect(endedCard(snapshot({ build: limited }), retryAt)).toEqual({
			title: "Build failed",
			detail: "Provider rate limit reached (HTTP 429). Build plan builds it again.",
		});
	});

	it("keeps Returned for changes for a run its agent or a reviewer returned", () => {
		expect(returned(build("stopped"), "Split it")).toEqual({
			title: "Returned for changes",
			detail: "Split it. Build plan builds it again.",
		});
		expect(returned(build("stopped"), "The build stopped before it finished.")).toEqual({
			title: "Stopped before it finished",
			detail: "Build plan builds it again.",
		});
	});
});

describe("buildPhase", () => {
	it("loads before the first snapshot", () => {
		expect(buildPhase(undefined)).toEqual({ kind: "loading" });
	});

	it("drafts when there are no tasks, the tasks are stale, or a build was returned", () => {
		expect(buildPhase(snapshot({ graph: undefined }))).toEqual({
			kind: "drafting",
			draft: "prepare",
		});
		expect(buildPhase(snapshot({ planRevision: 5 }))).toEqual({
			kind: "drafting",
			draft: "revise",
		});
		expect(buildPhase(snapshot({
			build: build("stopped"),
			lifecycle: {
				execution: { state: "idle" },
				history: [run({ kind: "revision_requested", reason: "Split it" })],
			},
		}))).toEqual({ kind: "drafting", draft: "returned" });
	});

	it("names each blocker before drafting", () => {
		expect(buildPhase(snapshot({
			graph: undefined,
			blockers: ["accepted comments awaiting plan changes"],
		}))).toEqual({ kind: "blocked", comments: true, stale: true });
		expect(buildPhase(snapshot({ blockers: ["invalid plan revision"] }))).toEqual({
			kind: "blocked",
			comments: false,
			stale: false,
		});
	});

	it("reviews current tasks", () => {
		expect(buildPhase(snapshot())).toEqual({ kind: "review" });
	});

	it("builds while a request is pending or the run is active", () => {
		for (let state of ["queued", "starting", "running"] as const) {
			expect(buildPhase(snapshot({ build: build(state) }))).toEqual({ kind: "building" });
		}
		expect(buildPhase(snapshot({
			lifecycle: { execution: { state: "active" }, history: [] },
		}))).toEqual({ kind: "building" });
	});

	it("separates a failure before the claim from a stop while the run holds the tasks", () => {
		expect(buildPhase(snapshot({ build: build("failed") }))).toEqual({ kind: "failed" });
		expect(buildPhase(snapshot({
			build: build("stopped"),
			lifecycle: { execution: { state: "active" }, history: [] },
		}))).toEqual({ kind: "stopped" });
	});

	it("counts distinct pull requests when done", () => {
		expect(buildPhase(snapshot({
			build: build("stopped"),
			lifecycle: { execution: { state: "idle" }, history: [run({ kind: "implemented" }, 2)] },
		}))).toEqual({ kind: "done", pullRequests: 2 });
	});

	it("counts tasks that needed no change apart from pull requests when done", () => {
		let history = run({ kind: "implemented" }, 2);
		history.progress.tasks.push({
			id: "checked",
			state: "completed",
			summary: "Already satisfied.",
			noChange: { reason: "The code already does this.", evidence: "Run 42 passed." },
		});
		expect(buildPhase(snapshot({
			build: build("stopped"),
			lifecycle: { execution: { state: "idle" }, history: [history] },
		}))).toEqual({ kind: "done", pullRequests: 2, noChange: 1 });
	});
});

describe("presentation", () => {
	it("reads pull request numbers from their URLs", () => {
		expect(pullRequestNumber("https://github.com/o/r/pull/412")).toBe(412);
		expect(pullRequestNumber("https://github.com/o/r/pull/412/files")).toBe(412);
		expect(pullRequestNumber("https://example.test/elsewhere")).toBeUndefined();
	});

	it("shows elapsed time in minutes and hours", () => {
		let start = "2026-10-10T10:00:00.000Z";
		let at = (minutes: number) => Date.parse(start) + minutes * 60_000;
		expect(elapsed(start, at(0))).toBe("0m");
		expect(elapsed(start, at(38))).toBe("38m");
		expect(elapsed(start, at(65))).toBe("1h 5m");
		expect(elapsed(start, at(120))).toBe("2h");
		expect(elapsed("not a date", at(1))).toBeUndefined();
	});

	it("opens active, blocked and linked tasks", () => {
		expect(taskStartsOpen("in_progress", false)).toBe(true);
		expect(taskStartsOpen("blocked", false)).toBe(true);
		expect(taskStartsOpen("queued", false)).toBe(false);
		expect(taskStartsOpen("completed", true)).toBe(true);
	});

	it("names a task row by its title as shown, then its state, with no space before a comma", () => {
		let title = inlineText("Deploy on `main`");
		expect(taskRowName(title, "completed", true)).toBe("Deploy on main, done, no change needed");
		expect(taskRowName(title, "completed", false)).toBe("Deploy on main, done");
		expect(taskRowName(inlineText("Read [the docs](https://example.com)"), "blocked", false))
			.toBe("Read the docs, blocked");
		expect(taskRowName(" Wire  the\nagent ", "in_progress", false)).toBe(
			"Wire the agent, in progress",
		);
		expect(taskRowName("Wire the agent", "queued", false)).toBe("Wire the agent, queued");
		// A title that shows no text, such as only an image, leaves the state alone.
		expect(taskRowName(inlineText("![image](https://example.invalid/i.png)"), "queued", false))
			.toBe("queued");
	});
});

describe("attribution", () => {
	it("names the viewer as you and anyone else by login", () => {
		expect(startedBy(snapshot({ build: build("running") }), "u")).toBe("you");
		expect(startedBy(snapshot({ build: build("running"), startedBy: "ana" }), "v")).toBe("ana");
		expect(startedBy(snapshot({ build: build("running") }), "v")).toBeUndefined();
		expect(startedBy(snapshot(), "u")).toBeUndefined();
	});
});

describe("plan source", () => {
	it("names the plan revision and the branch at its short commit a build started from", () => {
		let planSource = { revision: 4, branch: "plans/launch", commit: "0123456789".repeat(4) };
		expect(planSourceLine({ ...build("running"), planSource }))
			.toBe("Building from plan revision 4 at plans/launch@0123456");
		expect(planSourceLine({ ...build("stopped"), planSource }))
			.toBe("Built from plan revision 4 at plans/launch@0123456");
		expect(planSourceLine(build("stopped"))).toBeUndefined();
	});
});

describe("refusals", () => {
	it("explains the refusals the server names and leaves the rest to the failure line", () => {
		expect(draftRefusalCopy("resolve accepted comments awaiting plan changes first"))
			.toBe("Update the document for accepted comments first.");
		expect(draftRefusalCopy("implementation is already active")).toBe(
			"A build is already running.",
		);
		for (let queued of ["the reply queue is full", "the Planner queue is full"]) {
			expect(draftRefusalCopy(queued))
				.toBe("chopin is busy with other requests. Try again shortly.");
		}
		for (let off of ["chopin is not running", "the Planner is not running"]) {
			expect(draftRefusalCopy(off)).toBe("chopin isn’t running for this document.");
		}
		expect(draftRefusalCopy("not connected")).toBeUndefined();
		expect(draftRefusalCopy("could not save the request")).toBeUndefined();
	});
});

describe("first build", () => {
	let idle = { stage: "idle" } as const;
	let fresh = snapshot({ graph: undefined });

	it("stays idle until pressed, and reads a running build as working", () => {
		expect(firstBuildStep(fresh, idle)).toEqual({ view: "idle" });
		expect(firstBuildStep(snapshot(), idle)).toEqual({ view: "idle" });
		expect(firstBuildStep(undefined, idle)).toEqual({ view: "idle" });
		expect(firstBuildStep(snapshot({ build: build("failed") }), idle).view).toBe("idle");
		expect(firstBuildStep(snapshot({ build: build("running") }), idle).view).toBe("working");
	});

	it("retries a build that failed before it claimed its tasks from the same tasks", () => {
		let state = advanceFirstBuild(idle, { type: "press" });
		expect(firstBuildStep(snapshot({ build: build("failed") }), state).next).toBe("start");
	});

	it("drafts, then starts the drafted tasks without a review step", () => {
		let state = advanceFirstBuild(idle, { type: "press" });
		expect(firstBuildStep(fresh, state)).toEqual({ view: "working", next: "draft" });
		state = advanceFirstBuild(state, { type: "draft-sent" });
		expect(firstBuildStep(fresh, state)).toEqual({ view: "working" });
		// Tasks for an older revision are not the drafted ones.
		let stale = snapshot({ planRevision: 5 });
		expect(firstBuildStep(stale, state)).toEqual({ view: "working" });
		expect(firstBuildStep(snapshot(), state)).toEqual({ view: "working", next: "start" });
		state = advanceFirstBuild(state, { type: "start" });
		expect(state).toEqual({ stage: "starting" });
		expect(firstBuildStep(snapshot(), state)).toEqual({ view: "working" });
		state = advanceFirstBuild(state, { type: "started" });
		expect(firstBuildStep(snapshot(), state)).toEqual({ view: "working" });
		expect(firstBuildStep(snapshot({ build: build("queued") }), state))
			.toEqual({ view: "working", next: "reset" });
	});

	it("starts existing tasks for this revision at once", () => {
		let state = advanceFirstBuild(idle, { type: "press" });
		expect(firstBuildStep(snapshot(), state).next).toBe("start");
	});

	it("drafts once more when edits made the first draft stale, then says the document changed", () => {
		let sent = advanceFirstBuild(advanceFirstBuild(idle, { type: "press" }), {
			type: "draft-sent",
		});
		let again = advanceFirstBuild(sent, { type: "draft-ended", drafted: false, changed: true });
		expect(again).toEqual({ stage: "drafting", sent: false, redrafted: true });
		let resent = advanceFirstBuild(again, { type: "draft-sent" });
		expect(resent).toEqual({ stage: "drafting", sent: true, redrafted: true });
		expect(advanceFirstBuild(resent, { type: "draft-ended", drafted: false, changed: true }))
			.toEqual({
				stage: "failed",
				message: "The document changed while chopin was breaking it into tasks.",
			});
	});

	it("blocks drafting only when the server doesn't run a Planner", () => {
		let context = {
			state: idle,
			canEdit: true,
			connected: true,
			planner: true,
			hasContent: true,
		};
		expect(buildLook(fresh, { ...context, planner: false })).toMatchObject({
			kind: "plan",
			blocked: expect.stringContaining("isn’t running for this document"),
		});
		expect(buildLook(fresh, context)).toEqual({ kind: "plan" });
	});

	it("ends a press no machine would ever start as stopped, saying who can help, with Build plan again", () => {
		let pressed = advanceFirstBuild(advanceFirstBuild(idle, { type: "press" }), {
			type: "draft-sent",
		});
		let message = draftRefusalCopy("not attached", "planner-not-attached", "no-machine");
		let state = advanceFirstBuild(pressed, { type: "draft-refused", message });
		let look = buildLook(fresh, {
			state,
			canEdit: true,
			connected: true,
			planner: true,
			hasContent: true,
		});
		expect(look).toEqual({
			kind: "stopped",
			tip: "No machine for this session yet. Ask whoever runs this Chopin server to add runners.",
			retry: true,
		});
		expect(buildLabel(look)).toBe("Build stopped");
		expect(advanceFirstBuild(state, { type: "press" }).stage).toBe("drafting");
	});

	describe("a press kept until the session runs", () => {
		let context = { canEdit: true, connected: true, planner: true, hasContent: true };
		let pressed = advanceFirstBuild(advanceFirstBuild(idle, { type: "press" }), {
			type: "draft-sent",
		});
		let held = advanceFirstBuild(pressed, { type: "held", id: "press-1", seq: 2 });
		let kept = (buildHeld: ImplementationSnapshot["buildHeld"]) => ({ ...fresh, buildHeld });
		let waiting = kept({
			id: "press-1",
			seq: 2,
			by: "U_ana",
			until: "2026-03-01T11:00:00.000Z",
			state: "waiting",
		});

		it("reads Queued with Cancel, and the page takes no step of its own", () => {
			expect(held).toEqual({ stage: "held", id: "press-1", seq: 2 });
			expect(firstBuildStep(waiting, held, "U_ana")).toEqual({ view: "held" });
			let look = buildLook(waiting, { ...context, state: held, userId: "U_ana" });
			expect(look).toEqual({
				kind: "queued",
				tip: "Waiting for this session to start. It builds once the session runs, "
					+ "or stops after an hour.",
				cancel: true,
			});
			expect(buildLabel(look)).toBe("Queued");
			// Another page of the presser's, and a reader, see it too; neither drafts or cancels.
			let drafting = kept({ ...waiting.buildHeld!, state: "drafting" });
			let theirs = { ...drafting, buildRequested: { by: "U_ana", revision: 4 } };
			expect(firstBuildStep(theirs, idle, "U_ana")).toEqual({ view: "held" });
			expect(buildLook(theirs, { ...context, state: idle, userId: "U_ana" })).toEqual({
				kind: "tasks",
				tip: "Breaking the document into tasks",
			});
			expect(buildLook(waiting, { ...context, canEdit: false, state: idle })).toMatchObject({
				kind: "queued",
				cancel: false,
			});
		});

		it("waits for a read that shows it, and lets go once its own hold says it built", () => {
			// A read from before the press was kept shows no hold: the page doesn't drop the press,
			// whatever build it shows, an older one that failed included.
			let older = snapshot({
				build: { ...snapshot().build!, id: "an-older-build", state: "failed" },
			});
			for (let read of [fresh, older]) {
				expect(firstBuildStep(read, held, "U_ana")).toEqual({ view: "held" });
				expect(buildLook(read, { ...context, state: held, userId: "U_ana" })).toMatchObject({
					kind: "queued",
				});
			}
			// A read holding an earlier press's ended hold is from before this one was kept, too.
			for (let state of ["built", "ended"] as const) {
				let earlier = kept({ ...waiting.buildHeld!, id: "press-0", seq: 1, state });
				expect(firstBuildStep(earlier, held, "U_ana")).toEqual({ view: "held" });
			}
			let built = kept({ ...waiting.buildHeld!, state: "built" });
			expect(firstBuildStep(built, held, "U_ana")).toEqual({ view: "idle", next: "reset" });
		});

		it("stops with the server's reason when it ends without a build, and Build plan presses again", () => {
			let ended = kept({
				...waiting.buildHeld!,
				state: "ended",
				ended: "Build didn’t start: @lee cancelled it.",
			});
			expect(firstBuildStep(ended, held, "U_ana")).toEqual({ view: "idle", next: "held-ended" });
			let state = advanceFirstBuild(held, {
				type: "held-ended",
				message: ended.buildHeld!.ended!,
			});
			expect(buildLook(ended, { ...context, state, userId: "U_ana" })).toEqual({
				kind: "stopped",
				tip: "Build didn’t start: @lee cancelled it.",
				retry: true,
			});
			expect(advanceFirstBuild(state, { type: "press" }).stage).toBe("drafting");
			// A page that didn't press it shows Build plan again, and so does one whose press a later one
			// replaced.
			expect(firstBuildStep(ended, idle, "U_ana")).toEqual({ view: "idle" });
			let later = kept({ ...ended.buildHeld!, id: "press-3", seq: 3 });
			expect(firstBuildStep(later, held, "U_ana")).toEqual({ view: "idle", next: "reset" });
		});
	});

	it("says the document moved on when a press found a newer revision than the page read", () => {
		let words =
			"The document changed as you pressed Build plan. Select Build plan to build it as it is now.";
		expect(draftRefusalCopy(words)).toBe(words);
	});

	it("maps refused starts and rebuilds to plain copy", () => {
		expect(buildRefusalCopy("no-workspace")).toBe(NO_MACHINE);
		expect(buildRefusalCopy("reviewed graph has changed")).toBe("The tasks changed. Try again");
		expect(buildRefusalCopy("plan-source-unavailable"))
			.toBe("The plan’s commit isn’t on GitHub. Ask chopin to push it again");
		expect(buildRefusalCopy("plan source has changed")).toBe("The plan’s files changed. Try again");
		expect(buildRefusalCopy("accepted comments awaiting plan changes"))
			.toBe("Update the document for accepted comments first");
		expect(buildRefusalCopy("something internal")).toBe("The build couldn’t start. Try again");
		// The person's machine choice cannot be read; the Build never goes to another machine.
		expect(buildRefusalCopy("Can't read your machine choice right now. Try again.")).toBe(
			"Can't read your machine choice right now. Try again",
		);
		// The server names the machine the person chose; the copy keeps the name.
		expect(
			buildRefusalCopy(
				"build-box is offline. Start chopin connect on it, or choose another machine.",
			),
		).toBe("build-box is offline");
		expect(draftRefusalCopy("anything", "planner-not-attached"))
			.toBe("This session isn't running yet. Select Build plan once it's running.");
		// Read by why the session refused it, never by its words.
		expect(draftRefusalCopy("anything", "planner-not-attached", "offline")).toBe(
			"This session's machine is offline. Select Build plan once it's back.",
		);
		expect(draftRefusalCopy("anything", "planner-not-attached", "reconnecting")).toBe(
			"This session is reconnecting to its machine. Try again in a moment.",
		);
		expect(draftRefusalCopy("anything", "planner-not-attached", "no-machine")).toBe(
			"No machine for this session yet. Ask whoever runs this Chopin server to add runners.",
		);
		// A reason a newer server added, read by a page loaded before it, says the session isn't running.
		expect(draftRefusalCopy("anything", "planner-not-attached", "newer" as RefusalCode)).toBe(
			"This session isn't running yet. Select Build plan once it's running.",
		);
	});

	it("returns to the button when drafting or starting fails", () => {
		let sent = advanceFirstBuild(advanceFirstBuild(idle, { type: "press" }), {
			type: "draft-sent",
		});
		expect(advanceFirstBuild(sent, { type: "draft-ended", drafted: true })).toBe(sent);
		let failed = advanceFirstBuild(sent, { type: "draft-ended", drafted: false });
		expect(failed.stage).toBe("failed");
		expect(firstBuildStep(fresh, failed)).toEqual({ view: "idle" });
		expect(advanceFirstBuild(failed, { type: "press" })).toEqual({
			stage: "drafting",
			sent: false,
		});

		let starting = advanceFirstBuild(sent, { type: "start" });
		let noMachine = advanceFirstBuild(starting, { type: "start-refused", noMachine: true });
		expect(noMachine).toEqual({ stage: "failed", noMachine: true, message: undefined });
		expect(firstBuildStep(snapshot(), noMachine)).toEqual({ view: "idle" });
	});

	it("waits through a blocker the draft raised, then redrafts and starts", () => {
		let requested = { buildRequested: { by: "me", revision: 4 } };
		let state = advanceFirstBuild(advanceFirstBuild(idle, { type: "press" }), {
			type: "draft-sent",
		});
		let blocked = snapshot({ blockers: ["accepted comments awaiting plan changes"], ...requested });
		expect(firstBuildStep(blocked, state, "me")).toEqual({ view: "waiting", next: "wait" });
		state = advanceFirstBuild(state, { type: "wait" });
		expect(state).toEqual({ stage: "waiting" });
		// The draft turn ending while blocked is not a failure.
		expect(advanceFirstBuild(state, { type: "draft-ended", drafted: false })).toBe(state);
		expect(firstBuildStep(blocked, state, "me")).toEqual({ view: "waiting" });
		// Answering moved the document on, so the tasks are stale: draft them again.
		let answered = snapshot({ planRevision: 5, ...requested });
		expect(firstBuildStep(answered, state, "me")).toEqual({ view: "working", next: "draft" });
		state = advanceFirstBuild(state, { type: "draft-sent" });
		expect(firstBuildStep(answered, state, "me")).toEqual({ view: "working" });
		let redrafted = snapshot({ ...requested });
		expect(firstBuildStep(redrafted, state, "me")).toEqual({ view: "working", next: "start" });
	});

	it("resumes a request the server kept across a reload", () => {
		let requested = { buildRequested: { by: "me", revision: 4 } };
		let blocked = snapshot({ blockers: ["accepted comments awaiting plan changes"], ...requested });
		expect(firstBuildStep(blocked, idle, "me")).toEqual({ view: "waiting", next: "resume" });
		expect(firstBuildStep(snapshot(requested), idle, "me"))
			.toEqual({ view: "working", next: "resume" });
		// Someone else's request, or one for a document since built, is not this viewer's to resume.
		expect(firstBuildStep(blocked, idle, "you").view).toBe("idle");
		expect(
			firstBuildStep(
				{
					...blocked,
					lifecycle: { ...blocked.lifecycle, history: [run({ kind: "implemented" })] },
				},
				idle,
				"me",
			).next,
		).toBeUndefined();
		let state = advanceFirstBuild(idle, { type: "resume" });
		expect(state).toEqual({ stage: "waiting" });
		expect(firstBuildStep(snapshot(requested), state, "me").next).toBe("start");
		// Cancelled: the request is gone, so the wait ends.
		expect(
			firstBuildStep(
				snapshot({ blockers: ["accepted comments awaiting plan changes"] }),
				state,
				"me",
			),
		).toEqual({ view: "idle", next: "reset" });
	});
});

const PR = "https://github.com/o/r/pull/7";

function live(change: Partial<LiveSnapshot> = {}): ImplementationSnapshot {
	return snapshot({
		live: {
			buildId: "b",
			user: "u",
			repositoryId: "r",
			checkout: { repository: "o/r", commit: "0".repeat(40) },
			baseRevision: 4,
			pullRequests: [PR],
			commits: [],
			tasks: [],
			outOfSync: false,
			...change,
		},
	});
}

function rebuild(state: BuildRequest["state"]): BuildRequest {
	return { ...build(state), id: "r1", kind: "rebuild", baseRevision: 4, targetRevision: 6 };
}

describe("living document sync", () => {
	it("is absent until the first build has delivered", () => {
		expect(syncStatus(snapshot())).toBeUndefined();
		expect(syncStatus(undefined)).toBeUndefined();
	});

	it("reads as in sync when the pull requests match the document", () => {
		expect(syncStatus(live())).toEqual({ kind: "in-sync" });
		expect(buildPhase(live())).toEqual({ kind: "live", sync: { kind: "in-sync" } });
	});

	it("reads as building while a rebuild or the first build runs", () => {
		for (let state of ["queued", "starting", "running"] as const) {
			expect(syncStatus(live({ outOfSync: true, rebuild: rebuild(state) })))
				.toEqual({ kind: "building" });
		}
		expect(syncStatus({ ...live(), build: build("running") })).toEqual({ kind: "building" });
	});

	it("explains a first build queued behind another document's build", () => {
		let queued = snapshot({ build: build("queued"), waitingForDocument: { title: "Docs site" } });
		expect(startingHint(queued)).toBe("Starts when your agent finishes “Docs site”");
		expect(startingHint(snapshot({ build: build("queued"), waitingForDocument: {} })))
			.toBe("Starts when your agent finishes another document");
	});

	it("explains a first build queued behind several builds on an agent that runs them at once", () => {
		let waiting = (waitingForDocument: { title?: string; ahead?: number; running?: number }) =>
			startingHint(snapshot({ build: build("queued"), waitingForDocument }));
		// Next in line behind the only build the agent runs: that build's document is named.
		expect(waiting({ title: "Docs site", ahead: 0, running: 1 }))
			.toBe("Starts when your agent finishes “Docs site”");
		// Next in line behind several: any of them finishing starts it.
		expect(waiting({ ahead: 0, running: 3 }))
			.toBe("Starts when one of the 3 builds on your agent finishes");
		// Further back in line, it waits for those ahead of it too, whatever holds the agent.
		expect(waiting({ title: "Docs site", ahead: 2, running: 1 }))
			.toBe("Starts when a build on your agent finishes (2 ahead)");
		expect(waiting({ ahead: 1, running: 4 })).toBe(
			"Starts when a build on your agent finishes (1 ahead)",
		);
	});

	it("explains a first build waiting in the line for a machine with room", () => {
		let line = { ...build("queued"), connectionId: "pool" };
		expect(startingHint(snapshot({ build: line, waitingForDocument: { ahead: 0 } })))
			.toBe("Starts when a machine is free");
		expect(startingHint(snapshot({ build: line, waitingForDocument: { ahead: 2 } })))
			.toBe("Starts when a machine is free (2 ahead)");
		expect(startingHint(snapshot({ build: line }))).toBe("Starts when a machine is free");
	});

	it("explains a first build waiting in the line for its document's Planner, and what to do", () => {
		let line = { ...build("queued"), connectionId: "pool" };
		let waits = (waitingForPlanner: WaitingForPlanner, now?: number) =>
			startingHint(
				snapshot({ build: line, waitingForDocument: { ahead: 0 }, waitingForPlanner }),
				now,
			);
		expect(waits({ replying: true })).toBe(
			"Starts when this document’s Planner finishes its reply. They share one machine, and the "
				+ "Planner starts again the next time you use it",
		);
		expect(waits({})).toBe(
			"Starts when this document’s Planner stops. They share one machine, and the Planner "
				+ "starts again the next time you use it",
		);
		let now = Date.parse("2026-12-06T10:00:00Z");
		let closingBy = "2026-12-06T21:40:00Z";
		expect(waits({ unsaved: true, closingBy }, now)).toBe(
			"Starts when this document’s Planner saves the files its last reply left on its machine. "
				+ "Its next reply may save them: send it a message now if you need them, or stop the "
				+ `build. Its machine stops taking work by ${clockTime(Date.parse(closingBy), now)}, or `
				+ "sooner if it’s lost; files still unsaved when it then closes are dropped, and the "
				+ "build moves to another machine",
		);
	});

	it("explains a first build queued behind a prototype", () => {
		let queued = snapshot({ build: build("queued"), waitingForPrototype: true });
		expect(firstBuildStep(queued, { stage: "idle" }).view).toBe("working");
		expect(startingHint(queued)).toBe("Starts when the current prototype finishes");
		expect(startingHint(snapshot({ build: build("queued") }))).toBeUndefined();
		expect(startingHint(snapshot({ build: build("running"), waitingForPrototype: true })))
			.toBeUndefined();
	});

	it("explains why it is out of sync", () => {
		let pending = live({ outOfSync: true, rebuild: rebuild("stopped") });
		expect(syncStatus(pending)).toEqual({ kind: "out-of-sync", reason: "pending", outstanding: 0 });
		let failed = live({ outOfSync: true, rebuild: rebuild("failed") });
		expect(syncStatus(failed)).toEqual({ kind: "out-of-sync", reason: "failed", outstanding: 0 });
	});

	it("needs attention while a blocked task waits for an edit, even in sync", () => {
		let outstandingTasks = [
			{ id: "a", title: "Store graphs", state: "blocked" as const, blocker: "Which database?" },
			{ id: "b", title: "Render graphs", state: "queued" as const },
		];
		let stuck = live({ outstandingTasks });
		expect(syncStatus(stuck)).toEqual({ kind: "needs-attention", outstanding: 2 });
		expect(attentionHint(stuck))
			.toBe(
				"“Store graphs” is blocked: Which database? (and 1 other). Edit the document to retry them.",
			);
		let edited = live({ outstandingTasks, outOfSync: true });
		expect(syncStatus(edited)).toEqual({ kind: "out-of-sync", reason: "pending", outstanding: 2 });
		// Syncing beats needing attention.
		expect(syncStatus(live({ outstandingTasks, rebuild: rebuild("running") })))
			.toEqual({ kind: "building" });
	});

	it("ends a blocker's hint with one stop, whatever punctuation it brought", () => {
		let hint = (blocker: string) =>
			attentionHint(live({
				outstandingTasks: [{ id: "a", title: "Ship", state: "blocked", blocker }],
			}));
		expect(hint("I can't decide this myself.")).toBe(
			"“Ship” is blocked: I can't decide this myself. Edit the document to retry it.",
		);
		expect(hint("Which database?")).toBe(
			"“Ship” is blocked: Which database? Edit the document to retry it.",
		);
	});

	it("needs attention when a first build stopped on a blocker before any pull request", () => {
		let stopped = live({
			pullRequests: [],
			outstandingTasks: [{ id: "a", title: "Ship", state: "blocked", blocker: "Pick a host" }],
		});
		expect(buildPhase(stopped)).toEqual({
			kind: "live",
			sync: { kind: "needs-attention", outstanding: 1 },
		});
		expect(attentionHint(stopped)).toBe(
			"“Ship” is blocked: Pick a host. Edit the document to retry it.",
		);
	});

	it("leaves the blocker to the task row in the Build view's brief hint", () => {
		let stuck = live({
			outstandingTasks: [
				{ id: "a", title: "Store graphs", state: "blocked", blocker: "Which database?" },
				{ id: "b", title: "Render graphs", state: "queued" },
			],
		});
		expect(attentionHint(stuck, true))
			.toBe("Edit the document to retry “Store graphs” and 1 other");
		let unfinished = live({ outstandingTasks: [{ id: "a", title: "Ship", state: "queued" }] });
		expect(attentionHint(unfinished, true)).toBe("Edit the document to retry “Ship”");
	});

	it("caps a long blocker in the tooltip at a word boundary", () => {
		let blocker = `The repository has no app.${" Should I scaffold one?".repeat(10)}`;
		let hint = attentionHint(live({
			outstandingTasks: [{ id: "a", title: "Ship", state: "blocked", blocker }],
		}))!;
		expect(hint).toMatch(/^“Ship” is blocked: The repository has no app\. Should I .*…/);
		expect(hint.endsWith("… Edit the document to retry it.")).toBe(true);
		expect(hint.length).toBeLessThan(180);
	});

	it("says why an unfinished task stopped: its last report, else where the agent stopped", () => {
		expect(unfinishedReason(undefined)).toBe("The session stopped before opening a pull request");
		expect(unfinishedReason({ pullRequest: { url: PR, state: "open" } }))
			.toBe("The session stopped before finishing this task");
		expect(unfinishedReason({ summary: "  Tests still fail on CI. " }))
			.toBe("Tests still fail on CI.");
		let task = (progress: object) => ({
			id: "a",
			title: "Ship",
			context: "",
			goal: "",
			acceptance: [],
			dependsOn: [],
			progress: { id: "a", state: "queued" as const, ...progress },
		});
		let quiet = live({
			outstandingTasks: [{ id: "a", title: "Ship", state: "queued" }],
			tasks: [task({})],
		});
		expect(attentionHint(quiet)).toBe(
			"“Ship” didn’t finish: the session stopped before opening a pull request. Edit the document to retry it.",
		);
		let reported = live({
			outstandingTasks: [{ id: "a", title: "Ship", state: "queued" }],
			tasks: [task({ summary: "Waiting on a review of https://github.com/o/r/pull/7." })],
		});
		expect(attentionHint(reported)).toBe(
			"“Ship” didn’t finish: Waiting on a review of o/r#7. Edit the document to retry it.",
		);
	});

	it("drops an agent's stacked Blocked: labels and keeps its own", () => {
		expect(blockerText("Blocked: Blocker - Which database?")).toBe("Which database?");
		expect(blockerText("Blocked by CI")).toBe("Blocked by CI");
		expect(blockerLabelled("Awaiting human confirmation: Jev must confirm")).toBe(true);
		expect(blockerLabelled("Which database? Postgres: or SQLite")).toBe(false);
		expect(blockerLabelled("https://github.com/o/r/pull/1 fails")).toBe(false);
		let hint = attentionHint(live({
			outstandingTasks: [{
				id: "a",
				title: "Ship",
				state: "blocked",
				blocker: "Blocked: Awaiting review: see https://github.com/o/r/pull/28#issuecomment-339.",
			}],
		}));
		expect(hint).toBe(
			"“Ship” is blocked: Awaiting review: see o/r#28 comment. Edit the document to retry it.",
		);
	});

	it("shortens GitHub links and leaves other links whole", () => {
		expect(shortUrl("https://github.com/o/r/pull/28")).toBe("o/r#28");
		expect(shortUrl("https://github.com/o/r/issues/3#issuecomment-12")).toBe("o/r#3 comment");
		expect(shortUrl("https://github.com/o/r/pull/28/files")).toBe("o/r#28");
		expect(shortUrl("https://example.com/o/r/pull/28")).toBeUndefined();
		expect(
			linkParts("on PR #28 (https://github.com/o/r/pull/28#issuecomment-9). See https://x.dev/a."),
		).toEqual([
			{ text: "on PR #28 (" },
			{ text: "o/r#28 comment", href: "https://github.com/o/r/pull/28#issuecomment-9" },
			{ text: "). See " },
			{ text: "https://x.dev/a", href: "https://x.dev/a" },
			{ text: "." },
		]);
		expect(linkParts("no links")).toEqual([{ text: "no links" }]);
	});

	it("shows a task the first build left unfinished as blocked until a rebuild runs", () => {
		expect(liveTaskState("queued", true, false)).toBe("blocked");
		expect(liveTaskState("queued", true, true)).toBe("queued");
		expect(liveTaskState("queued", false, false)).toBe("queued");
		expect(liveTaskState("in_progress", true, false)).toBe("in_progress");
		expect(liveTaskState("completed", true, false)).toBe("completed");
	});

	it("splits the first build's tasks from those later rebuilds added", () => {
		let tasks = [{ id: "workspace" }, { id: "rebuild-2-1" }, { id: "notes" }, {
			id: "rebuild-3-1",
		}];
		expect(liveTaskGroups(tasks)).toEqual({
			first: [{ id: "workspace" }, { id: "notes" }],
			since: [{ id: "rebuild-2-1" }, { id: "rebuild-3-1" }],
		});
		expect(liveTaskGroups([{ id: "workspace" }]).since).toEqual([]);
	});

	it("does not call a failed rebuild out of sync once later edits match", () => {
		expect(syncStatus(live({ rebuild: rebuild("failed") }))).toEqual({ kind: "in-sync" });
	});
});

describe("living document commits", () => {
	let commit = (sha: string, at: string, pullRequest = PR) => ({
		pullRequest,
		sha,
		message: sha,
		revision: 5,
		at,
	});

	it("groups one pull request's commits, newest first", () => {
		let value = live({
			commits: [
				commit("a", "2026-10-10T10:00:00.000Z"),
				commit("b", "2026-10-10T11:00:00.000Z", "https://github.com/o/r/pull/8"),
				commit("c", "2026-10-10T12:00:00.000Z"),
				commit("d", "2026-10-10T12:00:00.000Z"),
			],
		});
		expect(pullRequestCommits(value, PR).map(item => item.sha)).toEqual(["d", "c", "a"]);
		expect(pullRequestCommits(snapshot(), PR)).toEqual([]);
	});

	it("says how long ago a commit landed", () => {
		let now = Date.parse("2026-10-10T12:00:00.000Z");
		expect(ago("2026-10-10T11:59:40.000Z", now)).toBe("just now");
		expect(ago("2026-10-10T11:55:00.000Z", now)).toBe("5m ago");
		expect(ago("2026-10-10T09:00:00.000Z", now)).toBe("3h ago");
		expect(ago("2026-10-08T12:00:00.000Z", now)).toBe("2d ago");
		expect(ago("nonsense", now)).toBeUndefined();
	});

	it("dates a finished build from when it finished, not when it was asked for", () => {
		let now = Date.parse("2026-10-10T12:00:00.000Z");
		let asked = "2026-10-10T11:00:00.000Z";
		expect(
			buildAgo({ state: "stopped", createdAt: asked, finishedAt: "2026-10-10T11:59:50.000Z" }, now),
		)
			.toBe("just now");
		expect(
			buildAgo({ state: "failed", createdAt: asked, finishedAt: "2026-10-10T11:55:00.000Z" }, now),
		)
			.toBe("5m ago");
		// A running build is dated from when it was asked for; a queued one has not started.
		expect(buildAgo({ state: "running", createdAt: asked }, now)).toBe("1h ago");
		expect(buildAgo({ state: "queued", createdAt: asked }, now)).toBeUndefined();
		// A build that finished before its finish was recorded has no time to show, not a wrong one.
		expect(buildAgo({ state: "stopped", createdAt: asked }, now)).toBeUndefined();
		expect(buildAgo(undefined, now)).toBeUndefined();
	});
});

describe("build status", () => {
	let context = {
		state: { stage: "idle" } as const,
		userId: "u",
		canEdit: true,
		connected: true,
		planner: true,
		hasContent: true,
	};
	let look = (value: ImplementationSnapshot | undefined, change = {}) =>
		buildLook(value, { ...context, ...change });

	it("names the required investigations instead of a hidden completeness veto", () => {
		expect(look(
			snapshot({
				blockers: ["required investigations"],
				buildInvestigations: [{
					id: "investigation",
					brief: "Measure startup",
					reason: "Choose approach",
				}],
			}),
		)).toEqual({
			kind: "plan",
			blocked: "Waiting on 1 investigation",
		});
		expect(look(snapshot({ buildReady: false }))).toEqual({ kind: "plan", blocked: undefined });
	});

	it("offers Build plan before the first build, inert with its reason", () => {
		expect(look(snapshot())).toEqual({ kind: "plan", blocked: undefined });
		expect(look(snapshot(), { hasContent: false })).toEqual({
			kind: "plan",
			blocked: "Write the document first",
		});
		expect(look(snapshot({ blockers: ["accepted comments awaiting plan changes"] }))).toEqual({
			kind: "plan",
			blocked: "Update the document for accepted comments first",
		});
		expect(look(snapshot({ buildReady: false }))).toEqual({
			kind: "plan",
			blocked: undefined,
		});
		expect(look(snapshot({ graph: undefined }), { planner: false })).toEqual({
			kind: "plan",
			blocked: "chopin isn’t running for this document",
		});
		expect(look(undefined)).toEqual({ kind: "plan", blocked: "Chopin isn’t connected" });
	});

	it("breaks into tasks once pressed, then counts tasks with pull requests", () => {
		let pressed = { stage: "drafting", sent: true } as const;
		expect(look(snapshot({ graph: undefined }), { state: pressed }).kind).toBe("tasks");
		let running = snapshot({
			build: build("running"),
			lifecycle: {
				execution: { state: "active" } as ImplementationSnapshot["lifecycle"]["execution"],
				history: [],
				activity: {
					tasks: [
						{ id: "a", state: "completed", pullRequest: { url: PR, state: "open" } },
						{ id: "b", state: "in_progress" },
						{ id: "c", state: "queued" },
					],
					events: [],
				} as unknown as ImplementationSnapshot["lifecycle"]["activity"],
			},
		});
		let building = look(running);
		expect(building).toMatchObject({ kind: "building", done: 1, total: 3 });
		expect(buildLabel(building)).toBe("Building 1 of 3");
	});

	it("reads a delivered build as built, and a stopped first build as stopped with Retry", () => {
		let done = snapshot({
			build: build("stopped"),
			lifecycle: { execution: { state: "idle" }, history: [run({ kind: "implemented" }, 2)] },
		});
		expect(look(done)).toMatchObject({ kind: "built", pullRequests: 2 });
		expect(builtCount(look(done) as Extract<ReturnType<typeof look>, { kind: "built" }>))
			.toBe("2 pull requests");
		// A task that needed no change is counted on its own, never as a pull request.
		let checked = run({ kind: "implemented" }, 3);
		checked.progress.tasks.push({
			id: "checked",
			state: "completed",
			summary: "Already satisfied.",
			noChange: { reason: "The code already does this.", evidence: "Run 42 passed." },
		});
		let mixed = look(snapshot({
			build: build("stopped"),
			lifecycle: { execution: { state: "idle" }, history: [checked] },
		}));
		expect(mixed).toEqual({
			kind: "built",
			pullRequests: 3,
			noChange: 1,
			tip: "Every task has a pull request or needed no change",
		});
		expect(builtCount(mixed as Extract<typeof mixed, { kind: "built" }>))
			.toBe("3 pull requests, 1 task needed no change");
		expect(builtCount({ kind: "built", pullRequests: 0, noChange: 2, tip: "" }))
			.toBe("2 tasks needed no change");
		expect(builtCount({ kind: "built", pullRequests: 1, tip: "" })).toBe("1 pull request");
		// A pull request reported before its task completes is still building, not built.
		let reported = run({ kind: "implemented" }, 1);
		reported.progress.tasks = [{
			id: "a",
			state: "in_progress",
			pullRequest: { url: "https://github.com/o/r/pull/1", state: "open" },
		}] as never;
		let early = look(
			snapshot({ lifecycle: { execution: { state: "idle" }, history: [reported] } }),
		);
		expect(early).toEqual({ kind: "building", done: 0, total: 1, tip: "0 of 1 tasks built" });
		expect(buildLabel(early)).toBe("Building 0 of 1");
		let failed = look(snapshot({ build: build("failed") }));
		expect(failed).toMatchObject({ kind: "stopped", retry: true });
		expect(buildLabel(failed)).toBe("Build stopped");
		expect(look(snapshot({ build: build("failed") }), { canEdit: false }))
			.toMatchObject({ retry: false });
		// A press that found no machine to take it says who can add one, and offers Build plan again.
		let noMachine = look(snapshot(), { state: { stage: "failed", noMachine: true } });
		expect(noMachine).toEqual({
			kind: "stopped",
			tip: "No machine can run this. Ask whoever runs this Chopin server to add runners.",
			retry: true,
		});
		expect(buildTabReady(snapshot(), noMachine)).toBe(true);
		// A Ctrl-C'd build still holds its tasks: only Return to planning, so no Retry to name.
		let held = look(snapshot({
			build: { ...build("stopped"), error: chopinWords("Stopped from the connector terminal.") },
			lifecycle: { execution: { state: "active" }, history: [] },
		}));
		expect(held).toMatchObject({ kind: "stopped", retry: false });
		let refused = look(snapshot(), { state: { stage: "failed", message: "Answer first." } });
		expect(refused).toMatchObject({ kind: "stopped", tip: "Answer first." });
	});

	it("holds Retry on a build that failed on its model provider's wait until the wait ends, saying when", () => {
		let now = Date.UTC(2026, 11, 3, 15, 0);
		let retryAt = Date.UTC(2026, 11, 3, 15, 20);
		let limited = snapshot({
			build: {
				...build("failed"),
				error: chopinWords("Provider rate limit reached (HTTP 429)."),
				retryAt,
			},
		});
		let waiting = look(limited, { now });
		expect(waiting).toEqual({
			kind: "stopped",
			tip: `Provider rate limit reached (HTTP 429). Try again at ${clockTime(retryAt, now)}.`,
			retry: false,
		});
		expect(look(limited, { now: retryAt })).toMatchObject({ kind: "stopped", retry: true });
		// A living document's rebuild holds its Retry the same way.
		let rebuilt = live({
			outOfSync: true,
			rebuild: {
				...rebuild("failed"),
				error: chopinWords("Provider rate limit reached (HTTP 429)."),
				retryAt,
			},
		});
		expect(look(rebuilt, { now })).toMatchObject({
			kind: "failed",
			tip: `Provider rate limit reached (HTTP 429). Try again at ${clockTime(retryAt, now)}.`,
			retry: false,
		});
		expect(look(rebuilt, { now: retryAt })).toMatchObject({ kind: "failed", retry: true });
	});

	it("holds Build plan on a first build its model provider's wait failed once its run began, which the server returns to planning", () => {
		let now = Date.UTC(2026, 11, 3, 15, 0);
		let retryAt = Date.UTC(2026, 11, 3, 15, 20);
		let error = chopinWords(
			"Its AI provider's rate limit was reached (HTTP 429, github-copilot/claude-opus-5.5).",
		);
		// As the server's releaseEndedRun leaves it: the run returned with the build's reason.
		let returned = snapshot({
			build: { ...build("failed"), error, retryAt },
			lifecycle: {
				execution: { state: "idle" },
				history: [run({ kind: "revision_requested", reason: error })],
			},
		});
		expect(buildPhase(returned)).toEqual({ kind: "drafting", draft: "returned" });
		let held = `${error} Try again at ${clockTime(retryAt, now)}.`;
		expect(look(returned, { now })).toEqual({ kind: "plan", blocked: held });
		expect(endedCard(returned, now)).toEqual({
			title: "Build failed",
			detail: `${held} Build plan builds it again.`,
		});
		expect(look(returned, { now: retryAt })).toEqual({ kind: "plan", blocked: undefined });
	});

	it("counts changes to build since the last build", () => {
		let stale = live({ outOfSync: true, changes: 3, rebuild: rebuild("stopped") });
		let manual = look(stale);
		expect(manual).toMatchObject({ kind: "stale", changes: 3, build: true });
		expect(buildLabel(manual)).toBe("3 changes ready");
		expect(manual).toMatchObject({ tip: "Edits since the last build" });
		expect(buildLabel(look(live({ outOfSync: true, changes: 1 })))).toBe("1 change ready");
		expect(look(stale, { canEdit: false })).toMatchObject({ build: false });
		let theirs = { ...stale, builtBy: "maggie" };
		expect(look(theirs, { userId: "other" })).toMatchObject({
			tip: "Edits since @maggie built it. Building them runs on your agent.",
			build: true,
		});
	});

	it("holds Build with its reason while investigations or comments are open, like Build plan", () => {
		let blocked = live({ outOfSync: true, changes: 2 });
		blocked.blockers = ["required investigations"];
		blocked.buildInvestigations = [{ id: "evidence", brief: "Measure startup", reason: "Choose" }];
		expect(look(blocked)).toMatchObject({
			kind: "stale",
			build: true,
			blocked: "Waiting on 1 investigation",
		});
		let failed = live({ outOfSync: true, rebuild: rebuild("failed") });
		failed.blockers = ["accepted comments awaiting plan changes"];
		expect(look(failed)).toMatchObject({
			retry: true,
			blocked: "Update the document for accepted comments first",
		});
	});

	it("says building runs on your agent only to someone who can build", () => {
		let theirs = { ...live({ outOfSync: true }), builtBy: "maggie" };
		expect(look(theirs, { userId: "other", canEdit: false })).toMatchObject({
			tip: "Edits since @maggie built it",
			build: false,
		});
	});

	it("reads a rebuild as building changes, and a failed one as failed", () => {
		let running = look(live({ outOfSync: true, rebuild: rebuild("running") }));
		expect(buildLabel(running)).toBe("Building changes…");
		let failed = look(live({ outOfSync: true, rebuild: rebuild("failed") }));
		expect(buildLabel(failed)).toBe("Build failed");
		expect(failed).toMatchObject({ retry: true });
		expect(buildLabel(look(live()))).toBe("Built");
		let checked = live({
			tasks: [{
				id: "checked",
				title: "Check it",
				context: "",
				goal: "Check",
				acceptance: [],
				dependsOn: [],
				progress: {
					id: "checked",
					state: "completed",
					summary: "Already satisfied.",
					noChange: { reason: "Nothing to change.", evidence: "Run 42 passed." },
				},
			}],
		});
		expect(look(checked)).toMatchObject({ kind: "built", pullRequests: 1, noChange: 1 });
		expect(look({ ...live(), builtBy: "maggie" }, { userId: "other" }))
			.toMatchObject({ tip: "Built by @maggie. Every pull request matches the document" });
		// An unknown builder is left unnamed rather than called “the builder”.
		expect(look(live(), { userId: "other" }))
			.toMatchObject({ tip: "Every pull request matches the document" });
		expect(look(live({ outOfSync: true }), { userId: "other" }))
			.toMatchObject({ tip: "Edits since someone else’s build" });
	});

	it("opens Build only once there is a build or a press under way", () => {
		expect(buildTabReady(snapshot(), look(snapshot()))).toBe(false);
		let pressed = { stage: "drafting", sent: false } as const;
		expect(buildTabReady(snapshot(), look(snapshot(), { state: pressed }))).toBe(true);
		let returned = snapshot({
			build: build("stopped"),
			lifecycle: {
				execution: { state: "idle" },
				history: [run({ kind: "revision_requested", reason: "Change it" })],
			},
		});
		expect(look(returned).kind).toBe("plan");
		expect(buildTabReady(returned, look(returned))).toBe(true);
	});
});

describe("endedReason", () => {
	it("says in Chopin's words that a build never started for want of an AI account, never that a check that couldn't finish means none", () => {
		expect(endedReason({ error: NO_AI_ACCOUNT_RUN })).toBe(
			"chopin needs an AI account to run this, so it didn't start. Add one, then start it again.",
		);
		expect(endedReason({ error: AI_ACCOUNT_UNCHECKED_RUN })).toBe(AI_ACCOUNT_UNCHECKED_RUN);
		expect(AI_ACCOUNT_UNCHECKED_RUN).not.toMatch(/subscription|needs an AI account/);
		expect(endedReason({ error: "Some other failure." })).toBeUndefined();
	});

	it("names a build stopped from the connector or by its agent disconnecting", () => {
		expect(endedReason({ error: "Stopped from the connector terminal." }))
			.toBe("Build stopped on its machine.");
		expect(endedReason({ error: "Your local agent disconnected." }))
			.toBe("Build stopped: its session disconnected.");
	});

	it("says a disconnect only when the agent disconnected", () => {
		expect(endedReason({ error: "Your local agent stopped responding." }))
			.toBe("Build stopped: its session stopped responding.");
		expect(endedReason({ error: "Chopin restarted, so this build ended." }))
			.toBe("Build stopped: Chopin restarted.");
		// Builds that ended before Chopin could tell these apart.
		expect(endedReason({
			error: "Workspace disconnected or agent stopped responding. No automatic replay.",
		})).toBe("Build stopped: its session disconnected or stopped responding.");
	});

	it("leaves other failures to the phase's own words", () => {
		expect(endedReason({ error: "Local implementation failed. Inspect the connector terminal." }))
			.toBeUndefined();
		expect(endedReason(undefined)).toBeUndefined();
	});
});

describe("an agent stopped at its time limit", () => {
	const SAID = chopinWords("Its agent ran for 4 hours, so chopin stopped it.");

	it("is named when it ends a build short of its tasks", () => {
		expect(endedReason({ error: SAID })).toBe("Build stopped: its session ran for 4 hours.");
	});

	it("stays Built when every task finished first, and the card says how its agent ended", () => {
		let ended = { ...live(), build: { ...build("failed"), error: SAID } };
		expect(
			buildLook(ended, {
				state: { stage: "idle" },
				userId: "u",
				canEdit: true,
				connected: true,
				planner: true,
				hasContent: true,
			}).kind,
		).toBe("built");
		expect(builtDetail(ended)).toBe(
			"Every task finished, then its session ran for 4 hours and Chopin stopped it",
		);
		expect(builtDetail(live())).toBeUndefined();
	});
});

describe("a pull request a person closed", () => {
	it("is named on the built card, and builds open new pull requests instead", () => {
		let closed = live({
			commits: [{ pullRequest: PR, sha: "a".repeat(40), message: "m", revision: 5, at: "x" }],
			closedPullRequests: [{ url: PR, state: "closed", at: "2026-10-10T10:00:00.000Z" }],
		});
		expect(builtDetail(closed)).toBe(
			"1 commit since first build. #7 closed on GitHub, so builds open new pull requests instead",
		);
	});
});

describe("the running build in Chat's build card", () => {
	let two = (state: "in_progress" | "queued") =>
		snapshot({
			graph: {
				...snapshot().graph!,
				definition: {
					tasks: ["First", "Second"].map((title, index) => ({
						id: String(index),
						title,
						context: "",
						goal: "",
						acceptance: [],
						dependsOn: [],
					})),
				},
			},
			build: { ...build("running"), activity: { text: "Running a command", at: "x" } },
			lifecycle: {
				execution: { state: "active" },
				history: [],
				activity: {
					tasks: [{
						id: "0",
						state: "completed",
						pullRequest: { url: "https://github.com/o/r/pull/7", state: "open" },
					}, { id: "1", state }],
					events: [],
				},
			},
		});

	it("names the task being built, the agent's activity and the pull requests so far", () => {
		expect(buildRun(two("in_progress"))).toEqual({
			id: "b",
			kind: "build",
			state: "building",
			done: 1,
			total: 2,
			task: "Second",
			activity: "Running a command",
			started: "2026-10-10T10:00:00.000Z",
			pullRequests: ["https://github.com/o/r/pull/7"],
		});
		// Between tasks it names the next one.
		expect(buildRun(two("queued"))?.task).toBe("Second");
	});

	it("shows a queued build without a task, a rebuild by its pull requests, and nothing once it ends", () => {
		expect(buildRun(snapshot({ build: build("queued") }))).toMatchObject({
			state: "queued",
			done: 0,
			total: 1,
		});
		expect(buildRun(snapshot({ build: build("queued") }))?.task).toBeUndefined();
		let live = {
			buildId: "b",
			user: "u",
			repositoryId: "r",
			baseRevision: 1,
			pullRequests: ["https://github.com/o/r/pull/7"],
			commits: [],
			tasks: [],
			outOfSync: false,
			rebuild: { ...build("running"), id: "r2", kind: "rebuild" as const },
		};
		expect(buildRun(snapshot({ live }))).toMatchObject({
			id: "r2",
			kind: "rebuild",
			state: "building",
			pullRequests: ["https://github.com/o/r/pull/7"],
		});
		for (let state of ["stopped", "failed"] as const) {
			expect(buildRun(snapshot({ build: build(state) }))).toBeUndefined();
			expect(buildRun(snapshot({ live: { ...live, rebuild: { ...live.rebuild, state } } })))
				.toBeUndefined();
		}
		expect(buildRun(snapshot())).toBeUndefined();
	});
});

describe("the plan's draft or ready state", () => {
	let context = {
		state: { stage: "idle" } as const,
		userId: "u",
		canEdit: true,
		connected: true,
		planner: true,
		hasContent: true,
	};
	let look = (value: ImplementationSnapshot, change = {}) =>
		buildLook(value, { ...context, ...change });
	let draft: PlanStateView = {
		state: "draft",
		reason: "Planning is writing the plan files",
		revision: 4,
		by: { kind: "planner" },
		at: "2026-12-01T10:00:00.000Z",
		seq: 1,
	};
	let ready: PlanStateView = { ...draft, state: "ready", reason: "Spec and tests are in" };

	it("holds Build plan while the plan is a draft, with its reason", () => {
		expect(look(snapshot({ planState: draft }))).toEqual({
			kind: "plan",
			blocked: "The plan is a draft: Planning is writing the plan files",
		});
		// The server's blocker in the snapshot reads the same.
		expect(look(snapshot({
			planState: draft,
			blockers: ["The plan is a draft: Planning is writing the plan files"],
		}))).toEqual({
			kind: "plan",
			blocked: "The plan is a draft: Planning is writing the plan files",
		});
	});

	it("builds a plan marked ready only at the revision it was marked on, as the server does", () => {
		expect(look(snapshot({ planState: ready }))).toEqual({ kind: "plan", blocked: undefined });
		// Marked at revision 3, and the document is at 4 since: a draft until it is checked again.
		let moved = { ...ready, revision: 3 };
		let blocked = "The plan changed after it was marked ready at revision 3; "
			+ "it is a draft until the Planner checks revision 4.";
		expect(look(snapshot({ planState: moved }))).toEqual({ kind: "plan", blocked });
		expect(look(snapshot({
			planState: { ...moved, changedSince: { readyRevision: 3, currentRevision: 4 } },
		}))).toEqual({ kind: "plan", blocked });
		expect(planStateBlocker(ready, 4)).toBeUndefined();
		expect(planStateBlocker(undefined, 4)).toBeUndefined();
	});

	it("names investigations before the draft, and the draft before accepted comments", () => {
		let held = snapshot({
			planState: draft,
			blockers: ["required investigations", "accepted comments awaiting plan changes"],
			buildInvestigations: [{ id: "evidence", brief: "Measure startup", reason: "Choose" }],
		});
		expect(look(held)).toMatchObject({ blocked: "Waiting on 1 investigation" });
		held.buildInvestigations = [];
		expect(look(held)).toMatchObject({
			blocked: "The plan is a draft: Planning is writing the plan files",
		});
	});

	it("withholds Retry and Build changes while the plan is a draft", () => {
		expect(look(snapshot({ build: build("failed"), planState: draft })))
			.toMatchObject({ kind: "stopped", retry: false });
		expect(look(snapshot({ build: build("failed"), planState: ready })))
			.toMatchObject({ kind: "stopped", retry: true });
		let stale = live({ outOfSync: true, changes: 2 });
		stale.planState = draft;
		expect(look(stale)).toMatchObject({
			kind: "stale",
			blocked: "The plan is a draft: Planning is writing the plan files",
		});
	});

	it("says why a press was refused when the plan turned draft meanwhile, then lets it build again once ready", () => {
		let refusal = "The plan is a draft: Converted to draft by @mona";
		expect(buildRefusalCopy(refusal)).toBe(refusal);
		let refused = { state: { stage: "failed", message: refusal } as const };
		expect(
			look(snapshot({ planState: { ...draft, reason: "Converted to draft by @mona" } }), refused),
		)
			.toEqual({ kind: "plan", blocked: refusal });
		expect(look(snapshot({ planState: ready }), refused)).toEqual({
			kind: "plan",
			blocked: undefined,
		});
		// Any other refusal still reads as a stopped build.
		expect(look(snapshot({ planState: ready }), { state: { stage: "failed", message: "Busy" } }))
			.toMatchObject({ kind: "stopped", tip: "Busy" });
	});

	it("waits for the plan to be marked ready instead of spinning on a one-click Build", () => {
		let held = snapshot({
			planState: draft,
			blockers: ["The plan is a draft: Planning is writing the plan files"],
			buildRequested: { by: "u", revision: 4 },
		});
		expect(firstBuildStep(held, { stage: "waiting" }, "u")).toEqual({ view: "waiting" });
		expect(look(held, { state: { stage: "waiting" } })).toEqual({
			kind: "plan",
			blocked: "The plan is a draft: Planning is writing the plan files",
		});
		// Marked ready: the waiting press starts the build.
		expect(
			firstBuildStep(snapshot({ planState: ready, buildRequested: { by: "u", revision: 4 } }), {
				stage: "waiting",
			}, "u"),
		).toEqual({ view: "working", next: "start" });
	});

	it("leaves a document whose plan state was never set as it was", () => {
		expect(look(snapshot())).toEqual({ kind: "plan", blocked: undefined });
		expect(look(snapshot({ build: build("failed") }))).toMatchObject({ retry: true });
	});
});
