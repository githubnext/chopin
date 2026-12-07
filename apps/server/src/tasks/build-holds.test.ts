import { describe, expect, test } from "bun:test";

import {
	answerBy,
	askOnce,
	askWithin,
	PlannerAsks,
	RequestWait,
} from "../harness/remote/attachments";
import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	BUILD_HOLD_MS,
	BUILD_HOLD_RETRY_MS,
	buildHolds,
	builtAfter,
	DRAFT_STOPPED,
	HOLD_ARCHIVED,
	HOLD_TIMED_OUT,
	KEPT_OTHERWISE,
} from "./build-holds";
import { NO_TASKS } from "./start-build";

import type { ChannelRecord } from "../storage/model";
import type { BuildHoldDeps } from "./build-holds";
import type { DraftedBuild, StartPlanBuildInput, StartPlanBuildResult } from "./start-build";

/** Lets every step already asked for run, without asking for another. */
async function settled() {
	for (let index = 0; index < 5; index++) await Bun.sleep(1);
}

const REPOSITORY = { id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" };

/**
 * A document with a stand-in Planner, pool and plan around the real hold store. `starts` records
 * each draft-and-build the holds started; `asks` each runner asked for after a restart.
 */
async function world() {
	let storage = new MemoryStorage();
	await storage.migrate();
	let { channelId, lease } = await userAndChannel(storage);
	let clock = { now: new Date("2026-03-01T10:00:00.000Z") };
	/** The monotonic clock a draft's silence is timed on, apart from the wall clock. */
	let mono = { now: 0 };
	let timers: Array<{ at: number; action: () => void; stopped: boolean }> = [];
	let state = {
		attached: false,
		writes: true as boolean | undefined,
		/** The Chopin logins signed in now, by id: an agent's requests ask under `login-1`. */
		logins: new Set(["login-1"]),
		/** Logins storage keeps signed in that this process hasn't opened yet, as after a restart. */
		unopened: new Set<string>(),
		archived: false,
		/** The document's build history, by id, in the order builds were asked for. */
		builds: [] as string[],
		/** The one-click request the plan keeps, as `requestBuild` sets it. */
		requested: undefined as string | undefined,
		busy: undefined as Promise<unknown> | undefined,
		answer: (_input: StartPlanBuildInput): StartPlanBuildResult => ({
			status: "drafting",
			planRevision: 4,
		}),
	};
	let starts: StartPlanBuildInput[] = [];
	/** Whether the history holds a build after `build` (any, without one). */
	let after = (build: string | undefined) =>
		state.builds.indexOf(build ?? "") < state.builds.length - 1;
	let asks: Array<{ channelId: string; userId: string }> = [];
	/** Runner requests given up, by document. */
	let withdrawn: string[] = [];
	let notices: string[] = [];
	/** Draft turns stopped, with why. */
	let stopped: string[] = [];
	let deps: BuildHoldDeps = {
		store: storage.buildHolds,
		lease: () => lease,
		now: () => clock.now,
		attached: async () => state.attached,
		ask: async (id, userId) => {
			asks.push({ channelId: id, userId });
		},
		writes: async () => state.writes,
		sessionLive: async sessionId =>
			state.unopened.has(sessionId) ? undefined : state.logins.has(sessionId),
		channel: async id =>
			({
				id,
				...(state.archived ? { archivedAt: new Date() } : {}),
			}) as unknown as ChannelRecord,
		start: async input => {
			starts.push(input);
			let answer = state.answer(input);
			if (answer.status === "drafting") {
				state.requested = input.user.id;
				input.drafting?.(`draft-${starts.length}`);
			}
			return answer;
		},
		built: async hold => after(hold.afterBuild),
		forget: async hold => {
			if (after(hold.afterBuild)) return "built";
			if (state.requested === hold.userId) state.requested = undefined;
			return "forgotten";
		},
		busy: () => state.busy,
		withdraw: async id => {
			withdrawn.push(id);
		},
		stopDraft: (_id, draftId, cause) => void stopped.push(`${draftId}: ${cause}`),
		notice: async (_id, text) => {
			notices.push(text);
		},
		changed: () => {},
		monotonic: () => mono.now,
		after: (ms, action) => {
			let timer = { at: clock.now.getTime() + ms, action, stopped: false };
			timers.push(timer);
			return () => {
				timer.stopped = true;
			};
		},
	};
	let holds = buildHolds(deps);
	/** Moves both clocks on by `ms` (the wall clock alone by `wall`), firing the timers due by then. */
	let pass = async (ms: number, wall = ms) => {
		clock.now = new Date(clock.now.getTime() + wall);
		mono.now += ms;
		for (let timer of timers.splice(0)) {
			if (timer.stopped) continue;
			if (timer.at <= clock.now.getTime()) timer.action();
			else timers.push(timer);
		}
		await settled();
	};
	let press = (id: string, userId = "U_ana", handle = "ana") =>
		holds.press({
			channelId,
			id,
			userId,
			handle,
			repository: REPOSITORY,
			planRevision: 4,
			...(state.builds.length ? { afterBuild: state.builds.at(-1)! } : {}),
		});
	/** The draft the last start began ends as `outcome`, as `startPlanBuild` tells it. */
	let draftEnds = async (outcome: DraftedBuild) => {
		let input = starts.at(-1)!;
		if (outcome.kind === "queued") {
			if (state.requested === input.user.id) {
				state.requested = undefined;
				state.builds.push(`build-${state.builds.length + 1}`);
			} else {
				outcome = { kind: "ended", reason: "it was cancelled" };
			}
		}
		input.settled!(outcome);
		await settled();
	};
	/** A new process over the same storage, as after a restart or hand-over. */
	let restart = () => {
		for (let timer of timers) timer.stopped = true;
		holds = buildHolds(deps);
		return holds;
	};
	return {
		storage,
		channelId,
		state,
		starts,
		asks,
		withdrawn,
		stopped,
		deps,
		notices,
		press,
		pass,
		settled,
		draftEnds,
		restart,
		get holds() {
			return holds;
		},
	};
}

describe("a Build plan press while the Planner sleeps", () => {
	test("is kept until the Planner runs, and a second press joins it instead of building again", async () => {
		let w = await world();
		let first = await w.press("press-1");
		let second = await w.press("press-2", "U_lee", "lee");
		await settled();
		expect(second.id).toBe("press-1");
		expect(first.expiresAt.getTime() - first.createdAt.getTime()).toBe(BUILD_HOLD_MS);
		expect(await w.holds.view(w.channelId)).toMatchObject({
			id: "press-1",
			by: "U_ana",
			state: "waiting",
		});
		expect(w.starts).toEqual([]);

		w.state.attached = true;
		await w.holds.run(w.channelId);
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(w.starts[0]).toMatchObject({ user: { id: "U_ana", login: "ana" }, retry: true });
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "drafting" });

		await w.draftEnds({ kind: "queued", build: {} as never });
		expect(w.state.builds).toHaveLength(1);
		expect((await w.holds.view(w.channelId))?.state).toBe("built");
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(w.notices).toEqual([]);
	});

	test("runs when its Planner attached before the press was kept", async () => {
		let w = await world();
		// The attach looked for a hold before this one was saved, and found none.
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		expect(w.starts).toHaveLength(1);
	});

	test("gives up an hour after the press when the Planner never runs, saying so", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		await w.pass(BUILD_HOLD_MS - 1);
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		await w.pass(1);
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual([`Build didn’t start: ${HOLD_TIMED_OUT}.`]);
		expect(await w.holds.view(w.channelId)).toMatchObject({
			state: "ended",
			ended: `Build didn’t start: ${HOLD_TIMED_OUT}.`,
		});
		// The next press starts a new hold.
		expect((await w.press("press-2")).id).toBe("press-2");
	});

	test("can be cancelled, saying who, and a draft already under way builds nothing", async () => {
		let w = await world();
		await w.press("press-1");
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(await w.holds.cancel(w.channelId, "lee")).toBe("cancelled");
		expect(w.notices).toEqual(["Build didn’t start: @lee cancelled it."]);
		// Nothing else asks for the Planner: its runner request goes too.
		expect(w.withdrawn).toEqual([w.channelId]);
		// The draft ends after the cancel: the line finds no request, so no build.
		await w.draftEnds({ kind: "queued", build: {} as never });
		expect(w.state.builds).toEqual([]);
		expect(w.notices).toHaveLength(1);
		expect(await w.holds.cancel(w.channelId, "lee")).toBe("none");
	});

	test("asks one runner again after a restart, and builds once the Planner attaches", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		let asked = w.asks.length;
		let holds = w.restart();
		await holds.resume();
		await settled();
		expect(w.asks.slice(asked)).toEqual([{ channelId: w.channelId, userId: "U_ana" }]);
		w.state.attached = true;
		await holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		await w.draftEnds({ kind: "queued", build: {} as never });
		expect(w.state.builds).toHaveLength(1);
	});

	test("isn't built twice when a restart came between queueing its build and letting it go", async () => {
		let w = await world();
		await w.press("press-1");
		w.state.attached = true;
		await settled();
		// The build was queued, then the process stopped before the hold went.
		w.state.builds.push("build-1");
		let holds = w.restart();
		await holds.resume();
		await settled();
		expect(w.starts).toHaveLength(1);
		expect((await w.holds.view(w.channelId))?.state).toBe("built");
		expect(w.notices).toEqual([]);
	});

	test("asks no runner after a restart for a press past its hour", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		let asked = w.asks.length;
		let holds = w.restart();
		await w.pass(BUILD_HOLD_MS);
		await holds.resume();
		await settled();
		expect(w.asks).toHaveLength(asked);
		expect((await holds.view(w.channelId))?.state).toBe("ended");
	});

	test("ends with why when its presser can no longer edit, and waits while that can't be read", async () => {
		let w = await world();
		w.state.attached = true;
		w.state.writes = undefined;
		await w.press("press-1");
		await settled();
		expect(w.starts).toEqual([]);
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		w.state.writes = false;
		await w.pass(60_000);
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual(["Build didn’t start: @ana can no longer edit this document."]);
	});

	test("ends with the reason a start was refused, and waits out a busy Planner", async () => {
		let w = await world();
		let turn = Promise.withResolvers<void>();
		w.state.busy = turn.promise;
		w.state.answer = () => ({ status: "refused", code: "graph-required" });
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		expect(w.starts.length).toBeGreaterThan(0);
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		expect(w.notices).toEqual([]);
		w.state.busy = undefined;
		w.state.answer = () => ({
			status: "refused",
			code: "not-ready",
			blockers: ["accepted comments awaiting plan changes"],
		});
		let before = w.starts.length;
		turn.resolve();
		await settled();
		expect(w.starts.length).toBe(before + 1);
		expect(w.notices).toEqual([
			"Build didn’t start: resolve accepted comments awaiting plan changes first.",
		]);
	});

	test("ends with why when its draft leaves nothing to build", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		await w.draftEnds({ kind: "ended", reason: NO_TASKS });
		expect(w.notices).toEqual([`Build didn’t start: ${NO_TASKS}.`]);
		expect(w.state.requested).toBeUndefined();
	});

	test("counts a build someone else started since the press as its own", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		w.state.builds.push("build-1");
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toEqual([]);
		expect((await w.holds.view(w.channelId))?.state).toBe("built");
		expect(w.notices).toEqual([]);
	});

	test("doesn't count a build from before the press, whatever its clock says", async () => {
		let w = await world();
		w.state.builds.push("build-1");
		await w.press("press-1");
		await settled();
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
	});

	test("builds the revision that was pressed, and ends when the document changed before it ran", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		w.state.answer = input =>
			input.planRevision === 4
				? { status: "refused", code: "revision-conflict", revision: 5 }
				: { status: "drafting", planRevision: 5 };
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts[0]?.planRevision).toBe(4);
		expect(w.notices).toEqual([
			"Build didn’t start: the document changed after Build plan was pressed. "
			+ "Select Build plan to build it as it is now.",
		]);
	});

	test("a press for a newer revision replaces the kept one, keeping the runner it asked for", async () => {
		let w = await world();
		await w.press("press-1");
		let newer = await w.holds.press({
			channelId: w.channelId,
			id: "press-2",
			userId: "U_lee",
			handle: "lee",
			repository: REPOSITORY,
			planRevision: 5,
		});
		await settled();
		expect(newer).toMatchObject({ id: "press-2", userId: "U_lee", planRevision: 5 });
		expect(w.notices).toEqual([
			"Build didn’t start: the document changed after it was pressed. "
			+ "@lee pressed Build plan again for it as it is now.",
		]);
		expect(w.withdrawn).toEqual([]);
		expect(await w.holds.view(w.channelId)).toMatchObject({ id: "press-2", state: "waiting" });
	});

	test("looks at the hour again after reading access, just before it drafts", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		w.state.attached = true;
		// Reading access takes the rest of the hour.
		w.deps.writes = async () => {
			await w.pass(BUILD_HOLD_MS);
			return true;
		};
		await w.holds.run(w.channelId);
		await settled();
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual([`Build didn’t start: ${HOLD_TIMED_OUT}.`]);
		expect(w.withdrawn).toEqual([w.channelId]);
	});

	test("doesn't queue a drafted build for a presser who lost access meanwhile", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		expect(await w.starts[0]!.mayQueue!()).toBe(true);
		w.state.writes = false;
		expect(await w.starts[0]!.mayQueue!()).toBe(false);
		await w.draftEnds({ kind: "not-allowed" });
		expect(w.state.builds).toEqual([]);
		expect(w.notices).toEqual(["Build didn’t start: @ana can no longer edit this document."]);
	});

	test("starts a drafted build once access whose read failed can be read", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		await w.draftEnds({ kind: "unchecked" });
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		// Its tasks are drafted now: the next look starts its build.
		w.state.answer = () => ({ status: "started", build: {} as never });
		await w.pass(60_000);
		expect(w.starts).toHaveLength(2);
		expect((await w.holds.view(w.channelId))?.state).toBe("built");
		expect(w.notices).toEqual([]);
	});

	test("a cancel that can't be saved fails, and the press stays", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		let end = w.storage.buildHolds.end;
		w.storage.buildHolds.end = async () => {
			throw new Error("storage went away");
		};
		await expect(w.holds.cancel(w.channelId, "lee")).rejects.toThrow("storage went away");
		w.storage.buildHolds.end = end;
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		expect(w.notices).toEqual([]);
		expect(await w.holds.cancel(w.channelId, "lee")).toBe("cancelled");
	});

	test("after a restart, asks for a runner only once its presser's access is read", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		let asked = w.asks.length;
		w.state.writes = undefined;
		let holds = w.restart();
		await holds.resume();
		await settled();
		expect(w.asks).toHaveLength(asked);
		w.state.writes = true;
		await w.pass(60_000);
		expect(w.asks.slice(asked)).toEqual([{ channelId: w.channelId, userId: "U_ana" }]);
	});

	test("after a restart, asks for no runner for a presser who can no longer edit", async () => {
		let w = await world();
		await w.press("press-1");
		await settled();
		let asked = w.asks.length;
		w.state.writes = false;
		let holds = w.restart();
		await holds.resume();
		await settled();
		expect(w.asks).toHaveLength(asked);
		expect(w.notices).toEqual(["Build didn’t start: @ana can no longer edit this document."]);
	});

	test("a press for an older revision joins the kept one of a newer revision", async () => {
		let w = await world();
		await w.press("press-1");
		let older = await w.holds.press({
			channelId: w.channelId,
			id: "press-2",
			userId: "U_lee",
			handle: "lee",
			repository: REPOSITORY,
			planRevision: 3,
		});
		await settled();
		expect(older).toMatchObject({ id: "press-1", planRevision: 4 });
		expect(w.notices).toEqual([]);
	});

	test("ends when its presser's access is refused just before tasks already drafted start", async () => {
		let w = await world();
		w.state.attached = true;
		w.state.answer = () => ({ status: "refused", code: "build-not-allowed" });
		await w.press("press-1");
		await settled();
		expect(w.starts[0]?.mayQueue).toBeDefined();
		expect(w.notices).toEqual(["Build didn’t start: @ana can no longer edit this document."]);
	});

	test("waits and tries again when that check can't be read, then builds", async () => {
		let w = await world();
		w.state.attached = true;
		w.state.answer = () => ({ status: "refused", code: "build-access-unchecked" });
		await w.press("press-1");
		await settled();
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		w.state.answer = () => ({ status: "started", build: {} as never });
		await w.pass(60_000);
		expect(w.starts).toHaveLength(2);
		expect((await w.holds.view(w.channelId))?.state).toBe("built");
	});

	test("keeps its hour, and asks again, when asking for a runner fails", async () => {
		let w = await world();
		let fail = true;
		let ask = w.deps.ask;
		w.deps.ask = async (id, userId) => {
			if (fail) throw new Error("the pool is out of reach");
			return ask(id, userId);
		};
		await w.press("press-1");
		await settled();
		expect(w.asks).toEqual([]);
		fail = false;
		await w.pass(60_000);
		expect(w.asks).toEqual([{ channelId: w.channelId, userId: "U_ana" }]);
		fail = true;
		await w.pass(BUILD_HOLD_MS);
		expect(w.notices).toEqual([`Build didn’t start: ${HOLD_TIMED_OUT}.`]);
	});
});

