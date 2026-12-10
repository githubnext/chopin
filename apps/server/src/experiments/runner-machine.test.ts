import { describe, expect, test } from "bun:test";
import {
	admits,
	adoptable,
	awaitsConnection,
	builderDue,
	builderOf,
	builds,
	closingAt,
	holds,
	keepsTurns,
	live,
	nothingStarted,
	plannerUnsaved,
	POOL_BUILDER_LIFE_MS,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_RELEASE_MS,
	POOL_RUNNER_SAVE_WAIT_MS,
	POOL_RUNNER_START_DEADLINE_MS,
	releaseMsFor,
	restore,
	RUN_COPY,
	runnerDocument,
	runnerLease,
	runnerReleaseTime,
	spare,
	spareRunner,
	step,
	turnHeldAt,
} from "./runner-machine";

import type { CloseWhy, RunnerEffect, RunnerEvent, RunnerState } from "./runner-machine";

const LEASE = { type: "lease", key: "document:d", document: "d", userId: "u" } as const;
/** Longer than any of a runner's timers: what holds for a week holds however long. */
const WEEK = 7 * 24 * 60 * 60_000;

/** Feed events in turn, each at its time: the state after, and every effect in order. */
function run(
	events: Array<[number, RunnerEvent]>,
	from: RunnerState = spareRunner(true),
	releaseMs?: number,
) {
	let state = from;
	let effects: RunnerEffect["type"][] = [];
	for (let [now, event] of events) {
		let next = step(state, event, now, releaseMs);
		state = next.state;
		effects.push(...next.effects.map(effect => effect.type));
	}
	return { state, effects };
}

/** Its spend carried out: its credentials revoked, then the spend written to storage. */
function spendDone(state: RunnerState, now = 0) {
	let revoked = step(state, { type: "effect-done", effect: "revoke-credentials", ok: true }, now);
	return step(revoked.state, { type: "effect-done", effect: "persist-spend", ok: true }, now);
}

/** The types of what a runner owes, in order. */
function owed(state: RunnerState) {
	return state.pending.map(effect => effect.type);
}

/** A runner leased for a Planner that attached at 0 and ran one turn, ended at 10 and not yet saved. */
function turned(): Array<[number, RunnerEvent]> {
	return [
		[0, { ...LEASE, kind: "planner" }],
		[0, { type: "planner-attached", saved: true }],
		[5, { type: "turn-started" }],
		[10, { type: "turn-ended" }],
	];
}

