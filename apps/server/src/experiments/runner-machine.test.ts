import { describe, expect, test } from "bun:test";
import {
	live,
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_MAXLIFE_SAVE_MS,
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_RELEASE_MS,
	POOL_RUNNER_SWITCH_SAVE_MS,
	POOL_RUNNER_UNSAVED_MS,
	restore,
	spareRunner,
	step,
} from "./runner-machine";

import type { RunnerEffect, RunnerEvent, RunnerState } from "./runner-machine";

const LEASE = { type: "lease", key: "document:d", document: "d", userId: "u" } as const;

/** Feed events in turn, each at its time: the state after, and every effect in order. */
function run(events: Array<[number, RunnerEvent]>, from: RunnerState = spareRunner(true)) {
	let state = from;
	let effects: RunnerEffect["type"][] = [];
	for (let [now, event] of events) {
		let next = step(state, event, now);
		state = next.state;
		effects.push(...next.effects.map(effect => effect.type));
	}
	return { state, effects };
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
	test("is leased in storage before anything is offered, and is its document's until spent", () => {
		let { state, effects } = run([[0, { ...LEASE, kind: "run" }]]);
		expect(effects[0]).toBe("persist-lease");
		expect(state).toMatchObject({ vm: "open", runs: 1, lease: { key: "document:d" } });
		expect(live(state)).toBe(true);
	});

	test("is released after 10 minutes with nothing of its document to do: its Planner's copy ends first, and only then is it spent", () => {
		let events: Array<[number, RunnerEvent]> = [
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "tick" }],
		];
		let early = run([...events, [POOL_RUNNER_RELEASE_MS - 1, { type: "tick" }]]);
		expect(early.state.vm).toBe("open");
		// It closes as it is released, so nothing is admitted while the copy ends.
		let released = run([...events, [POOL_RUNNER_RELEASE_MS, { type: "tick" }]]);
		expect(released.state).toMatchObject({ vm: "closing", closeWhy: "idle", stopping: true });
		expect(released.effects).toContain("end-planner-copy");
		expect(released.effects).toContain("released");
		expect(released.effects).not.toContain("persist-spend");
		expect(step(released.state, { type: "admit", kind: "run" }, 0).state.runs).toBe(0);
		// A failed end spends nothing; it is ended again.
		let failed = step(released.state, { type: "copy-ended", ok: false, launch: "planner" }, 0);
		expect(failed.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		expect(failed.state.vm).toBe("closing");
		let ended = step(failed.state, { type: "copy-ended", ok: true, launch: "planner" }, 0);
		expect(ended.state.vm).toBe("spent");
		expect(ended.effects.map(effect => effect.type)).toEqual([
			"revoke-credentials",
			"persist-spend",
			"announce",
		]);
	});

	test("counts a Planner that has run no turn as saved: an OS switch stops it at once (C2)", () => {
		let { state, effects } = run([
			[0, { ...LEASE, kind: "planner" }],
			[0, { type: "planner-attached", saved: true }],
			[1, { type: "os-changed", covered: false }],
			[1, { type: "copy-ended", ok: true, launch: "planner" }],
		]);
		expect(effects).toContain("end-planner-copy");
		expect(state.vm).toBe("spent");
	});

	test("stops a closing runner's Planner that never saves after the bound for why it closes, saying what was dropped", () => {
		for (
			let [why, event, bound] of [
				["os-switch", { type: "os-changed", covered: false }, POOL_RUNNER_SWITCH_SAVE_MS],
				["max-life", { type: "tick" }, POOL_RUNNER_MAXLIFE_SAVE_MS],
				["drain", { type: "drained" }, POOL_RUNNER_MAXLIFE_SAVE_MS],
			] as const
		) {
			let at = why === "max-life" ? POOL_RUNNER_MAX_LIFE_MS : 20;
			let closed = run([...turned(), [at, event]]);
			expect(closed.state, why).toMatchObject({ vm: "closing", closeWhy: why, stopping: false });
			let before = step(closed.state, { type: "tick" }, 10 + bound - 1);
			expect(before.state.stopping, why).toBe(false);
			let after = step(closed.state, { type: "tick" }, 10 + bound);
			expect(after.effects.map(effect => effect.type), why).toEqual([
				"end-planner-copy",
				"notice",
			]);
		}
	});

	test("leaves an open runner's idle Planner whose turn isn't saved for 4 hours, then releases it, saying what was dropped", () => {
		let held = run([...turned(), [10 + POOL_RUNNER_UNSAVED_MS - 1, { type: "tick" }]]);
		expect(held.state.vm).toBe("open");
		let { state, effects } = run([...turned(), [10 + POOL_RUNNER_UNSAVED_MS, { type: "tick" }]]);
		expect(state).toMatchObject({ vm: "closing", closeWhy: "idle" });
		expect(effects.slice(-4)).toEqual(["announce", "end-planner-copy", "notice", "released"]);
	});

	test("starts no turn while it closes, and holds one asked: its Planner stops once saved (g, C1)", () => {
		let closing = run([...turned(), [20, { type: "os-changed", covered: false }]]).state;
		let asked = step(closing, { type: "turn-asked" }, 21);
		expect(asked.effects.map(effect => effect.type)).toEqual(["hold-turn"]);
		expect(step(asked.state, { type: "turn-started" }, 22).state.planner).toBe("idle");
		let saved = step(asked.state, { type: "saved", flushed: true }, 23);
		expect(saved.effects.map(effect => effect.type)).toContain("end-planner-copy");
	});

	test("is never spent under a running build, but once it ends", () => {
		let closing = run([
			[0, { ...LEASE, kind: "run" }],
			[1, { type: "run-started" }],
			[2, { type: "os-changed", covered: false }],
		]);
		expect(closing.state.vm).toBe("closing");
		expect(closing.effects).not.toContain("persist-spend");
		let ended = step(closing.state, { type: "run-ended" }, 3);
		expect(ended.state.vm).toBe("spent");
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
			let failed = step(gone.state, { type: "copy-ended", ok: false, launch: "planner" }, 3);
			expect(live(failed.state), why).toBe(true);
			let planner = step(failed.state, { type: "copy-ended", ok: true, launch: "planner" }, 4);
			expect(live(planner.state), why).toBe(true);
			let both = step(planner.state, { type: "copy-ended", ok: true, launch: "run" }, 5);
			expect(both.state.vm, why).toBe("spent");
			expect(both.effects.map(effect => effect.type), why).toEqual([
				"revoke-credentials",
				"persist-spend",
				"announce",
			]);
		}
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
		}, 100);
		expect(restored).toMatchObject({ vm: "open", planner: "starting", restoredAt: 100 });
		// Nothing of it is spent, released or admitted before the copy is ended again.
		let early = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS - 1);
		expect(early.effects).toEqual([]);
		let late = step(restored, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS);
		expect(late.effects.map(effect => effect.type)).toEqual(["end-planner-copy"]);
		let ended = step(late.state, { type: "copy-ended", ok: true, launch: "planner" }, 200_000);
		expect(ended.state).toMatchObject({ vm: "open", planner: "none" });
		expect(step(ended.state, { type: "admit", kind: "planner" }, 200_001).state.planner)
			.toBe("starting");
		// One that attaches again in time stays.
		let back = step(restored, { type: "planner-attached", saved: true }, 101);
		expect(back.state).toMatchObject({ planner: "idle" });
		expect(step(back.state, { type: "tick" }, 100 + POOL_RUNNER_RECOVERY_MS).effects).toEqual([]);
	});

	test("counts a build found running there after a restart, open or closing, and spends nothing under it (R1)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		// Its document's OS changed meanwhile: it closes before what runs there is known.
		let closing = step(restored, { type: "os-changed", covered: false }, 1).state;
		expect(closing.vm).toBe("closing");
		let adopted = step(closing, { type: "adopt", kind: "run" }, 2).state;
		expect(adopted.runs).toBe(1);
		// Its Planner, read back, is ended again; the build still runs: nothing is spent.
		let ended = step(adopted, { type: "copy-ended", ok: true, launch: "planner" }, 3);
		expect(ended.state.vm).toBe("closing");
		expect(ended.effects.map(effect => effect.type)).not.toContain("persist-spend");
		let done = step(ended.state, { type: "run-ended" }, POOL_RUNNER_RECOVERY_MS);
		expect(done.state.vm).toBe("spent");
	});

	test("takes a Planner that attaches again with its last turn unsaved as unsaved: a close drops its files saying so (R2)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let back = step(restored, { type: "planner-attached", saved: false }, 1).state;
		expect(back).toMatchObject({ planner: "idle", saved: false });
		let closing = step(back, { type: "os-changed", covered: false }, 2);
		expect(closing.effects.map(effect => effect.type)).not.toContain("end-planner-copy");
		let bound = step(closing.state, { type: "tick" }, 2 + POOL_RUNNER_SWITCH_SAVE_MS);
		expect(bound.effects.map(effect => effect.type)).toEqual(["end-planner-copy", "notice"]);
	});

	test("binds a turn running on a Planner that attaches again to a closing runner, and stops it only once that turn is saved (R3)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let closing = step(restored, { type: "os-changed", covered: false }, 1).state;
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
		let closing = step(restored, { type: "os-changed", covered: false }, 1).state;
		let ended = step(closing, { type: "copy-ended", ok: true, launch: "planner" }, 2);
		expect(ended.state.vm).toBe("closing");
		expect(ended.effects.map(effect => effect.type)).not.toContain("persist-spend");
		let early = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS - 1);
		expect(early.state.vm).toBe("closing");
		let late = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS);
		expect(late.state.vm).toBe("spent");
	});

	test("stops a Planner that attaches again idle and saved to a runner closing after a restart, and spends the runner (R4)", () => {
		let restored = restore({
			lease: { key: "document:d", document: "d", userId: "u", at: 0 },
			spent: false,
			draining: false,
			connected: true,
		}, 0);
		let closing = step(restored, { type: "os-changed", covered: false }, 1).state;
		let back = step(closing, { type: "planner-attached", saved: true, turn: "idle" }, 2);
		expect(back.effects.map(effect => effect.type)).toContain("end-planner-copy");
		let ended = step(back.state, { type: "copy-ended", ok: true, launch: "planner" }, 3);
		let spent = step(ended.state, { type: "tick" }, POOL_RUNNER_RECOVERY_MS);
		expect(spent.state.vm).toBe("spent");
	});
});