describe("a Build plan press at its edges", () => {
	test("waits out its hour when its Planner left just as it started, then ends saying so", async () => {
		let w = await world();
		w.state.attached = true;
		w.state.answer = () => ({ status: "refused", code: "planner-not-attached", planRevision: 4 });
		await w.press("press-1");
		await settled();
		expect(w.starts).toHaveLength(1);
		expect((await w.holds.view(w.channelId))?.state).toBe("waiting");
		w.state.attached = false;
		await w.pass(BUILD_HOLD_MS);
		expect(await w.holds.view(w.channelId)).toMatchObject({
			state: "ended",
			ended: `Build didn’t start: ${HOLD_TIMED_OUT}.`,
		});
	});

	test("tells its document's people once a press is kept", async () => {
		let w = await world();
		let changed: string[] = [];
		w.deps.changed = id => void changed.push(id);
		await w.press("press-1");
		expect(changed).toContain(w.channelId);
	});

	test("a cancel finds nothing with nothing kept, and answers built once the press's build was queued", async () => {
		let w = await world();
		expect(await w.holds.cancel(w.channelId, "ana")).toBe("none");
		await w.press("press-1");
		await settled();
		w.state.builds.push("build-1");
		expect(await w.holds.cancel(w.channelId, "ana")).toBe("built");
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "built" });
		expect(w.notices).toEqual([]);
		// Once it has ended, there is nothing left to cancel.
		expect(await w.holds.cancel(w.channelId, "ana")).toBe("none");
	});

	test("ends saying the document was archived when its start finds it so", async () => {
		let w = await world();
		w.state.attached = true;
		w.state.answer = () => ({ status: "refused", code: "document-archived" });
		await w.press("press-1");
		await settled();
		expect(w.notices).toEqual([`Build didn’t start: ${HOLD_ARCHIVED}.`]);
	});
});