describe("a pool runner", () => {
	test("may be waited for while nothing of its document has started there, and its start deadline doesn't run while its machine is away", () => {
		let leased = run([[0, { ...LEASE, kind: "planner" }]]).state;
		expect(nothingStarted(leased)).toBe(true);
		expect(nothingStarted(run([[1, { type: "planner-attached", saved: true }]], leased).state))
			.toBe(false);
		let build = run([[0, { ...LEASE, kind: "run" }], [1, { type: "run-started" }]]).state;
		expect(nothingStarted(build)).toBe(false);
		expect(nothingStarted(restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: false,
		}, 10))).toBe(false);
		// Away as its start deadline passes, it misses nothing; once back and still not started, it does.
		let deadline = POOL_RUNNER_START_DEADLINE_MS;
		let away = run([
			[deadline - 30_000, { type: "disconnected" }],
			[deadline + 30_000, { type: "tick" }],
		], leased).state;
		expect(away).toMatchObject({ vm: "open", planner: "starting", connected: false });
		let back = run([
			[deadline + 40_000, { type: "connected" }],
			[deadline + 50_000, { type: "tick" }],
		], away);
		expect(back.state).toMatchObject({ vm: "closing", closeWhy: "start-deadline" });
	});

	test("is waited for once its connector said goodbye as its machine's last connection ended, while no build or investigation is there: never a silent connection, nor once gone", () => {
		let attached = run([
			[0, { ...LEASE, kind: "planner" }],
			[1, { type: "planner-attached", saved: true }],
		]).state;
		// Connected, it is its machine's: nothing is waited for.
		expect(awaitsConnection(attached, true)).toBe(false);
		let away = run([[2, { type: "disconnected" }]], attached).state;
		expect(awaitsConnection(away, true)).toBe(true);
		// A connection that went silent, its connector saying nothing, may be a VM lost.
		expect(awaitsConnection(away, false)).toBe(false);
		// Its connector back on the same VM: it takes the runner up.
		expect(run([[3, { type: "connected" }]], away).state).toMatchObject({
			vm: "open",
			connected: true,
		});
		// A build that began there ends with its connector's process.
		let building = run([
			[0, { ...LEASE, kind: "run" }],
			[1, { type: "run-started" }],
			[2, { type: "disconnected" }],
		]).state;
		expect(awaitsConnection(building, true)).toBe(false);
		// Read back after a server's restart, it may be waited for too.
		let read = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: false,
		}, 10);
		expect(awaitsConnection(read, true)).toBe(true);
		expect(awaitsConnection(run([[11, { type: "connected" }]], read).state, true)).toBe(false);
		// Past the recovery time it is gone, and gone is never waited for.
		let gone = run([[2 + POOL_RUNNER_RECOVERY_MS, { type: "tick" }]], away).state;
		expect(gone).toMatchObject({ gone: "away", closeWhy: "gone" });
		expect(awaitsConnection(gone, true)).toBe(false);
		expect(awaitsConnection(spareRunner(false), true)).toBe(false);
		// One where nothing began is waited for however its connection ended.
		let leased = run([[0, { ...LEASE, kind: "planner" }], [1, { type: "disconnected" }]]).state;
		expect(awaitsConnection(leased, false)).toBe(true);
	});

	test("whose connector said goodbye with builds there, ends only those: each copy owed and the line told, its Planner kept, then waited for", () => {
		let state = run([
			[0, { ...LEASE, kind: "planner" }],
			[1, { type: "planner-attached", saved: true }],
			[2, { type: "adopt", kind: "run" }],
			[3, { type: "run-started" }],
			[4, { type: "disconnected" }],
		]).state;
		expect(state.runs).toBe(1);
		expect(awaitsConnection(state, true)).toBe(false);
		let lost = step(state, { type: "runs-lost" }, 5);
		expect(lost.effects).toEqual([
			{ type: "requeue-or-report", kind: "run" },
			{ type: "end-run-copy", withdraw: RUN_COPY },
		]);
		expect(lost.state).toMatchObject({ vm: "open", planner: "idle", runs: 0 });
		expect(lost.state.gone).toBeUndefined();
		expect(awaitsConnection(lost.state, true)).toBe(true);
		// Never once gone, nor while connected.
		let gone = run([[5 + POOL_RUNNER_RECOVERY_MS, { type: "tick" }]], state).state;
		expect(step(gone, { type: "runs-lost" }, 6 + POOL_RUNNER_RECOVERY_MS).effects).toEqual([]);
		let connected = run([[5, { type: "connected" }]], state).state;
		expect(step(connected, { type: "runs-lost" }, 6).effects).toEqual([]);
	});

	test("holds what its Planner hasn't saved while its record says so: a turn running or ended unsaved, or read back unsaved after a restart", () => {
		let attached: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
		];
		expect(plannerUnsaved(run(attached).state)).toBe(false);
		let running = run([...attached, [1, { type: "turn-begin" }]]).state;
		expect(running.planner).toBe("running-turn");
		expect(plannerUnsaved(running)).toBe(true);
		let ended = run([[2, { type: "turn-ended" }]], running).state;
		expect(plannerUnsaved(ended)).toBe(true);
		expect(plannerUnsaved(run([[3, { type: "saved", flushed: true }]], ended).state)).toBe(false);
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: false,
			plannerSaved: false,
		}, 10);
		expect(restored.planner).toBe("starting");
		expect(plannerUnsaved(restored)).toBe(true);
		expect(plannerUnsaved(spareRunner(true))).toBe(false);
	});

	test("is released after the time an operator set, and at its next tick once its document goes unused, until the document is used again", () => {
		let quiet: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "tick" }],
		];
		let set = 45 * 60_000;
		expect(run([...quiet, [set - 1, { type: "tick" }]], spareRunner(true), set).state.vm).toBe(
			"open",
		);
		expect(run([...quiet, [set, { type: "tick" }]], spareRunner(true), set).state).toMatchObject({
			vm: "closing",
			closeWhy: "idle",
		});
		// Unused: released at its next tick, long before its release time.
		let unused = run([...quiet, [2, { type: "unused" }], [3, { type: "tick" }]]);
		expect(unused.state).toMatchObject({ vm: "closing", closeWhy: "idle" });
		expect(unused.effects).toContain("released");
		// Unused, then used again by a turn: its release time holds again.
		let used = run([
			...quiet,
			[2, { type: "unused" }],
			[3, { type: "turn-started" }],
			[4, { type: "turn-ended" }],
			[5, { type: "saved", flushed: true }],
			[6, { type: "tick" }],
		]);
		expect(used.state.vm).toBe("open");
		// Not quiet while a build runs there: it waits for the build, then goes at once.
		let building = run([...quiet, [2, { type: "admit", kind: "run" }], [3, { type: "unused" }], [
			4,
			{ type: "tick" },
		]]);
		expect(building.state.vm).toBe("open");
		expect(run([[5, { type: "run-ended" }], [6, { type: "tick" }]], building.state).state.vm)
			.toBe("closing");
	});

	test("says it closed once, on every way it closes: why, and how long ago it was leased and its Planner attached", () => {
		let planner: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[60_000, { type: "planner-attached", saved: true }],
		];
		let build: Array<[number, RunnerEvent]> = [[0, { ...LEASE, kind: "run" }]];
		// Every way a runner closes, as its type says, so a new one needs its own here; a builder's
		// own way, `built`, is a builder's test's.
		let ways: Record<Exclude<CloseWhy, "built">, Array<[number, RunnerEvent]>> = {
			idle: [...planner, [61_000, { type: "tick" }], [
				61_000 + POOL_RUNNER_RELEASE_MS.linux,
				{ type: "tick" },
			]],
			"max-life": [...build, [POOL_RUNNER_MAX_LIFE_MS, { type: "tick" }]],
			"needs-change": [...planner, [120_000, { type: "needs-changed", covered: false }]],
			drain: [...planner, [120_000, { type: "drained" }]],
			gone: [...planner, [120_000, { type: "gone", why: "lost" }]],
			"start-deadline": [[0, { ...LEASE, kind: "planner" }], [
				POOL_RUNNER_START_DEADLINE_MS,
				{ type: "tick" },
			]],
		};
		/** What comes after a close, none of which is a second one. */
		let after: Array<[number, RunnerEvent]> = [
			[POOL_RUNNER_MAX_LIFE_MS + 1, { type: "tick" }],
			[POOL_RUNNER_MAX_LIFE_MS + 2, { type: "drained" }],
			[POOL_RUNNER_MAX_LIFE_MS + 3, { type: "needs-changed", covered: false }],
			[POOL_RUNNER_MAX_LIFE_MS + 4, { type: "gone", why: "revoked" }],
			[POOL_RUNNER_MAX_LIFE_MS + 5, { type: "tick" }],
		];
		for (let [why, events] of Object.entries(ways)) {
			let closed: RunnerEffect[] = [];
			let state = spareRunner(true);
			for (let [now, event] of [...events, ...after]) {
				let next = step(state, event, now);
				state = next.state;
				closed.push(...next.effects.filter(effect => effect.type === "closed"));
			}
			let at = events.at(-1)![0];
			let attached = events.some(([, event]) => event.type === "planner-attached");
			expect(closed, why).toEqual([{
				type: "closed",
				why: why as CloseWhy,
				document: "d",
				leasedMs: at,
				...attached ? { attachedMs: at - 60_000 } : {},
			}]);
		}
	});

	test("is leased in storage before anything is offered, and is its document's until spent", () => {
		let { state, effects } = run([[0, { ...LEASE, kind: "run" }]]);
		expect(effects[0]).toBe("persist-lease");
		expect(state).toMatchObject({ vm: "open", runs: 1, lease: { key: "document:d" } });
		expect(live(state)).toBe(true);
	});

	test("kept in view with focus, a quiet runner's release time starts again at each report, and it sleeps one release time after the last", () => {
		let events: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "tick" }],
		];
		// Focus reported each minute keeps it open well past its release time.
		for (let at = 60_000; at <= 2 * POOL_RUNNER_RELEASE_MS.linux; at += 60_000) {
			events.push([at, { type: "focused" }], [at, { type: "tick" }]);
		}
		let last = 2 * POOL_RUNNER_RELEASE_MS.linux;
		let kept = run(events);
		expect(kept.state.vm).toBe("open");
		expect(kept.effects).not.toContain("released");
		expect(run([...events, [last + POOL_RUNNER_RELEASE_MS.linux - 1, { type: "tick" }]]).state.vm)
			.toBe(
				"open",
			);
		expect(run([...events, [last + POOL_RUNNER_RELEASE_MS.linux, { type: "tick" }]]).state)
			.toMatchObject(
				{
					vm: "closing",
					closeWhy: "idle",
				},
			);
		// A focus report also takes back an unused mark not yet acted on.
		let unused = run([...events.slice(0, 3), [2, { type: "unused" }], [3, { type: "focused" }], [
			4,
			{ type: "tick" },
		]]);
		expect(unused.state.vm).toBe("open");
	});

	test("a focus report leases, reopens and wakes nothing: a spare and a closing runner stay as they are", () => {
		let spare = spareRunner(true);
		expect(step(spare, { type: "focused" }, 5)).toEqual({ state: spare, effects: [] });
		let released = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "tick" }],
			[POOL_RUNNER_RELEASE_MS.linux + 1, { type: "tick" }],
		]);
		expect(released.state.vm).toBe("closing");
		let focused = step(released.state, { type: "focused" }, POOL_RUNNER_RELEASE_MS.linux + 2);
		expect(focused.state.vm).toBe("closing");
		expect(focused.effects).toEqual([]);
	});

	test("sleeps as a Devin session when snapshot images are on (5 min Linux, 30 min Windows), stays 30 min without them, or uses an operator's time for every OS", () => {
		expect(POOL_RUNNER_RELEASE_MS).toEqual({ linux: 5 * 60_000, windows: 30 * 60_000 });
		expect(releaseMsFor("linux", undefined, true)).toBe(5 * 60_000);
		expect(releaseMsFor("windows", undefined, true)).toBe(30 * 60_000);
		expect(releaseMsFor("linux", undefined, false)).toBe(30 * 60_000);
		expect(releaseMsFor("windows", undefined, false)).toBe(30 * 60_000);
		expect(releaseMsFor("linux", 120 * 60_000, true)).toBe(120 * 60_000);
		expect(releaseMsFor("linux", 120 * 60_000, false)).toBe(120 * 60_000);
		expect(releaseMsFor("windows", 5 * 60_000, true)).toBe(5 * 60_000);
		expect(releaseMsFor("windows", 5 * 60_000, false)).toBe(5 * 60_000);
	});

	test("is released after its release time with nothing of its document to do: its Planner's copy ends first, and only then is it spent", () => {
		let events: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "tick" }],
		];
		let early = run([...events, [POOL_RUNNER_RELEASE_MS.linux - 1, { type: "tick" }]]);
		expect(early.state.vm).toBe("open");
		// It closes as it is released, so nothing is admitted while the copy ends.
		let released = run([...events, [POOL_RUNNER_RELEASE_MS.linux, { type: "tick" }]]);
		expect(released.state).toMatchObject({ vm: "closing", closeWhy: "idle", stopping: true });
		expect(released.effects).toContain("end-planner-copy");
		expect(released.effects).toContain("released");
		expect(released.effects).not.toContain("persist-spend");
		expect(step(released.state, { type: "admit", kind: "run" }, 0).state.runs).toBe(0);
		// A failed end spends nothing; it is still owed, and carried out again.
		let failed = step(released.state, {
			type: "effect-done",
			effect: "end-planner-copy",
			ok: false,
		}, 0);
		expect(owed(failed.state)).toEqual(["end-planner-copy"]);
		expect(failed.state.vm).toBe("closing");
		let ended = step(
			failed.state,
			{ type: "effect-done", effect: "end-planner-copy", ok: true },
			0,
		);
		expect(ended.effects.map(effect => effect.type)).toEqual([
			"revoke-credentials",
			"persist-spend",
		]);
		expect(owed(ended.state)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(ended.state.vm).toBe("closing");
		let spent = spendDone(ended.state);
		expect(spent.state).toMatchObject({ vm: "spent", pending: [] });
		expect(spent.effects.map(effect => effect.type)).toEqual(["announce"]);
	});

	test("is spent only once storage says so: a spend that fails leaves it its document's, still owed (H3)", () => {
		let closing = run([
			[0, { ...LEASE, kind: "run" }],
			[1, { type: "needs-changed", covered: false }],
			[2, { type: "run-ended" }],
		]).state;
		expect(owed(closing)).toEqual(["revoke-credentials", "persist-spend"]);
		// Its spend comes only after its credentials are revoked.
		let early = step(closing, { type: "effect-done", effect: "persist-spend", ok: true }, 3).state;
		expect(early.vm).toBe("closing");
		let revoked = step(closing, { type: "effect-done", effect: "revoke-credentials", ok: true }, 3)
			.state;
		let failed =
			step(revoked, { type: "effect-done", effect: "persist-spend", ok: false }, 4).state;
		expect(failed).toMatchObject({ vm: "closing", pending: [{ type: "persist-spend" }] });
		expect(live(failed)).toBe(true);
		// Nothing found there since is adopted while its spend is owed.
		expect(step(failed, { type: "adopt", kind: "run" }, 5).state.runs).toBe(0);
		expect(step(failed, { type: "tick" }, 6).state.pending).toHaveLength(1);
		let spent = step(failed, { type: "effect-done", effect: "persist-spend", ok: true }, 7).state;
		expect(spent.vm).toBe("spent");
		expect(live(spent)).toBe(false);
	});

	test("counts a Planner that has run no turn as saved: a needs change stops it at once (C2)", () => {
		let { state, effects } = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "needs-changed", covered: false }],
			[1, { type: "effect-done", effect: "end-planner-copy", ok: true }],
		]);
		expect(effects).toContain("end-planner-copy");
		expect(spendDone(state).state.vm).toBe("spent");
	});

	test("keeps a closing runner's Planner that hasn't saved however long, whatever closed it, and stops it once it saves, saying nothing was dropped", () => {
		for (
			let [why, event] of [
				["needs-change", { type: "needs-changed", covered: false }],
				["drain", { type: "drained" }],
			] as const
		) {
			let closed = run([...turned(), [20, event]]);
			expect(closed.state, why).toMatchObject({ vm: "closing", closeWhy: why, stopping: false });
			let week = step(closed.state, { type: "tick" }, 10 + WEEK);
			expect(week.state.stopping, why).toBe(false);
			expect(week.effects.map(effect => effect.type), why).not.toContain("end-planner-copy");
			let saved = step(week.state, { type: "saved", flushed: true }, 11 + WEEK);
			expect(saved.effects.map(effect => effect.type), why).toContain("end-planner-copy");
			expect(saved.effects.map(effect => effect.type), why).not.toContain("notice");
		}
	});

	test("closes a runner past its 12 hours whose Planner hasn't saved, keeps that Planner and runs its turns there, and stops it once saved", () => {
		let late = POOL_RUNNER_MAX_LIFE_MS + WEEK;
		let past = run([...turned(), [late, { type: "tick" }]]);
		expect(past.state).toMatchObject({ vm: "closing", closeWhy: "max-life", stopping: false });
		expect(past.effects).not.toContain("end-planner-copy");
		expect(keepsTurns(past.state)).toBe(true);
		expect(turnHeldAt(past.state, late, true)).toBe(false);
		let again = run([
			[late + 1, { type: "turn-begin" }],
			[late + 1, { type: "turn-started" }],
		], past.state);
		expect(again.effects).not.toContain("hold-turn");
		expect(again.state.planner).toBe("running-turn");
		// Nothing else starts there: no build, nor another Planner.
		expect(admits(again.state)).toBe(false);
		let saved = run([
			[late + 2, { type: "turn-ended" }],
			[late + 3, { type: "saved", flushed: true }],
		], again.state);
		expect(saved.state).toMatchObject({ vm: "closing", closeWhy: "max-life" });
		expect(saved.effects).toContain("end-planner-copy");
		expect(saved.effects).not.toContain("notice");
	});

	for (let [saved, next] of [[true, "adopt"], [false, "admit"]] as const) {
		test(`a reserved turn leaves no save status behind when the runner ${next === "adopt" ? "adopts" : "admits"} another Planner`, () => {
			let previous = run([
				[0, { ...LEASE, kind: "planner" }],
				[1, { type: "planner-attached", saved }],
				[2, { type: "turn-begin", turn: "not-sent" }],
				[3, { type: "planner-left" }],
				[4, { type: next, kind: "planner" }],
			]).state;
			expect(previous.unsentTurn).toBeUndefined();
			let closed = step(previous, { type: "needs-changed", covered: false }, 5);
			expect(closed.effects.filter(effect => effect.type === "notice")).toEqual([]);
			// One admitted here never ran: it stops as the runner closes. One adopted, whose save isn't
			// known, is kept until it attaches and says.
			expect(closed.effects.some(effect => effect.type === "end-planner-copy")).toBe(
				next === "admit",
			);
			if (next === "adopt") {
				expect(closed.state).toMatchObject({ vm: "closing", planner: "starting", saved: false });
			}
		});
	}

	test("never releases an open runner whose idle Planner hasn't saved its turn, however long it is idle", () => {
		let idle = run([...turned(), [POOL_RUNNER_MAX_LIFE_MS - 1, { type: "tick" }]]);
		expect(idle.state).toMatchObject({ vm: "open", stopping: false });
		// Its life up, it closes, and still keeps its Planner.
		let { state, effects } = run([[10 + WEEK, { type: "tick" }]], idle.state);
		expect(state).toMatchObject({ vm: "closing", closeWhy: "max-life", stopping: false });
		for (let effect of [...idle.effects, ...effects]) {
			expect(["end-planner-copy", "notice", "released"]).not.toContain(effect);
		}
	});

	test("starts no turn while it closes, and holds one asked, unless its idle Planner holds files it hasn't saved: its turns run there, and it stops once saved (g, C1)", () => {
		// A turn under way as it closes: one asked meanwhile is held, and none starts beside it.
		let busy = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[5, { type: "turn-started" }],
			[6, { type: "needs-changed", covered: false }],
		]).state;
		expect(busy).toMatchObject({ vm: "closing", planner: "running-turn" });
		expect(step(busy, { type: "turn-asked" }, 7).effects.map(effect => effect.type)).toEqual([
			"hold-turn",
		]);
		// Its idle Planner's turn not saved: a turn asked runs there.
		let closing = run([...turned(), [20, { type: "needs-changed", covered: false }]]).state;
		expect(closing).toMatchObject({ vm: "closing", planner: "idle", stopping: false });
		let asked = step(closing, { type: "turn-asked" }, 21);
		expect(asked.effects).toEqual([]);
		let started = step(asked.state, { type: "turn-started" }, 22).state;
		expect(started).toMatchObject({ vm: "closing", planner: "running-turn" });
		expect(admits(started)).toBe(false);
		// It ends unsaved, and is kept; once saved, it stops.
		let ended = step(started, { type: "turn-ended" }, 23).state;
		expect(ended.pending).toEqual([]);
		let saved = step(ended, { type: "saved", flushed: true }, 24);
		expect(saved.effects.map(effect => effect.type)).toContain("end-planner-copy");
		// Saved, a turn asked of it is held, and it stops.
		let after = step(saved.state, { type: "turn-asked" }, 25);
		expect(after.effects.map(effect => effect.type)).toEqual(["hold-turn"]);
		expect(step(after.state, { type: "turn-started" }, 26).state.planner).toBe("idle");
	});

	/**
	 * A runner leased for a Planner whose client says whether each turn is saved: its one turn ended at
	 * 10, the client's word on it due from 11, and the runner closing at 20.
	 */
	function closingAwaitingWord(): RunnerState {
		return run([
			...turned(),
			[11, { type: "save-awaited" }],
			[20, { type: "needs-changed", covered: false }],
		]).state;
	}

	test("holds a closing runner's next turn while its unsaved Planner's word on its last turn is due, and stops that Planner once the save lands, so the runner is spent and the turn waits for the next one", () => {
		let closing = closingAwaitingWord();
		expect(closing).toMatchObject({
			vm: "closing",
			planner: "idle",
			saved: false,
			stopping: false,
		});
		expect(keepsTurns(closing)).toBe(true);
		expect(turnHeldAt(closing, 21, true, 21)).toBe(true);
		// Asked, then begun: held both times, and nothing ends or is spent while the word is due.
		let asked = step(closing, { type: "turn-asked" }, 21);
		expect(asked.effects).toEqual([{
			type: "hold-turn",
			saveWordDue: 11 + POOL_RUNNER_SAVE_WAIT_MS,
		}]);
		let begun = step(asked.state, { type: "turn-begin" }, 22);
		expect(begun.effects).toEqual([{
			type: "hold-turn",
			saveWordDue: 11 + POOL_RUNNER_SAVE_WAIT_MS,
		}]);
		expect(begun.state).toMatchObject({ vm: "closing", planner: "idle", stopping: false });
		expect(begun.state.pending).toEqual([]);
		// The save lands: the Planner stops and the runner is spent. Its held turn waits for the
		// document's next runner, so the line isn't woken here.
		let saved = step(begun.state, { type: "saved", flushed: true }, 30);
		let types = saved.effects.map(effect => effect.type);
		expect(types).toContain("end-planner-copy");
		expect(types).not.toContain("resume-turns");
	});

	test("runs the held turn on the closing runner once its client says the last turn isn't saved, and wakes the line for it", () => {
		let held = step(closingAwaitingWord(), { type: "turn-asked" }, 21).state;
		let said = step(held, { type: "saved", flushed: false }, 25);
		expect(said.effects.map(effect => effect.type)).toEqual(["resume-turns"]);
		expect(said.effects).toContainEqual({ type: "resume-turns", document: "d" });
		expect(turnHeldAt(said.state, 26, true, 26)).toBe(false);
		let begun = step(said.state, { type: "turn-begin" }, 26);
		expect(begun.effects).toEqual([]);
		expect(begun.state).toMatchObject({ vm: "closing", planner: "running-turn" });
	});

	test("runs the held turn on the closing runner once the wait for the word passes with none, and wakes the line for it once", () => {
		let held = step(closingAwaitingWord(), { type: "turn-asked" }, 21).state;
		let due = 11 + POOL_RUNNER_SAVE_WAIT_MS;
		let early = step(held, { type: "tick" }, due - 1);
		expect(early.effects.map(effect => effect.type)).not.toContain("resume-turns");
		expect(turnHeldAt(early.state, due - 1, true, due - 1)).toBe(true);
		let over = step(early.state, { type: "tick" }, due);
		expect(over.effects.map(effect => effect.type)).toEqual(["resume-turns"]);
		expect(step(over.state, { type: "tick" }, due + 1).effects.map(effect => effect.type)).not
			.toContain("resume-turns");
		let begun = step(over.state, { type: "turn-begin" }, due + 1);
		expect(begun.effects).toEqual([]);
		expect(begun.state).toMatchObject({ vm: "closing", planner: "running-turn" });
		// Its next turn waits for that turn's own word, as the first did.
		let ended =
			run([[due + 2, { type: "turn-ended" }], [due + 3, { type: "save-awaited" }]], begun.state)
				.state;
		expect(turnHeldAt(ended, due + 4, true, due + 4)).toBe(true);
	});

	test("says the wait for the word is over where no turn was asked of it, as for a Build press held by the check alone", () => {
		let closing = closingAwaitingWord();
		let said = step(closing, { type: "saved", flushed: false }, 25);
		expect(said.effects).toEqual([{ type: "resume-turns", document: "d" }]);
		let due = 11 + POOL_RUNNER_SAVE_WAIT_MS;
		let over = step(closing, { type: "tick" }, due);
		expect(over.effects).toContainEqual({ type: "resume-turns", document: "d" });
	});

	test("ends a wait for the word that has passed before it admits a turn, though no tick came, and says so", () => {
		let due = 11 + POOL_RUNNER_SAVE_WAIT_MS;
		let begun = step(closingAwaitingWord(), { type: "turn-begin" }, due);
		expect(begun.effects).toContainEqual({ type: "resume-turns", document: "d" });
		expect(begun.state).toMatchObject({ vm: "closing", planner: "running-turn" });
	});

	test("gives an unsent turn's Planner back its wait for the word on the turn before, so one that passed isn't waited for again and one still due keeps its deadline", () => {
		let due = 11 + POOL_RUNNER_SAVE_WAIT_MS;
		// Passed: the turn begins on the closing runner, isn't sent, and the next turn runs there.
		let over = step(closingAwaitingWord(), { type: "tick" }, due).state;
		let begun = step(over, { type: "turn-begin", turn: "t2" }, due + 1).state;
		expect(begun.planner).toBe("running-turn");
		let unsent = step(begun, { type: "turn-unsent", turn: "t2" }, due + 2).state;
		expect(unsent).toMatchObject({ planner: "idle", saved: false });
		let observed = step(unsent, { type: "save-awaited" }, due + 3).state;
		expect(turnHeldAt(observed, due + 4, true, due + 4)).toBe(false);
		// Still due: a turn begun on the open runner isn't sent, the runner closes, and the wait ends
		// when it would have.
		let open = run([...turned(), [11, { type: "save-awaited" }]]).state;
		let back = run([
			[15, { type: "turn-begin", turn: "t2" }],
			[16, { type: "turn-unsent", turn: "t2" }],
			[20, { type: "needs-changed", covered: false }],
			[21, { type: "save-awaited" }],
		], open).state;
		expect(turnHeldAt(back, due - 1, true, due - 1)).toBe(true);
		expect(turnHeldAt(back, due, true, due)).toBe(false);
	});

	test("waits for no word on an open runner, nor where its client gives none: the turn runs at once", () => {
		let open = run([...turned(), [11, { type: "save-awaited" }]]).state;
		expect(open.vm).toBe("open");
		expect(turnHeldAt(open, 12, true, 12)).toBe(false);
		expect(step(open, { type: "turn-begin" }, 12).state.planner).toBe("running-turn");
		let silent = run([...turned(), [20, { type: "needs-changed", covered: false }]]).state;
		expect(turnHeldAt(silent, 21, true, 21)).toBe(false);
		expect(step(silent, { type: "turn-begin" }, 21).state.planner).toBe("running-turn");
	});

	test("decides a turn's check and its start in one step: held where it starts nothing new, its life up by the clock included; else running from then, so a close keeps it (F5)", () => {
		let attached =
			run([[0, { ...LEASE, kind: "planner" }], [0, { type: "planner-attached", saved: true }]])
				.state;
		let begun = step(attached, { type: "turn-begin" }, 1);
		expect(begun.effects).toEqual([]);
		expect(begun.state).toMatchObject({ vm: "open", planner: "running-turn", saved: false });
		// A close before it is sent keeps it, to its end.
		let closed = step(begun.state, { type: "needs-changed", covered: false }, 2).state;
		expect(closed).toMatchObject({ vm: "closing", planner: "running-turn", stopping: false });
		// Its life up by the clock, with no tick yet: it closes in the same step, and holds the turn.
		let late = step(attached, { type: "turn-begin" }, POOL_RUNNER_MAX_LIFE_MS);
		expect(late.state).toMatchObject({ vm: "closing", closeWhy: "max-life" });
		expect(late.effects.map(effect => effect.type)).toContain("hold-turn");
		expect(late.effects.map(effect => effect.type)).toContain("end-planner-copy");
		// Closing already: held, but by a Planner whose last turn it hasn't saved, which runs it there.
		let closing = run([...turned(), [20, { type: "needs-changed", covered: false }]]).state;
		let kept = step(closing, { type: "turn-begin" }, 21);
		expect(kept.effects).toEqual([]);
		expect(kept.state).toMatchObject({ vm: "closing", planner: "running-turn" });
		let savedClosing = run(
			[[25, { type: "saved", flushed: true }]],
			run([
				...turned(),
				[20, { type: "needs-changed", covered: false }],
			]).state,
		).state;
		let held = step(savedClosing, { type: "turn-begin" }, 26);
		expect(held.effects.map(effect => effect.type)).toEqual(["hold-turn"]);
		expect(held.state.planner).toBe("idle");
	});

	test("counts a turn begun as running while it starts, and as ended once it neither starts nor runs", () => {
		let facts = {
			connected: true,
			placed: true,
			stopping: false,
			here: true,
			attached: true,
			turnRunning: false,
			turnStarting: true,
			waiting: false,
			ranTurn: true,
			portable: true,
			runs: 0,
			runStarted: false,
			claimed: false,
			queued: false,
			revoked: false,
			drained: false,
			covered: true,
			signedIn: true,
		};
		let attached =
			run([[0, { ...LEASE, kind: "planner" }], [0, { type: "planner-attached", saved: true }]])
				.state;
		let begun = step(attached, { type: "turn-begin" }, 1).state;
		expect(step(begun, { type: "observed", facts }, 2).state.planner).toBe("running-turn");
		// Its start failed (its write, its payment, its send): it ended, unsaved unless its client says
		// what it ran last is saved.
		let failed = step(begun, {
			type: "observed",
			facts: { ...facts, turnStarting: false, portable: false },
		}, 3).state;
		expect(failed).toMatchObject({ planner: "idle", saved: false });
		let unsent =
			step(begun, { type: "observed", facts: { ...facts, turnStarting: false } }, 3).state;
		expect(unsent).toMatchObject({ planner: "idle", saved: true });
	});

	test("is never spent under a running build, but once it ends", () => {
		let closing = run([
			[0, { ...LEASE, kind: "run" }],
			[1, { type: "run-started" }],
			[2, { type: "needs-changed", covered: false }],
		]);
		expect(closing.state.vm).toBe("closing");
		expect(closing.effects).not.toContain("persist-spend");
		let ended = step(closing.state, { type: "run-ended" }, 3);
		expect(owed(ended.state)).toEqual(["revoke-credentials", "persist-spend"]);
	});

	test("lost, revoked or away, stays its document's until every copy taken from it has ended, then is spent (C3)", () => {
		for (let why of ["lost", "revoked", "away"] as const) {
			let events: Array<[number, RunnerEvent]> = [
				[0, { ...LEASE, kind: "planner" }],
				[0, { type: "planner-attached", saved: true }],
				[1, { type: "admit", kind: "run" }],
			];
			let gone = why === "away"
				? run([
					...events,
					[2, { type: "disconnected" }],
					[2 + POOL_RUNNER_RECOVERY_MS, { type: "tick" }],
				])
				: run([...events, [2, { type: "gone", why }]]);
			expect(gone.state, why).toMatchObject({ gone: why, copies: 2, runs: 0 });
			expect(gone.effects, why).toContain("requeue-or-report");
			expect(gone.effects, why).not.toContain("persist-spend");
			expect(live(gone.state), why).toBe(true);
			expect(owed(gone.state), why).toEqual(["end-planner-copy", "end-run-copy"]);
			let failed = step(
				gone.state,
				{ type: "effect-done", effect: "end-planner-copy", ok: false },
				3,
			);
			expect(live(failed.state), why).toBe(true);
			let planner = step(failed.state, {
				type: "effect-done",
				effect: "end-planner-copy",
				ok: true,
			}, 4);
			expect(live(planner.state), why).toBe(true);
			let both = step(planner.state, { type: "effect-done", effect: "end-run-copy", ok: true }, 5);
			expect(both.effects.map(effect => effect.type), why).toEqual([
				"revoke-credentials",
				"persist-spend",
			]);
			expect(spendDone(both.state).state.vm, why).toBe("spent");
		}
	});

	test("still owes a Planner's end that failed before it went: going doesn't drop it, and it is spent only after (C1)", () => {
		let closing = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "needs-changed", covered: false }],
			[2, { type: "effect-done", effect: "end-planner-copy", ok: false }],
		]).state;
		expect(closing).toMatchObject({ vm: "closing", stopping: true, copies: 1 });
		let gone = step(closing, { type: "gone", why: "lost" }, 3).state;
		expect(owed(gone)).toEqual(["end-planner-copy"]);
		expect(step(gone, { type: "tick" }, 24 * 60 * 60_000).state.vm).toBe("closing");
		let ended = step(gone, { type: "effect-done", effect: "end-planner-copy", ok: true }, 4).state;
		expect(owed(ended)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(spendDone(ended).state.vm).toBe("spent");
	});

	test("goes as a spare: it serves nobody, and is spent once storage says so", () => {
		let gone = step(spareRunner(true), { type: "gone", why: "revoked" }, 1).state;
		expect(gone).toMatchObject({ vm: "spare", gone: "revoked" });
		expect(owed(gone)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(spendDone(gone).state.vm).toBe("spent");
	});

	test("lets a Planner that left another way go without an end of its own, and is spent after", () => {
		let closing = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: false }],
			[1, { type: "needs-changed", covered: false }],
		]).state;
		let left = step(closing, { type: "planner-left" }, 2).state;
		expect(left).toMatchObject({ planner: "none", stopping: false, copies: 0 });
		expect(owed(left)).toEqual(["revoke-credentials", "persist-spend"]);
	});

	test("cuts nothing under way by any of its timers: a turn and a build running 13 hours outlast its release and its 12 hours, and it closes once the turn's files are saved", () => {
		let running = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[5, { type: "turn-started" }],
			[6, { type: "admit", kind: "run" }],
			[7, { type: "run-started" }],
		]).state;
		let hours13 = 13 * 3_600_000;
		let late = run(
			[POOL_RUNNER_RELEASE_MS.linux, POOL_RUNNER_MAX_LIFE_MS, hours13].map(at =>
				[at + 10, { type: "tick" }] as [number, RunnerEvent]
			),
			running,
		);
		expect(late.state).toMatchObject({
			vm: "closing",
			closeWhy: "max-life",
			planner: "running-turn",
			runs: 1,
			stopping: false,
			pending: [],
		});
		expect(late.effects).not.toContain("end-planner-copy");
		expect(late.effects).not.toContain("released");
		// The turn ends unsaved at 13 hours: nothing it hasn't saved goes, however long it waits.
		let end = hours13 + 20;
		let ended = run([[end, { type: "turn-ended" }]], late.state).state;
		let week = step(ended, { type: "tick" }, end + WEEK);
		expect(week.state).toMatchObject({ vm: "closing", stopping: false });
		expect(week.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		// Saved: its Planner stops at once; the runner is spent only once the build ends too.
		let saved = run([
			[end + WEEK + 1, { type: "saved", flushed: true }],
			[end + WEEK + 2, { type: "tick" }],
			[end + WEEK + 3, { type: "effect-done", effect: "end-planner-copy", ok: true }],
		], week.state);
		expect(saved.state).toMatchObject({ vm: "closing", closeWhy: "max-life" });
		expect(saved.effects).not.toContain("notice");
		expect(admits(saved.state)).toBe(false);
		expect(owed(saved.state)).toEqual([]);
		let built = step(saved.state, { type: "run-ended" }, end + WEEK + 4);
		expect(owed(built.state)).toEqual(["revoke-credentials", "persist-spend"]);
	});

	test("admits nothing once its 12 hours are up by the clock, before any tick says so: it closes instead", () => {
		for (let [leased, asked] of [["planner", "run"], ["run", "planner"]] as const) {
			let open = run([[0, { ...LEASE, kind: leased }]]).state;
			let before = step(open, { type: "admit", kind: asked }, POOL_RUNNER_MAX_LIFE_MS - 1).state;
			expect(asked === "run" ? before.runs : before.planner, leased).toBe(
				asked === "run" ? 1 : "starting",
			);
			let late = step(open, { type: "admit", kind: asked }, POOL_RUNNER_MAX_LIFE_MS).state;
			expect(late, leased).toMatchObject({
				vm: "closing",
				closeWhy: "max-life",
				// What it was leased for, and nothing more.
				runs: leased === "run" ? 1 : 0,
				planner: leased === "planner" ? "starting" : "none",
			});
		}
	});

	test("closes, as a turn's check sees it, at its life's end or once its document's needs aren't covered, before any event says so", () => {
		let open = run([[0, { ...LEASE, kind: "run" }]]).state;
		expect(closingAt(open, POOL_RUNNER_MAX_LIFE_MS - 1, true)).toBe(false);
		expect(closingAt(open, POOL_RUNNER_MAX_LIFE_MS, true)).toBe(true);
		expect(closingAt(open, 1, false)).toBe(true);
		expect(closingAt(step(open, { type: "gone", why: "lost" }, 1).state, 2, true)).toBe(true);
		expect(closingAt(spareRunner(true), POOL_RUNNER_MAX_LIFE_MS, false)).toBe(false);
	});

	test("answers a drain with machine-leased while it is a document's, and drains a spare or a spent VM (i)", () => {
		let open = run([[0, { ...LEASE, kind: "run" }]]).state;
		expect(step(open, { type: "drain-requested" }, 1).effects).toEqual([
			{ type: "answer", status: 409, error: "machine-leased" },
		]);
		let spare = step(spareRunner(true), { type: "drain-requested" }, 1);
		expect(spare.state.draining).toBe(true);
		// A draining spare is leased to nothing.
		expect(step(spare.state, { ...LEASE, kind: "run" }, 2).state.vm).toBe("spare");
	});

	test("read back after a restart, keeps a Planner it may still have until it attaches again, or ends its copy again by the deadline", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
			plannerSaved: true,
		}, 100);
		expect(restored).toMatchObject({ vm: "open", planner: "starting", restoredAt: 100 });
		// Nothing of it is spent, released or admitted before the copy is ended again.
		let early = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS - 1);
		expect(early.effects).toEqual([]);
		let late = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS);
		expect(late.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		let ended = step(
			late.state,
			{ type: "effect-done", effect: "end-planner-copy", ok: true },
			200_000,
		);
		expect(ended.state).toMatchObject({ vm: "open", planner: "none" });
		expect(step(ended.state, { type: "admit", kind: "planner" }, 200_001).state.planner)
			.toBe("starting");
		// One that attaches again in time stays.
		let back = step(restored, { type: "planner-attached", saved: true }, 101);
		expect(back.state).toMatchObject({ planner: "idle" });
		expect(step(back.state, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS).effects).toEqual([]);
	});

	test("read back after a restart with its last turn not known saved, a Planner that doesn't attach again in time has its people told before its copy ends and its runner is released", () => {
		for (
			let [plannerSaved, notice] of [
				[false, "unconfirmed-dropped"],
				[undefined, "unconfirmed-dropped"],
			] as const
		) {
			let restored = restore({
				lease: { key: "document:d", document: "d", userId: "u", at: 0 },
				spent: false,
				draining: false,
				connected: true,
				plannerKnown: true,
				...(plannerSaved === undefined ? {} : { plannerSaved }),
			}, 100);
			let late = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS);
			expect(late.effects.map(effect => effect.type)).toEqual(["end-planner-copy", "notice"]);
			expect(late.effects[1]).toMatchObject({ notice });
		}
	});

	test("read back after a restart with no record of a Planner, as a runner leased for a build alone, ends the Planner it may have by the deadline and tells nobody", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
			plannerKnown: false,
		}, 100);
		let late = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS);
		expect(late.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		// Gone instead, it tells nobody either.
		expect(step(restored, { type: "gone", why: "lost" }, 101).effects.map(effect => effect.type))
			.not.toContain("notice");
	});

	test("read back after a restart while its person is signed out, a Planner not known saved is never released unused: only its restart deadline ends it, saying Chopin couldn't confirm its files", () => {
		for (
			let [stored, known] of [
				[{ plannerKnown: true }, false],
				[{ plannerKnown: true, plannerSaved: false }, false],
				[{ plannerKnown: false }, true],
			] as const
		) {
			let restored = restore({
				lease: { key: "document:d", document: "d", userId: "u", at: 0 },
				spent: false,
				draining: false,
				connected: true,
				...stored,
			}, 100);
			let signedOut = step(restored, { type: "sign-in", live: false }, 101);
			let unused = step(signedOut.state, { type: "unused" }, 102);
			let ticked = step(unused.state, { type: "tick" }, 103);
			let dropped = (effects: RunnerEffect[]) =>
				effects.filter(effect => effect.type === "notice" && effect.notice.endsWith("-dropped"));
			if (known) {
				// Nothing it hadn't saved: released, and nothing to say.
				expect(ticked.state.vm, JSON.stringify(stored)).toBe("closing");
				expect(dropped(ticked.effects), JSON.stringify(stored)).toEqual([]);
				continue;
			}
			expect(ticked.state.vm, JSON.stringify(stored)).toBe("open");
			expect(ticked.effects.map(effect => effect.type), JSON.stringify(stored)).not.toContain(
				"end-planner-copy",
			);
			let deadline = step(ticked.state, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS);
			expect(deadline.effects.map(effect => effect.type)).toContain("end-planner-copy");
			expect(dropped(deadline.effects), JSON.stringify(stored)).toEqual([
				expect.objectContaining({ notice: "unconfirmed-dropped" }),
			]);
		}
	});

	test("a Planner it adopted, attaching on a link that has run no turn, stays not known saved until it saves: its closing runner keeps it, then lets it go", () => {
		let facts = {
			connected: true,
			placed: true,
			stopping: false,
			here: true,
			attached: false,
			turnRunning: false,
			turnStarting: false,
			waiting: false,
			ranTurn: false,
			portable: false,
			runs: 0,
			runStarted: false,
			claimed: false,
			queued: false,
			revoked: false,
			drained: false,
			covered: true,
			signedIn: true,
		};
		let leased = step(spareRunner(true), {
			type: "lease",
			key: "document:d",
			document: "d",
			userId: "u",
			kind: "run",
		}, 0).state;
		// The line has a Planner placed there its runner never heard of: adopted, its save not known.
		let adopted = step(leased, { type: "observed", facts }, 1).state;
		expect(adopted).toMatchObject({ planner: "starting", saved: false });
		let closed = step(adopted, { type: "observed", facts: { ...facts, covered: false } }, 2);
		expect(closed.state.vm).toBe("closing");
		// It attaches on a fresh link that has run no turn: that says nothing of what it did before.
		let attached = step(closed.state, {
			type: "observed",
			facts: { ...facts, covered: false, attached: true },
		}, 3);
		expect(attached.state).toMatchObject({ planner: "idle", saved: false, stopping: false });
		expect(attached.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		expect(attached.effects.filter(effect => effect.type === "notice")).toEqual([]);
		// A turn of it runs there and its client says it saved: it stops, and the runner is let go.
		let ran = step(attached.state, {
			type: "observed",
			facts: { ...facts, covered: false, attached: true, ranTurn: true, portable: true },
		}, 4);
		expect(ran.effects.map(effect => effect.type)).toContain("end-planner-copy");
		expect(ran.effects.filter(effect => effect.type === "notice")).toEqual([]);
		// A Planner placed fresh, that never ran anywhere, still counts saved on such a link.
		let fresh = run([[0, { ...LEASE, kind: "planner" }]]).state;
		expect(step(fresh, { type: "observed", facts: { ...facts, attached: true } }, 1).state)
			.toMatchObject({ planner: "idle", saved: true });
	});

	test("a runner that closes with a Planner it adopted, never attached here, keeps it until it attaches and says whether it saved", () => {
		let leased = step(spareRunner(true), {
			type: "lease",
			key: "document:d",
			document: "d",
			userId: "u",
			kind: "run",
		}, 0);
		let adopted = step(leased.state, { type: "adopt", kind: "planner" }, 1);
		for (let close of [{ type: "needs-changed", covered: false }, { type: "drained" }] as const) {
			let closed = step(adopted.state, close, 2);
			expect(closed.state.vm).toBe("closing");
			expect(closed.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
			expect(closed.effects.filter(effect => effect.type === "notice")).toEqual([]);
			// However long, no timer ends it.
			let later = step(closed.state, { type: "tick" }, 2 + WEEK);
			expect(later.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
			// It attaches with its turn unsaved: kept, and its turns run there; saved, it stops.
			let back = step(later.state, { type: "planner-attached", saved: false }, 3 + WEEK).state;
			expect(back).toMatchObject({ planner: "idle", saved: false, stopping: false });
			expect(step(back, { type: "turn-asked" }, 4 + WEEK).effects).toEqual([]);
			let saved = step(back, { type: "saved", flushed: true }, 5 + WEEK);
			expect(saved.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		}
		// Its life up by the clock, the same.
		let aged = step(adopted.state, { type: "tick" }, POOL_RUNNER_MAX_LIFE_MS);
		expect(aged.state).toMatchObject({ vm: "closing", planner: "starting" });
		expect(aged.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
	});

	test("no timer ends an unsaved Planner's copy: open and idle, closing, or adopted on a runner released idle", () => {
		let leased = step(spareRunner(true), {
			type: "lease",
			key: "document:d",
			document: "d",
			userId: "u",
			kind: "planner",
		}, 0);
		let unsaved = step(leased.state, { type: "planner-attached", saved: false }, 0);
		let closing = step(unsaved.state, { type: "needs-changed", covered: false }, 1);
		// Released idle, then a run and a Planner adopted there before the copy ended.
		let saved = step(leased.state, { type: "planner-attached", saved: true, turn: "idle" }, 0);
		let used = step(saved.state, { type: "unused" }, 1);
		let released = step(used.state, { type: "tick" }, 2);
		let run = step(released.state, { type: "adopt", kind: "run" }, 3);
		let ended = step(run.state, { type: "effect-done", effect: "end-planner-copy", ok: true }, 4);
		let adopted = step(ended.state, { type: "adopt", kind: "planner" }, 5);
		let back = step(adopted.state, { type: "planner-attached", saved: false, turn: "idle" }, 6);
		for (
			let [name, state] of [["open", unsaved], ["closing", closing], ["adopted", back]] as const
		) {
			let week = step(state.state, { type: "tick" }, 6 + WEEK);
			expect(week.effects.map(effect => effect.type), name).not.toContain("end-planner-copy");
			expect(week.effects.map(effect => effect.type), name).not.toContain("notice");
			expect(week.state.stopping, name).toBe(false);
		}
	});

	test("read back after a restart, waits the start deadline, not the recovery time, for a Planner its machine says it runs: a turn there isn't cut while its link backs off", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
			plannerSaved: true,
		}, 100);
		let reported = step(restored, { type: "planner-reported" }, 101);
		expect(reported.effects.map(effect => effect.type)).toEqual(["adopt-reported"]);
		for (let at of [100 + POOL_RUNNER_RECOVERY_MS, 100 + POOL_RUNNER_START_DEADLINE_MS - 1]) {
			expect(step(reported.state, { type: "tick" }, at).effects, `${at}`).toEqual([]);
		}
		let late = step(reported.state, { type: "tick" }, 100 + POOL_RUNNER_START_DEADLINE_MS);
		expect(late.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		// Its link back with the turn still running, it is bound as running, and kept.
		let back = step(reported.state, {
			type: "planner-attached",
			saved: false,
			turn: "running",
		}, 100 + 5 * 60_000);
		expect(back.state).toMatchObject({ planner: "running-turn" });
		expect(step(back.state, { type: "tick" }, 100 + POOL_RUNNER_START_DEADLINE_MS).effects)
			.toEqual([]);
	});

	test("counts a build found running there after a restart, open or closing, and spends nothing under it (R1)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		// Its document's OS changed meanwhile: it closes before what runs there is known.
		let closing = step(restored, { type: "needs-changed", covered: false }, 1).state;
		expect(closing.vm).toBe("closing");
		let adopted = step(closing, { type: "adopt", kind: "run" }, 2).state;
		expect(adopted.runs).toBe(1);
		// Its Planner, read back and not attached again by its deadline, is ended again; the build
		// still runs: nothing is spent.
		let late = step(adopted, { type: "tick" }, POOL_RUNNER_RECOVERY_MS);
		expect(owed(late.state)).toEqual(["end-planner-copy"]);
		let ended = step(late.state, { type: "effect-done", effect: "end-planner-copy", ok: true }, 3);
		expect(ended.state.vm).toBe("closing");
		expect(ended.effects.map(effect => effect.type)).not.toContain("persist-spend");
		let done = step(ended.state, { type: "run-ended" }, POOL_RUNNER_RECOVERY_MS);
		expect(owed(done.state)).toEqual(["revoke-credentials", "persist-spend"]);
	});

	test("takes a Planner that attaches again with its last turn unsaved as unsaved: a close keeps it until it saves (R2)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let back = step(restored, { type: "planner-attached", saved: false }, 1).state;
		expect(back).toMatchObject({ planner: "idle", saved: false });
		let closing = step(back, { type: "needs-changed", covered: false }, 2);
		expect(closing.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		let week = step(closing.state, { type: "tick" }, 2 + WEEK);
		expect(week.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		let saved = step(week.state, { type: "saved", flushed: true }, 3 + WEEK);
		expect(saved.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
	});

	test("binds a turn running on a Planner that attaches again to a closing runner, and stops it only once that turn is saved (R3)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let closing = step(restored, { type: "needs-changed", covered: false }, 1).state;
		let back = step(closing, { type: "planner-attached", saved: true, turn: "running" }, 2);
		expect(back.state).toMatchObject({ vm: "closing", planner: "running-turn" });
		expect(back.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		let ended = step(back.state, { type: "turn-ended" }, 3).state;
		let saved = step(ended, { type: "saved", flushed: true }, 4);
		expect(saved.effects.map(effect => effect.type)).toContain("end-planner-copy");
	});

	test("spends nothing read back after a restart until what still runs there can have been adopted", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let closing = step(restored, { type: "needs-changed", covered: false }, 1).state;
		let back = step(closing, { type: "planner-attached", saved: true, turn: "idle" }, 2).state;
		let ended = step(back, { type: "effect-done", effect: "end-planner-copy", ok: true }, 2);
		expect(ended.state.vm).toBe("closing");
		expect(ended.effects.map(effect => effect.type)).not.toContain("persist-spend");
		let early = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS - 1);
		expect(owed(early.state)).toEqual([]);
		let late = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS);
		expect(owed(late.state)).toEqual(["revoke-credentials", "persist-spend"]);
	});

	test("stops a Planner that attaches again idle and saved to a runner closing after a restart, and spends the runner (R4)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let closing = step(restored, { type: "needs-changed", covered: false }, 1).state;
		let back = step(closing, { type: "planner-attached", saved: true, turn: "idle" }, 2);
		expect(back.effects.map(effect => effect.type)).toContain("end-planner-copy");
		let ended = step(back.state, { type: "effect-done", effect: "end-planner-copy", ok: true }, 3);
		let late = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS);
		expect(spendDone(late.state).state.vm).toBe("spent");
	});

	test("answers a drain, an undrain and a retirement itself, writing the drain mark to storage before it is so", () => {
		let open = run([[0, { ...LEASE, kind: "run" }]]).state;
		expect(step(open, { type: "retire-requested", draining: true }, 1).effects).toEqual([
			{ type: "answer", status: 409, error: "machine-leased" },
		]);
		let drained = step(spareRunner(true), { type: "drain-requested" }, 1);
		expect(drained.effects).toEqual([
			{ type: "persist-drain", draining: true },
			{ type: "answer", status: 204 },
		]);
		expect(step(spareRunner(true), { type: "retire-requested", draining: false }, 1).effects)
			.toEqual([{ type: "answer", status: 409, error: "machine-not-drained" }]);
		expect(step(drained.state, { type: "retire-requested", draining: true }, 2).effects).toEqual([
			{ type: "answer", status: 204 },
		]);
		// Not of another size: it stays drained, and nothing is written.
		expect(step(drained.state, { type: "undrain-requested", currentSize: false }, 3).effects)
			.toEqual([{ type: "answer", status: 204 }]);
		expect(step(drained.state, { type: "undrain-requested", currentSize: true }, 3).effects)
			.toEqual([{ type: "persist-drain", draining: false }, { type: "answer", status: 204 }]);
		// One whose spend isn't done is never retired.
		let spending = step(spareRunner(true), { type: "gone", why: "revoked" }, 4).state;
		expect(step(spending, { type: "retire-requested", draining: true }, 5).effects).toEqual([
			{ type: "answer", status: 409, error: "machine-leased" },
		]);
	});

	test("hears what is so now before it decides: a turn under way, and one that ended unsaved", () => {
		let facts = {
			connected: true,
			placed: true,
			stopping: false,
			here: true,
			attached: true,
			turnRunning: false,
			turnStarting: false,
			waiting: false,
			ranTurn: false,
			portable: false,
			runs: 0,
			runStarted: false,
			claimed: false,
			queued: false,
			revoked: false,
			drained: false,
			covered: true,
			signedIn: true,
		};
		// Read back after a restart, one that attaches again on a fresh link, which has run no turn,
		// is still taken as unsaved: its last turn may not have been.
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		expect(step(restored, { type: "observed", facts }, 1).state).toMatchObject({
			planner: "idle",
			saved: false,
		});
		expect(step(restored, { type: "observed", facts: { ...facts, portable: true } }, 1).state.saved)
			.toBe(true);
		let attached =
			step(run([[0, { ...LEASE, kind: "planner" }]]).state, { type: "observed", facts }, 1)
				.state;
		expect(attached).toMatchObject({ planner: "idle", saved: true });
		let running =
			step(attached, { type: "observed", facts: { ...facts, turnRunning: true } }, 2).state;
		expect(running.planner).toBe("running-turn");
		let unsaved = step(attached, { type: "observed", facts: { ...facts, ranTurn: true } }, 3).state;
		expect(unsaved).toMatchObject({ planner: "idle", saved: false });
		// Past its life, the turn under way is kept, and the unsaved one waits for its save.
		expect(step(running, { type: "tick" }, POOL_RUNNER_MAX_LIFE_MS).state)
			.toMatchObject({ vm: "closing", planner: "running-turn" });
		expect(
			step(unsaved, { type: "tick" }, POOL_RUNNER_MAX_LIFE_MS).effects.map(effect => effect.type),
		)
			.not.toContain("end-planner-copy");
	});

	test("adopts the Planner its connector reports only where it was read back after a restart and is still its document's", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		expect(adoptable(restored)).toBe(true);
		let closing = step(restored, { type: "needs-changed", covered: false }, 1).state;
		expect(step(closing, { type: "planner-reported" }, 2).effects).toEqual([
			{ type: "adopt-reported", lease: { key: "document:d", document: "d", userId: "u" } },
		]);
		let fresh = run([[0, { ...LEASE, kind: "planner" }]]).state;
		expect(step(fresh, { type: "planner-reported" }, 1).effects).toEqual([]);
	});

	test("says honestly what its machine gone dropped: files known unsaved, or, after a restart, files it couldn't tell were saved", () => {
		let known = run(turned()).state;
		expect(step(known, { type: "gone", why: "lost" }, 20).effects).toContainEqual({
			type: "notice",
			notice: "unsaved-dropped",
			why: "gone",
			document: "d",
		});
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let back = step(restored, { type: "planner-attached", saved: false }, 1).state;
		expect(step(back, { type: "gone", why: "revoked" }, 2).effects).toContainEqual({
			type: "notice",
			notice: "unconfirmed-dropped",
			why: "gone",
			document: "d",
		});
		// A turn of it that ends since is known unsaved; one flushed is saved.
		let ran = step(step(back, { type: "turn-started" }, 3).state, { type: "turn-ended" }, 4).state;
		expect(step(ran, { type: "gone", why: "away" }, 5).effects).toContainEqual(
			expect.objectContaining({ notice: "unsaved-dropped" }),
		);
		expect(step(back, { type: "saved", flushed: true }, 3).state.savedUnknown).toBeUndefined();
	});

	test("reads its Planner's saved state back as stored: saved, not saved, or not known", () => {
		let read = (plannerSaved?: boolean) =>
			restore({
				lease: { key: "document:d", document: "d", userId: "u", at: 0 },
				spent: false,
				draining: false,
				connected: true,
				...(plannerSaved === undefined ? {} : { plannerSaved }),
			}, 0);
		expect(read(true)).toMatchObject({ saved: true });
		expect(read(true).savedUnknown).toBeUndefined();
		expect(read(false)).toMatchObject({ saved: false });
		expect(read(false).savedUnknown).toBeUndefined();
		expect(read()).toMatchObject({ saved: false, savedUnknown: true });
		// One stored saved that attaches again on a fresh link is saved.
		expect(step(read(true), { type: "planner-attached", saved: true }, 1).state.saved).toBe(true);
	});

	test("closes a runner whose dispatched Planner hasn't attached by its start deadline, saying so, and is spent once its copy ends", () => {
		let leased = run([[0, { ...LEASE, kind: "planner" }]]).state;
		expect(step(leased, { type: "tick" }, POOL_RUNNER_START_DEADLINE_MS - 1).state.vm).toBe("open");
		let missed = step(leased, { type: "tick" }, POOL_RUNNER_START_DEADLINE_MS);
		expect(missed.state).toMatchObject({
			vm: "closing",
			closeWhy: "start-deadline",
			stopping: true,
		});
		expect(missed.effects.map(effect => effect.type)).toEqual([
			"announce",
			"end-planner-copy",
			"notice",
			"closed",
		]);
		expect(missed.effects).toContainEqual({
			type: "notice",
			notice: "start-deadline",
			document: "d",
		});
		let ended = step(
			missed.state,
			{ type: "effect-done", effect: "end-planner-copy", ok: true },
			1,
		);
		expect(owed(ended.state)).toEqual(["revoke-credentials", "persist-spend"]);
		// One that attaches in time keeps its runner past the deadline (on a runner whose release time
		// is longer); one read back after a restart has its own deadline.
		let attached = step(leased, { type: "planner-attached", saved: true }, 1).state;
		expect(
			step(
				attached,
				{ type: "tick" },
				POOL_RUNNER_START_DEADLINE_MS,
				POOL_RUNNER_RELEASE_MS.windows,
			)
				.state.vm,
		).toBe("open");
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		expect(step(restored, { type: "tick" }, POOL_RUNNER_START_DEADLINE_MS).state.closeWhy)
			.toBeUndefined();
	});

	test("closes a runner at once when its dispatched Planner's backend fails to start, as its deadline would, and nothing else", () => {
		let leased = run([[0, { ...LEASE, kind: "planner" }]]).state;
		let failed = step(leased, { type: "start-failed" }, 1);
		expect(failed.state).toMatchObject({ vm: "closing", closeWhy: "start-deadline" });
		// Its people are told it failed, not that it waited out its deadline.
		expect(failed.effects).toContainEqual({
			type: "notice",
			notice: "start-failed",
			document: "d",
		});
		// One that attached, or one read back after a restart, isn't closed by a failure said of it.
		let attached = step(leased, { type: "planner-attached", saved: true }, 1).state;
		expect(step(attached, { type: "start-failed" }, 2)).toMatchObject({
			state: { vm: "open" },
			effects: [],
		});
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		expect(step(restored, { type: "start-failed" }, 1).state.closeWhy).toBeUndefined();
		// A runner already closing hears it once.
		expect(step(failed.state, { type: "start-failed" }, 2).effects).toEqual([]);
	});
});