describe("admitting a Build plan press while the Planner sleeps", () => {
	/** A press of revision 4, as the page read the document. */
	let press = (w: Awaited<ReturnType<typeof world>>) => ({
		channelId: w.channelId,
		id: "press-1",
		userId: "U_ana",
		handle: "ana",
		repository: REPOSITORY,
		planRevision: 4,
	});

	test("refuses a press the page made from a read before an edit, asking for nothing", async () => {
		let w = await world();
		let asked = 0;
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => 5,
			ask: async () => void asked++,
			refusal: async () => undefined,
		});
		expect(admitted).toEqual({ kind: "stale" });
		expect(asked).toBe(0);
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});

	test("refuses a press nothing would start with its session's reason, keeping nothing", async () => {
		let w = await world();
		let refusal = { reason: "no-machine" as const, message: "No machine for this session yet." };
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => 4,
			ask: async () => {},
			refusal: async () => refusal,
		});
		expect(admitted).toEqual({ kind: "refused", refusal });
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});

	test("keeps a press while asking for its Planner still waits on a Planner coming back after a restart", async () => {
		let w = await world();
		let asks = new PlannerAsks();
		// The document's Planner is coming back in a long hand-over window, which the ask waits out.
		let back = Promise.withResolvers<boolean>();
		let returning = {
			attached: () => false,
			reconnecting: () => true,
			resumed: () => back.promise,
		};
		try {
			let admitted = w.holds.admit({
				press: press(w),
				current: () => 4,
				// As the press asks: within a Planner request's bound (here 100 ms).
				ask: async () =>
					void await askWithin(
						signal =>
							asks.ask(
								w.channelId,
								() => askOnce(returning, w.channelId, async () => {}, async () => false),
								signal,
							),
						answerBy(performance.now(), 100),
					),
				refusal: async () => ({ reason: "reconnecting", message: "Reconnecting." }),
			});
			let answered = await Promise.race([admitted, Bun.sleep(1_000).then(() => "still asking")]);
			expect(answered).toMatchObject({ kind: "held", held: { id: "press-1", state: "waiting" } });
		} finally {
			back.resolve(false);
		}
	});

	test("keeps a press whose ask ran out without waiting on the lookups that would say why, even once a link attached", async () => {
		let w = await world();
		let asks = new PlannerAsks();
		let back = Promise.withResolvers<boolean>();
		let returning = {
			attached: () => false,
			reconnecting: () => true,
			resumed: () => back.promise,
		};
		try {
			let wait = new RequestWait();
			let admitted = w.holds.admit({
				press: press(w),
				current: () => 4,
				ask: () =>
					wait.asking(
						signal =>
							asks.ask(
								w.channelId,
								() => askOnce(returning, w.channelId, async () => {}, async () => false),
								signal,
							),
						answerBy(performance.now(), 100),
					),
				// A link attached while the ask still waits on storage, and the lookups that would confirm it,
				// or word why the session isn't there, hang.
				refusal: () =>
					wait.refusal(
						{ attached: () => true, unavailable: () => undefined },
						w.channelId,
						() => new Promise<never>(() => {}),
					),
			});
			let answered = await Promise.race([admitted, Bun.sleep(1_000).then(() => "still asking")]);
			expect(answered).toMatchObject({ kind: "held", held: { id: "press-1", state: "waiting" } });
		} finally {
			back.resolve(false);
		}
	});

	test("keeps the revision the presser saw when an edit lands while it is admitted", async () => {
		let w = await world();
		let revision = 4;
		w.state.answer = input =>
			input.planRevision === revision
				? { status: "drafting", planRevision: revision }
				: { status: "refused", code: "revision-conflict", revision };
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => revision,
			// Someone edits the document while the press asks for its runner.
			ask: async () => void revision++,
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
		});
		expect(admitted).toMatchObject({ kind: "held", held: { id: "press-1", state: "waiting" } });
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts.map(input => input.planRevision)).toEqual([4]);
		expect(w.notices).toEqual([
			"Build didn’t start: the document changed after Build plan was pressed. "
			+ "Select Build plan to build it as it is now.",
		]);
	});

	test("counts the build it leads to from the press, on the database's clock, however long it is kept", async () => {
		let w = await world();
		// This process's clock runs ten minutes behind the database's.
		let database = new Date(Date.now() + 10 * 60_000);
		w.deps.storedNow = async () => database;
		w.state.logins.add("press-login");
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => 4,
			ask: async () => {},
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
			sessionId: "press-login",
		});
		expect(admitted).toMatchObject({ kind: "held" });
		// The Planner attaches long after.
		await w.pass(30 * 60_000);
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(w.starts[0]?.asked).toEqual(database);
		expect(w.starts[0]).toMatchObject({ retry: true });
	});

	/**
	 * A world whose presser's sign-outs everywhere are kept as times on the database's clock, as
	 * `signedOutSince` compares them with a press's time; and a press admitted at `pressed`.
	 */
	async function timedPress(pressed: Date) {
		let w = await world();
		let signedOutAt = new Map<string, Date>();
		w.deps.signedOutEverywhere = async (userId, asked) => {
			let at = signedOutAt.get(userId);
			return at !== undefined && (asked === undefined || asked.getTime() <= at.getTime());
		};
		w.deps.storedNow = async () => pressed;
		w.state.logins.add("press-login");
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => 4,
			ask: async () => {},
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
			sessionId: "press-login",
		});
		expect(admitted).toMatchObject({ kind: "held" });
		return { w, signedOutAt };
	}

	test("builds nothing for a press whose presser was signed out everywhere after pressing, and says so in Chat", async () => {
		let pressed = new Date("2026-03-01T10:00:00.000Z");
		let { w, signedOutAt } = await timedPress(pressed);
		signedOutAt.set("U_ana", new Date(pressed.getTime() + 60_000));
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
		expect(await w.holds.view(w.channelId)).toMatchObject({
			state: "ended",
			ended: "This build didn't start because you signed out everywhere after pressing Build. "
				+ "Press Build again to start it.",
		});
	});

	test("queues nothing for a press whose presser is signed out everywhere after pressing, while its tasks draft", async () => {
		let pressed = new Date("2026-03-01T10:00:00.000Z");
		let { w, signedOutAt } = await timedPress(pressed);
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(await w.starts[0]!.mayQueue!()).toBe(true);
		signedOutAt.set("U_ana", new Date(pressed.getTime() + 60_000));
		expect(await w.starts[0]!.mayQueue!()).toBe(false);
	});

	test("builds a press made after its presser was signed out everywhere", async () => {
		let pressed = new Date("2026-03-01T10:00:00.000Z");
		let { w, signedOutAt } = await timedPress(pressed);
		signedOutAt.set("U_ana", new Date(pressed.getTime() - 60_000));
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(w.starts[0]?.asked).toEqual(pressed);
		expect(w.notices).toEqual([]);
	});

	test("counts a press from when it was made, read before its sign-in was checked, not from when it was kept", async () => {
		let w = await world();
		let signedOutAt = new Map<string, Date>();
		w.deps.signedOutEverywhere = async (userId, asked) => {
			let at = signedOutAt.get(userId);
			return at !== undefined && (asked === undefined || asked.getTime() <= at.getTime());
		};
		let pressedTime = new Date("2026-03-01T10:00:00.000Z");
		let database = pressedTime;
		w.deps.storedNow = async () => database;
		w.state.logins.add("press-login");
		// Read as the press is made, before its sign-in is checked.
		let pressed = await w.holds.pressedAt("U_ana");
		expect(pressed.asked).toBe(pressedTime.toISOString());
		// A sign-out everywhere lands half a minute later, and the press is kept a minute after it was
		// made: it counts from the press, so it is ended, not built.
		signedOutAt.set("U_ana", new Date(pressedTime.getTime() + 30_000));
		database = new Date(pressedTime.getTime() + 60_000);
		let admitted = await w.holds.admit({
			press: { ...press(w), options: { retry: true, ...pressed } },
			current: () => 4,
			ask: async () => {},
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
			sessionId: "press-login",
		});
		expect(admitted).toMatchObject({ kind: "held" });
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
	});

	test("builds nothing for a press kept with no time of its own once its presser was signed out everywhere, even across a restart", async () => {
		let w = await world();
		let signedOut = new Set<string>();
		w.deps.signedOutEverywhere = async userId => signedOut.has(userId);
		// Kept as an earlier release kept a press: with no time of its own.
		await w.press("press-1");
		signedOut.add("U_ana");
		let holds = w.restart();
		w.state.attached = true;
		await holds.run(w.channelId);
		expect(w.starts).toEqual([]);
		expect(w.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
	});

	test("queues nothing for a press kept with no time of its own whose presser is signed out everywhere while its tasks draft", async () => {
		let w = await world();
		let signedOut = new Set<string>();
		w.deps.signedOutEverywhere = async userId => signedOut.has(userId);
		await w.press("press-1");
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(await w.starts[0]!.mayQueue!()).toBe(true);
		// Signed out everywhere while its tasks draft: the draft's build isn't queued for it.
		signedOut.add("U_ana");
		expect(await w.starts[0]!.mayQueue!()).toBe(false);
	});

	test("builds a press kept with no time of its own for a presser never signed out everywhere", async () => {
		let w = await world();
		w.deps.signedOutEverywhere = async () => false;
		await w.press("press-1");
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect(w.starts[0]?.asked).toBeUndefined();
	});

	test("carries its presser's sign-out generation, read as the press is stamped, to the build it leads to", async () => {
		let w = await world();
		let generations = 3;
		w.deps.signOutGeneration = async () => generations;
		w.state.logins.add("press-login");
		expect(
			await w.holds.admit({
				press: press(w),
				current: () => 4,
				ask: async () => {},
				refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
				sessionId: "press-login",
			}),
		).toMatchObject({ kind: "held" });
		// Signed out everywhere later: the build still carries the generation of the press.
		generations = 5;
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts[0]?.signOutGeneration).toBe(3);
	});

	test("keeps nothing for a press whose presser's sign-in ended before it was kept", async () => {
		let w = await world();
		let admitted = await w.holds.admit({
			press: press(w),
			current: () => 4,
			// Signed out while the press asks for its runner.
			ask: async () => void w.state.logins.delete("press-login"),
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
			sessionId: "press-login",
		});
		expect(admitted).toEqual({ kind: "signed-out" });
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});
});

/** What an agent's request reads of the document (its revision) and of its session. */
function around(revision: () => number, reason = "still-starting" as const) {
	return {
		read: async () => ({ revision: revision() }),
		refusal: async () => ({ reason, message: "Not yet." }),
	};
}

/** The starter's answer while the session isn't running, for revision 4. */
function notAttached(): StartPlanBuildResult {
	return { status: "refused", code: "planner-not-attached", planRevision: 4 };
}

describe("an agent's build request while the Planner sleeps", () => {
	let request = (w: Awaited<ReturnType<typeof world>>, key?: string) => ({
		channel: { id: w.channelId } as unknown as ChannelRecord,
		repository: REPOSITORY,
		user: { id: "U_ana", login: "ana" },
		...(key ? { idempotencyKey: key } : {}),
		// The Chopin login the agent's call was made under.
		session: { session: { id: "login-1" } } as never,
	});

	test("is kept and answered held, like a click, and asking again starts nothing", async () => {
		let w = await world();
		w.state.answer = notAttached;
		let first = await w.holds.startOrKeep(request(w, "key-1"), around(() => 4));
		expect(first).toMatchObject({ status: "held", held: { state: "waiting" } });
		let id = first.status === "held" ? first.held.id : "";
		// Its id is the server's own, never a caller's key, which another caller could send too.
		expect(id).not.toBe("key-1");
		let again = await w.holds.startOrKeep(request(w, "key-2"), around(() => 4));
		expect(again).toMatchObject({ status: "held", held: { id } });
		expect(w.starts).toHaveLength(1);
	});

	test("runs with what its request asked for, a strict decisions gate and its key included", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(
			{ ...request(w, "key-1"), requireSettledDecisions: true },
			around(() => 4),
		);
		w.state.answer = () => ({ status: "refused", code: "open-decisions" });
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts[1]).toMatchObject({
			requireSettledDecisions: true,
			idempotencyKey: "key-1",
			retry: false,
			planRevision: 4,
		});
		// A decision opened while it waited: it ends, saying why, and builds nothing.
		expect((await w.holds.view(w.channelId))?.state).toBe("ended");
		expect(w.notices).toHaveLength(1);
	});

	test("isn't kept for a caller with no Chopin sign-in, and starts nothing once its caller signs out", async () => {
		let w = await world();
		w.state.answer = notAttached;
		w.state.logins.delete("login-1");
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual(notAttached());
		expect(await w.holds.view(w.channelId)).toBeUndefined();
		w.state.logins.add("login-1");
		await w.holds.startOrKeep(request(w), around(() => 4));
		await settled();
		w.state.logins.delete("login-1");
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(2);
		expect(w.notices).toEqual([
			"Build didn’t start: @ana signed out of Chopin, so nothing new starts for them. "
			+ "They can sign in again and ask again.",
		]);
	});

	test("waits while its caller's login can't be told about, as after a restart that hasn't opened it, and starts once it can", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		await settled();
		let next = w.restart();
		w.state.unopened.add("login-1");
		w.state.attached = true;
		w.state.answer = () => ({ status: "drafting", planRevision: 4 });
		await next.run(w.channelId);
		expect(w.starts).toHaveLength(1);
		expect((await next.view(w.channelId))?.state).toBe("waiting");
		expect(w.notices).toEqual([]);
		// Its login opens: the hold's own retry starts it.
		w.state.unopened.delete("login-1");
		await w.pass(BUILD_HOLD_RETRY_MS);
		expect(w.starts).toHaveLength(2);
		expect(w.notices).toEqual([]);
	});

	test("refuses a request on other terms than the kept one of its revision, rather than claim it", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		let strict = await w.holds.startOrKeep(
			{ ...request(w), requireSettledDecisions: true },
			around(() => 4),
		);
		expect(strict).toEqual({
			status: "refused",
			code: "implementation-active",
			message: KEPT_OTHERWISE,
		});
		expect(await w.holds.startOrKeep({ ...request(w), retry: true }, around(() => 4)))
			.toMatchObject({ status: "refused", code: "implementation-active" });
		expect(w.starts).toHaveLength(1);
		// The same terms, another key: the kept one answers it.
		expect(await w.holds.startOrKeep(request(w, "other-key"), around(() => 4)))
			.toMatchObject({ status: "held" });
	});

	test("reads its caller's sign-in again after the final access read, as the App can still answer", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		await settled();
		w.state.answer = () => ({ status: "drafting", planRevision: 4 });
		w.state.attached = true;
		await w.holds.run(w.channelId);
		let check = w.starts.at(-1)!.mayQueue!;
		expect(await check()).toBe(true);
		// The caller signs out while the final access read is under way; that read still says yes.
		w.deps.writes = async () => {
			w.state.logins.delete("login-1");
			return true;
		};
		expect(await check()).toBe(false);
	});

	test("isn't brought back by a sign-in after its caller signed out everywhere", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		await settled();
		// Signed out everywhere a minute after it was kept, then signed in again: another login.
		await w.pass(60_000);
		w.state.logins.delete("login-1");
		await w.pass(60_000);
		w.state.logins.add("login-2");
		w.state.attached = true;
		let before = w.starts.length;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(before);
		expect(w.notices).toEqual([
			"Build didn’t start: @ana signed out of Chopin, so nothing new starts for them. "
			+ "They can sign in again and ask again.",
		]);
	});

	test("is kept with the time it was asked for, and builds nothing once its person was signed out everywhere after that, though a new sign-in is live", async () => {
		let w = await world();
		w.state.answer = notAttached;
		let asked = new Date("2026-03-01T09:59:00.000Z");
		let signedOutAt = new Map<string, Date>();
		w.deps.signedOutEverywhere = async (userId, since) => {
			let at = signedOutAt.get(userId);
			return at !== undefined && (since === undefined || since.getTime() <= at.getTime());
		};
		// Kept a minute after it was asked for, on the database's clock.
		w.deps.storedNow = async () => new Date(asked.getTime() + 60_000);
		await w.holds.startOrKeep({ ...request(w), asked }, around(() => 4));
		await settled();
		// Its person was signed out everywhere just after it was asked for; its login is still live.
		signedOutAt.set("U_ana", new Date(asked.getTime() + 1_000));
		w.state.attached = true;
		let before = w.starts.length;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(before);
		expect(w.notices).toEqual([
			"Build didn’t start: @ana signed out of Chopin, so nothing new starts for them. "
			+ "They can sign in again and ask again.",
		]);
	});

	test("builds from the time it was asked for, not the time it was kept", async () => {
		let w = await world();
		w.state.answer = notAttached;
		let asked = new Date("2026-03-01T09:59:00.000Z");
		w.deps.storedNow = async () => new Date(asked.getTime() + 60_000);
		await w.holds.startOrKeep({ ...request(w), asked }, around(() => 4));
		await settled();
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect(w.starts.at(-1)?.asked).toEqual(asked);
	});

	test("isn't kept when its caller signs out everywhere and back in while it is admitted", async () => {
		let w = await world();
		w.state.answer = notAttached;
		let start = w.deps.start;
		w.deps.start = async input => {
			// Half a minute in, a sign-out everywhere; then a new sign-in; then the answer.
			await w.pass(30_000);
			w.state.logins.delete("login-1");
			w.state.logins.add("login-2");
			await w.pass(30_000);
			return start(input);
		};
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual(notAttached());
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});

	test("refuses the second of two requests on different terms that arrive together", async () => {
		let w = await world();
		w.state.answer = notAttached;
		let start = w.deps.start;
		// Both pass the first look before either is kept.
		w.deps.start = async input => {
			await Bun.sleep(5);
			return start(input);
		};
		let [lenient, strict] = await Promise.all([
			w.holds.startOrKeep(request(w), around(() => 4)),
			w.holds.startOrKeep({ ...request(w), requireSettledDecisions: true }, around(() => 4)),
		]);
		expect(lenient).toMatchObject({ status: "held" });
		expect(strict).toEqual({
			status: "refused",
			code: "implementation-active",
			message: KEPT_OTHERWISE,
		});
	});

	test("ends once its login is signed out by another process, whatever that process's clock says", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		await settled();
		// A process whose clock runs an hour behind signs the login out; the caller signs in anew.
		w.state.logins.delete("login-1");
		w.state.logins.add("login-2");
		w.state.attached = true;
		let before = w.starts.length;
		await w.holds.run(w.channelId);
		expect(w.starts).toHaveLength(before);
		expect(w.notices).toEqual([
			"Build didn’t start: @ana signed out of Chopin, so nothing new starts for them. "
			+ "They can sign in again and ask again.",
		]);
	});

	test("runs while the login it was asked under stays signed in", async () => {
		let w = await world();
		w.state.answer = notAttached;
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toMatchObject({
			status: "held",
		});
		await settled();
		w.state.answer = () => ({ status: "drafting", planRevision: 4 });
		w.state.attached = true;
		await w.holds.run(w.channelId);
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
	});

	test("answers a request for a newer revision by starting it, not with the kept older one", async () => {
		let w = await world();
		w.state.answer = notAttached;
		await w.holds.startOrKeep(request(w), around(() => 4));
		w.state.answer = () => ({ status: "refused", code: "planner-not-attached", planRevision: 5 });
		let newer = await w.holds.startOrKeep({ ...request(w), planRevision: 5 }, around(() => 5));
		expect(w.starts).toHaveLength(2);
		expect(newer).toMatchObject({ status: "held" });
		expect(w.notices).toEqual([
			"Build didn’t start: the document changed after it was pressed. "
			+ "@ana pressed Build plan again for it as it is now.",
		]);
	});

	test("passes anything else on, and refuses one nothing would start with its own words", async () => {
		let w = await world();
		w.state.answer = () => ({ status: "refused", code: "graph-required", planRevision: 4 });
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual({
			status: "refused",
			code: "graph-required",
			planRevision: 4,
		});
		w.state.answer = notAttached;
		expect(await w.holds.startOrKeep(request(w), around(() => 4, "no-machine" as never)))
			.toEqual(notAttached());
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});

	test("says the document changed when it did while the request waited to start", async () => {
		let w = await world();
		w.state.answer = notAttached;
		expect(await w.holds.startOrKeep(request(w), around(() => 5))).toEqual({
			status: "refused",
			code: "revision-conflict",
			revision: 5,
		});
		expect(await w.holds.view(w.channelId)).toBeUndefined();
	});
});