const BUILDER = { type: "lease", kind: "builder", builder: "b1" } as const;

describe("a pool builder", () => {
	test("is leased from a spare for one base build, written to storage first, and is no document's runner", () => {
		let { state, effects } = step(spareRunner(true), BUILDER, 5);
		expect(state).toMatchObject({ vm: "open", builder: { id: "b1", at: 5 }, runs: 1 });
		expect(effects).toEqual([{ type: "persist-lease", builder: "b1" }, { type: "announce" }]);
		expect(builderOf(state)).toBe("b1");
		expect(builds(state, "b1")).toBe(true);
		expect(builds(state, "b2")).toBe(false);
		expect(live(state)).toBe(true);
		// No launch, and no credential a document's launch is given, ever reaches it.
		expect(runnerLease(state)).toBeUndefined();
		expect(runnerDocument(state)).toBeUndefined();
		expect(holds(state, "document:d")).toBe(false);
		expect(admits(state)).toBe(false);
		expect(spare(state)).toBe(false);
		for (
			let event of [
				{ type: "admit", kind: "planner" },
				{ type: "admit", kind: "run" },
				{ type: "adopt", kind: "planner" },
				{ type: "adopt", kind: "run" },
				{ ...LEASE, kind: "planner" },
				{ ...LEASE, kind: "run" },
				{ ...BUILDER, builder: "b2" },
			] as RunnerEvent[]
		) {
			let next = step(state, event, 6);
			expect(next.state, event.type).toEqual(state);
			expect(next.effects, event.type).toEqual([]);
		}
	});

	test("is spent as soon as its one build ends, its credentials revoked first, and never takes anything again", () => {
		let leased = run([[0, BUILDER], [1, { type: "run-started" }]]).state;
		let ended = step(leased, { type: "run-ended" }, 600_000);
		expect(ended.state).toMatchObject({ vm: "closing", closeWhy: "built", runs: 0 });
		expect(owed(ended.state)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(ended.effects).toContainEqual({
			type: "closed",
			why: "built",
			builder: "b1",
			leasedMs: 600_000,
		});
		// The spend waits for the revocation.
		expect(
			step(ended.state, { type: "effect-done", effect: "persist-spend", ok: true }, 600_001).state
				.vm,
		).toBe("closing");
		let gone = spendDone(ended.state, 600_002).state;
		expect(gone.vm).toBe("spent");
		expect(builds(gone, "b1")).toBe(false);
		expect(live(gone)).toBe(false);
		for (
			let event of [BUILDER, { ...LEASE, kind: "planner" }, { type: "admit", kind: "run" }, {
				type: "tick",
			}] as RunnerEvent[]
		) {
			expect(step(gone, event, 600_003).state).toEqual(gone);
		}
	});

	test("isn't drained or retired while it builds, and a drain doesn't cut its build", () => {
		let leased = run([[0, BUILDER], [1, { type: "run-started" }]]).state;
		expect(step(leased, { type: "drain-requested" }, 2).effects).toEqual([{
			type: "answer",
			status: 409,
			error: "machine-leased",
		}]);
		expect(step(leased, { type: "retire-requested", draining: true }, 2).effects).toEqual([{
			type: "answer",
			status: 409,
			error: "machine-leased",
		}]);
		let late = run([
			[POOL_BUILDER_LIFE_MS - 3, { type: "tick" }],
			[POOL_BUILDER_LIFE_MS - 2, {
				type: "observed",
				facts: {
					connected: true,
					placed: false,
					stopping: false,
					here: false,
					attached: false,
					turnRunning: false,
					turnStarting: false,
					waiting: false,
					ranTurn: false,
					portable: false,
					runs: 0,
					runStarted: false,
					claimed: false,
					queued: false,
					revoked: false,
					drained: true,
					covered: false,
					signedIn: true,
				},
			}],
			[POOL_BUILDER_LIFE_MS - 1, { type: "tick" }],
		], leased).state;
		expect(late).toMatchObject({ vm: "open", runs: 1, pending: [] });
	});

	test("is let go when storage's clock says its lease ended, its build still going, as nothing it builds can be recorded then", () => {
		let leased = run([[0, BUILDER], [1, { type: "run-started" }]]).state;
		// Its hour up by this process's clock alone: it asks storage's, and stays meanwhile.
		expect(builderDue(leased, POOL_BUILDER_LIFE_MS - 1)).toBe(false);
		expect(builderDue(leased, POOL_BUILDER_LIFE_MS)).toBe(true);
		let due = run([[POOL_BUILDER_LIFE_MS, { type: "tick" }]], leased);
		expect(due.state).toMatchObject({ vm: "open", runs: 1 });
		expect(due.effects).toEqual([]);
		// Storage's clock says it still has 10 minutes: it runs to then, and isn't due till then.
		let later = step(
			due.state,
			{ type: "builder-lease", endsAt: POOL_BUILDER_LIFE_MS + 600_000 },
			POOL_BUILDER_LIFE_MS,
		)
			.state;
		expect(later).toMatchObject({ vm: "open", runs: 1 });
		expect(builderDue(later, POOL_BUILDER_LIFE_MS + 599_999)).toBe(false);
		expect(builderDue(later, POOL_BUILDER_LIFE_MS + 600_000)).toBe(true);
		// Storage's clock says it ended: let go.
		let ended = step(
			later,
			{ type: "builder-lease", ended: "over" },
			POOL_BUILDER_LIFE_MS + 600_000,
		);
		expect(ended.state).toMatchObject({ vm: "closing", closeWhy: "max-life", runs: 0 });
		expect(owed(ended.state)).toEqual(["revoke-credentials", "persist-spend"]);
		// Or that its base was recorded: built.
		expect(
			step(later, { type: "builder-lease", ended: "built" }, POOL_BUILDER_LIFE_MS + 600_000).state,
		)
			.toMatchObject({ vm: "closing", closeWhy: "built", runs: 0 });
		// Read back after a restart, the same: due an hour after the time it was read back with.
		let restored = restore({
			builder: { id: "b1", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 10);
		expect(builderDue(restored, POOL_BUILDER_LIFE_MS)).toBe(true);
		expect(step(restored, { type: "tick" }, POOL_BUILDER_LIFE_MS).state).toMatchObject({
			vm: "open",
		});
		// Read back as storage's clock says its lease already ended, the same at its first tick,
		// however early this process's clock is.
		let over = restore({
			builder: { id: "b1", at: 0, ended: "over" },
			spent: false,
			draining: false,
			connected: true,
		}, 10);
		let first = step(over, { type: "tick" }, 11);
		expect(first.state).toMatchObject({ vm: "closing", closeWhy: "max-life", runs: 0 });
		// Spent, as any builder read back, once the recovery time after the restart has passed.
		expect(owed(step(first.state, { type: "tick" }, 10 + POOL_RUNNER_RECOVERY_MS).state)).toEqual([
			"revoke-credentials",
			"persist-spend",
		]);
		// Read back with its base recorded before its machine was spent: built, at its first tick.
		let built = restore({
			builder: { id: "b1", at: 0, ended: "built" },
			spent: false,
			draining: false,
			connected: true,
		}, 10);
		expect(step(built, { type: "tick" }, 11).state).toMatchObject({
			vm: "closing",
			closeWhy: "built",
			runs: 0,
		});
	});

	test("ends with its machine: revoked, lost, or away past the recovery time, and owes only its spend", () => {
		let leased = run([[0, BUILDER], [1, { type: "run-started" }]]).state;
		let away = run([
			[2, { type: "disconnected" }],
			[2 + POOL_RUNNER_RECOVERY_MS, { type: "tick" }],
		], leased);
		expect(away.state).toMatchObject({ vm: "closing", closeWhy: "gone", gone: "away", runs: 0 });
		expect(owed(away.state)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(builds(away.state, "b1")).toBe(false);
		expect(away.effects).not.toContain("notice");
		expect(away.effects).not.toContain("requeue-or-report");
		let lost = step(leased, { type: "gone", why: "lost" }, 3).state;
		expect(owed(lost)).toEqual(["revoke-credentials", "persist-spend"]);
		// Its report after it is gone is for nothing: it holds its lease no more.
		expect(builds(lost, "b1")).toBe(false);
	});

	test("closes as a start that failed when its connector says its build made no base", () => {
		let leased = run([[0, BUILDER], [1, { type: "run-started" }]]).state;
		let failed = step(leased, { type: "build-failed" }, 2);
		expect(failed.state).toMatchObject({ vm: "closing", closeWhy: "start-deadline", runs: 0 });
		expect(owed(failed.state)).toEqual(["revoke-credentials", "persist-spend"]);
		expect(failed.effects.map(effect => effect.type)).not.toContain("notice");
		// A Planner's failed start says nothing of a builder's build, read back after a restart or not.
		expect(step(leased, { type: "start-failed" }, 2).state).toEqual(leased);
		let restored = restore({
			builder: { id: "b1", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 2);
		expect(step(restored, { type: "start-failed" }, 3).state).toEqual(restored);
		// Nor does a runner hear a builder's.
		let runner = run([[0, { ...LEASE, kind: "run" }]]).state;
		expect(step(runner, { type: "build-failed" }, 1).state).toEqual(runner);
	});

	test("comes back a builder after a restart, with no Planner, its build taken as still running", () => {
		let restored = restore({
			builder: { id: "b1", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 10);
		expect(restored).toMatchObject({ vm: "open", builder: { id: "b1", at: 0 }, planner: "none" });
		expect(builds(restored, "b1")).toBe(true);
		expect(runnerDocument(restored)).toBeUndefined();
		// Past every Planner's deadline, nothing of a Planner is ended there, and it isn't released.
		let later = run([
			[10 + POOL_RUNNER_RECOVERY_MS, { type: "tick" }],
			[10 + POOL_RUNNER_START_DEADLINE_MS, { type: "tick" }],
			[10 + POOL_RUNNER_RELEASE_MS.linux, { type: "tick" }],
		], restored);
		expect(later.state).toMatchObject({ vm: "open", runs: 1, pending: [] });
		expect(later.effects).toEqual([]);
		// Its build ending soon after the restart: spent once the recovery time has passed.
		let ended = step(restored, { type: "run-ended" }, 11).state;
		expect(ended).toMatchObject({ vm: "closing", closeWhy: "built", pending: [] });
		expect(owed(step(ended, { type: "tick" }, 10 + POOL_RUNNER_RECOVERY_MS).state)).toEqual([
			"revoke-credentials",
			"persist-spend",
		]);
		expect(
			restore({ builder: { id: "b1", at: 0 }, spent: true, draining: false, connected: true }, 10),
		)
			.toMatchObject({ vm: "spent", builder: { id: "b1" } });
	});
});

describe("a pool runner's two clocks", () => {
	const HOUR = 60 * 60_000;
	/** Feed events in turn, each at its time on the server's clock and on the monotonic clock. */
	function timed(events: Array<[number, number, RunnerEvent]>, from = spareRunner(true)) {
		let state = from;
		for (let [now, mono, event] of events) {
			state = step(state, event, now, POOL_RUNNER_RELEASE_MS.linux, mono).state;
		}
		return state;
	}

	test("never lets an idle Planner with files it hasn't saved go, however either clock steps", () => {
		let unsaved = timed([
			[0, 0, { ...LEASE, kind: "planner" }],
			[0, 0, { type: "planner-attached", saved: true }],
			[0, 0, { type: "turn-started" }],
			[0, 0, { type: "turn-ended" }],
		]);
		for (let [now, mono] of [[5 * HOUR, 60_000], [5 * HOUR, WEEK], [-HOUR, WEEK], [WEEK, WEEK]]) {
			let later = timed([[now, mono, { type: "tick" }]], unsaved);
			expect(later, `${now} ${mono}`).toMatchObject({ planner: "idle", saved: false });
			expect(later.pending, `${now} ${mono}`).toEqual([]);
		}
	});

	test("releases a quiet runner after its release time by the monotonic clock, and ends its life by the server's", () => {
		let quiet = timed([
			[0, 0, { ...LEASE, kind: "planner" }],
			[0, 0, { type: "planner-attached", saved: true }],
		]);
		expect(timed([[-2 * HOUR, POOL_RUNNER_RELEASE_MS.linux, { type: "tick" }]], quiet))
			.toMatchObject({
				closeWhy: "idle",
			});
		expect(timed([[2 * HOUR, 60_000, { type: "tick" }]], quiet)).toMatchObject({ vm: "open" });
		// Its lease's start is an instant storage keeps: its life runs on the server's clock.
		expect(timed([[POOL_RUNNER_MAX_LIFE_MS, 60_000, { type: "tick" }]], quiet)).toMatchObject({
			closeWhy: "max-life",
		});
	});

	test("a runner's release time comes from its connection's OS label and snapshotImages flag, and the longest when labels name no OS", () => {
		let minute = 60_000;
		expect(runnerReleaseTime(["os:linux", "arch:x64", "size:8"], undefined, true)).toBe(5 * minute);
		expect(runnerReleaseTime(["os:linux", "arch:x64", "size:8"], undefined, false)).toBe(
			30 * minute,
		);
		expect(runnerReleaseTime(["os:windows", "arch:x64", "size:8"], undefined, true)).toBe(
			30 * minute,
		);
		// No connection now, or labels that name no OS: Windows's time, the longest.
		expect(runnerReleaseTime(undefined, undefined, true)).toBe(30 * minute);
		expect(runnerReleaseTime(["arch:x64", "size:8"], undefined, true)).toBe(30 * minute);
		// An operator's time applies to every case.
		expect(runnerReleaseTime(["os:linux", "arch:x64", "size:8"], 7 * minute, true)).toBe(
			7 * minute,
		);
		expect(runnerReleaseTime(["os:linux", "arch:x64", "size:8"], 7 * minute, false)).toBe(
			7 * minute,
		);
		expect(runnerReleaseTime(undefined, 7 * minute, true)).toBe(7 * minute);
	});

	test("a clock that steps back never releases a quiet runner or ends its Planner sooner", () => {
		let leased = step(spareRunner(true), {
			type: "lease",
			key: "document:d",
			document: "d",
			userId: "u",
			kind: "planner",
		}, 10 * 60_000);
		let saved = step(leased.state, { type: "planner-attached", saved: true }, 10 * 60_000);
		for (let at of [10 * 60_000 - 60 * 60_000, 10 * 60_000 - 1]) {
			let ticked = step(saved.state, { type: "tick" }, at, 5 * 60_000);
			expect(ticked.state.vm, String(at)).toBe("open");
			expect(ticked.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		}
		let running = step(saved.state, { type: "turn-begin" }, 10 * 60_000);
		let back = step(running.state, { type: "tick" }, 10 * 60_000 - 60 * 60_000, 5 * 60_000);
		expect(back.state).toMatchObject({ vm: "open", planner: "running-turn" });
		expect(back.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
	});
});