describe("an agent's build request that drafts at once", () => {
	let silent =
		"Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. "
		+ "Select Build plan to try again.";
	let request = (w: Awaited<ReturnType<typeof world>>, session = "login-1") => ({
		channel: { id: w.channelId } as unknown as ChannelRecord,
		repository: REPOSITORY,
		user: { id: "U_ana", login: "ana" },
		session: { session: { id: session } } as never,
	});

	test("is followed as drafting, and ends at 10 minutes without output, saying so, its draft stopped", async () => {
		let w = await world();
		w.state.attached = true;
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual({
			status: "drafting",
			planRevision: 4,
		});
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "drafting" });
		await w.pass(10 * 60_000 - 1);
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
		await w.pass(1);
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "ended", ended: silent });
		expect(w.notices).toEqual([silent]);
		expect(w.stopped).toEqual([`draft-1: ${DRAFT_STOPPED}`]);
		// Its late end builds nothing, and asking again drafts afresh.
		await w.draftEnds({ kind: "queued", build: {} as never });
		expect(w.state.builds).toEqual([]);
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual({
			status: "drafting",
			planRevision: 4,
		});
		expect(w.starts).toHaveLength(2);
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "drafting" });
	});

	test("queues nothing for a followed request once its person is signed out everywhere after it was asked for, though its login is live", async () => {
		let w = await world();
		w.state.attached = true;
		let asked = new Date("2026-03-01T09:59:00.000Z");
		let signedOutAt = new Map<string, Date>();
		w.deps.signedOutEverywhere = async (userId, since) => {
			let at = signedOutAt.get(userId);
			return at !== undefined && (since === undefined || since.getTime() <= at.getTime());
		};
		expect(await w.holds.startOrKeep({ ...request(w), asked }, around(() => 4))).toMatchObject({
			status: "drafting",
		});
		expect(await w.starts.at(-1)!.mayQueue!()).toBe(true);
		signedOutAt.set("U_ana", new Date(asked.getTime() + 1_000));
		expect(await w.starts.at(-1)!.mayQueue!()).toBe(false);
	});

	test("reads as built once its build is queued, even when that comes before it is followed", async () => {
		for (let early of [false, true]) {
			let w = await world();
			w.state.attached = true;
			if (early) {
				let start = w.deps.start;
				w.deps.start = async input => {
					let answer = await start(input);
					await w.draftEnds({ kind: "queued", build: {} as never });
					return answer;
				};
			}
			await w.holds.startOrKeep(request(w), around(() => 4));
			if (!early) await w.draftEnds({ kind: "queued", build: {} as never });
			await w.settled();
			expect({ early, held: await w.holds.view(w.channelId) }).toMatchObject({
				early,
				held: { state: "built" },
			});
			expect(w.notices).toEqual([]);
		}
	});

	test("ends with the reason its draft gave when it builds nothing", async () => {
		let w = await world();
		w.state.attached = true;
		await w.holds.startOrKeep(request(w), around(() => 4));
		await w.draftEnds({ kind: "ended", reason: "resolve accepted comments first" });
		expect(await w.holds.view(w.channelId)).toMatchObject({
			state: "ended",
			ended: "Build didn’t start: resolve accepted comments first.",
		});
		expect(w.notices).toEqual(["Build didn’t start: resolve accepted comments first."]);
	});

	test("isn't followed when its caller signs out while it starts, and how its build ended is still said", async () => {
		let w = await world();
		w.state.attached = true;
		let start = w.deps.start;
		w.deps.start = async input => {
			w.state.logins.delete("login-1");
			return start(input);
		};
		expect(await w.holds.startOrKeep(request(w), around(() => 4))).toEqual({
			status: "drafting",
			planRevision: 4,
		});
		expect(await w.holds.view(w.channelId)).toBeUndefined();
		await w.draftEnds({ kind: "ended", reason: "resolve accepted comments first" });
		expect(w.notices).toEqual(["Build didn’t start: resolve accepted comments first."]);
	});

	test("isn't followed for a caller signed out of Chopin, whose start goes on as it did", async () => {
		let w = await world();
		w.state.attached = true;
		await w.holds.startOrKeep(request(w, "login-gone"), around(() => 4));
		expect(await w.holds.view(w.channelId)).toBeUndefined();
		expect(w.starts[0]!.settled).toBeUndefined();
	});
});

describe("a kept request's draft that stops answering", () => {
	let silent =
		"Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. "
		+ "Select Build plan to try again.";

	test("goes on while its turn says anything, however slowly", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
		await w.pass(9 * 60_000);
		w.holds.heard(w.channelId);
		await w.pass(6 * 60_000);
		// 15 minutes in, 6 since it last said something: still drafting.
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
		expect(w.notices).toEqual([]);
		expect(w.stopped).toEqual([]);
	});

	test("ends after 10 minutes without output, saying so, and its turn ending later builds nothing", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		await w.pass(10 * 60_000 - 1);
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
		await w.pass(1);
		expect(await w.holds.view(w.channelId)).toMatchObject({ state: "ended", ended: silent });
		expect(w.notices).toEqual([silent]);
		// Its own silent draft's turn is stopped too, saying why.
		expect(w.stopped).toEqual([`draft-1: ${DRAFT_STOPPED}`]);
		await w.draftEnds({ kind: "queued", build: {} as never });
		expect(w.state.builds).toEqual([]);
	});

	test("times silence on the monotonic clock: the wall clock jumping ahead cuts nothing", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		await w.pass(60_000, 3 * 60 * 60_000);
		expect((await w.holds.view(w.channelId))?.state).toBe("drafting");
	});

	test("is timed again after a restart from the hold's record, while its Planner's turn goes on", async () => {
		let w = await world();
		w.state.attached = true;
		await w.press("press-1");
		await settled();
		expect((await w.storage.buildHolds.get(w.channelId))?.draftedAt).toBeDefined();
		// After a restart the draft turn the earlier process started keeps its Planner busy.
		let turn = Promise.withResolvers<void>();
		w.state.busy = turn.promise;
		w.state.answer = () => ({ status: "refused", code: "graph-required" });
		let holds = w.restart();
		await holds.resume();
		await settled();
		await w.pass(10 * 60_000);
		expect(await holds.view(w.channelId)).toMatchObject({ state: "ended", ended: silent });
		turn.resolve();
	});
});

describe("a build after the press", () => {
	test("is any build after the document's last one when it was pressed, by order alone", () => {
		let builds = [{ id: "a" }, { id: "b" }];
		expect(builtAfter([], undefined)).toBe(false);
		expect(builtAfter(builds, undefined)).toBe(true);
		expect(builtAfter(builds, "b")).toBe(false);
		expect(builtAfter(builds, "a")).toBe(true);
		// Its build left the history to make room: whatever is there now came after it.
		expect(builtAfter(builds, "gone")).toBe(true);
	});
});
