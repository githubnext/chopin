import { expect, test } from "bun:test";
import { staleReadyInstruction, staleReadyTurn, StaleReadyWake } from "./plan-state-wake";

import type { Plan } from "../plan/service";
import type { PlanState } from "./plan-state";

let ready = (revision: number): PlanState => ({
	state: "ready",
	revision,
	reason: "Spec and tests are in",
	by: { kind: "planner" },
	at: "2026-12-01T10:00:00.000Z",
	seq: 1,
	keys: ["k"],
});

/** A document whose plan and Planner the test moves by hand, and a clock it moves by hand. */
function harness(initial: { state?: PlanState; revision: number }) {
	let doc = { ...initial };
	let working = false;
	let available = true;
	let clock = 0;
	let timers: Array<{ at: number; action: () => void; cancelled: boolean }> = [];
	let started: string[] = [];
	let make = () =>
		new StaleReadyWake({
			read: async () => ({ ...doc }),
			busy: () => working,
			start: async (_id, compose) => {
				if (!available) return false;
				let turn = compose({ planState: doc.state, revision: doc.revision } as Plan);
				if (turn) started.push(turn.text);
				return !!turn;
			},
			debounceMs: 30_000,
			spacingMs: 300_000,
			now: () => clock,
			after: (delay, action) => {
				let timer = { at: clock + delay, action, cancelled: false };
				timers.push(timer);
				return () => {
					timer.cancelled = true;
				};
			},
		});
	let wake = make();
	return {
		doc,
		get wake() {
			return wake;
		},
		started,
		set working(value: boolean) {
			working = value;
		},
		/** Whether the document has a Planner to ask. */
		set available(value: boolean) {
			available = value;
		},
		/** The server restarts: what the wake waited on is gone, and so are its timers. */
		restart() {
			for (let timer of timers) timer.cancelled = true;
			wake = make();
		},
		/** Move the clock on, running every timer due by then. */
		async advance(ms: number) {
			clock += ms;
			for (let timer of timers.filter(item => !item.cancelled && item.at <= clock)) {
				timer.cancelled = true;
				timer.action();
				await Bun.sleep(0);
			}
		},
		edit(author?: string) {
			doc.revision += 1;
			wake.schedule({
				channelId: "d",
				revision: doc.revision,
				source: "",
				sourceHash: "",
				...(author ? { author } : {}),
			});
		},
	};
}

test("a person's edit to a ready plan asks its Planner to check it once the edits stop", async () => {
	let h = harness({ state: ready(5), revision: 5 });
	h.edit("ana");
	await h.advance(20_000);
	h.edit("ana");
	await h.advance(20_000);
	expect(h.started).toEqual([]);
	await h.advance(10_000);
	expect(h.started).toEqual([staleReadyInstruction(5, 7)]);
	expect(h.started[0]).toContain("marked ready at revision 5");
	expect(h.started[0]).toContain("Draft again at revision 7");
	expect(h.started[0]).toContain("Don't start a build.");
	expect(h.wake.checking("d", 7)).toBe(true);
	expect(h.wake.checking("d", 8)).toBe(false);
});

test("an edit Chopin's own agent wrote wakes nobody", async () => {
	let h = harness({ state: ready(5), revision: 5 });
	h.edit();
	await h.advance(60_000);
	expect(h.started).toEqual([]);
});

test("a plan marked ready again, a draft, or never marked wakes nobody", async () => {
	for (
		let state of [
			undefined,
			{ ...ready(5), state: "draft" as const },
		]
	) {
		let h = harness({ ...(state ? { state } : {}), revision: 5 });
		h.edit("ana");
		await h.advance(60_000);
		expect(h.started).toEqual([]);
	}
	let h = harness({ state: ready(5), revision: 5 });
	h.edit("ana");
	h.doc.state = ready(6);
	await h.advance(60_000);
	expect(h.started).toEqual([]);
});

test("the wake waits for a working Planner to finish", async () => {
	let h = harness({ state: ready(5), revision: 5 });
	h.working = true;
	h.edit("ana");
	await h.advance(30_000);
	expect(h.started).toEqual([]);
	h.working = false;
	await h.advance(30_000);
	expect(h.started).toHaveLength(1);
});

test("a revision is asked about once, and wakes of one document are spaced apart", async () => {
	let h = harness({ state: ready(5), revision: 5 });
	h.edit("ana");
	await h.advance(30_000);
	expect(h.started).toHaveLength(1);
	// The same revision again, as when a person's edit was persisted twice, asks nothing more.
	h.wake.schedule({ channelId: "d", revision: 6, source: "", sourceHash: "", author: "ana" });
	await h.advance(30_000);
	expect(h.started).toHaveLength(1);
	// A later edit asks again, but not before five minutes after the last time.
	h.edit("ana");
	await h.advance(30_000);
	expect(h.started).toHaveLength(1);
	await h.advance(240_000);
	expect(h.started).toEqual([staleReadyInstruction(5, 6), staleReadyInstruction(5, 7)]);
});

test("the turn names the revisions and is spent once the plan is marked again", () => {
	let plan = { planState: ready(3), revision: 4 } as Plan;
	let turn = staleReadyTurn("d", plan)!;
	expect(turn.about?.notice).toBe("plan-state-wake:d:4");
	expect(turn.about?.spent?.()).toBe(false);
	plan.planState = ready(4);
	expect(turn.about?.spent?.()).toBe(true);
	expect(staleReadyTurn("d", plan)).toBeUndefined();
});

test("a check lost to a restart, or a Planner that wasn't there, is made up for once a Planner is available", async () => {
	let h = harness({ state: ready(5), revision: 5 });
	h.edit("ana");
	await h.advance(10_000);
	h.restart();
	await h.advance(60_000);
	expect(h.started).toEqual([]);
	h.wake.check("d");
	await h.advance(30_000);
	expect(h.started).toEqual([staleReadyInstruction(5, 6)]);

	let away = harness({ state: ready(2), revision: 2 });
	away.available = false;
	away.edit("ana");
	await away.advance(30_000);
	expect(away.started).toEqual([]);
	expect(away.wake.checking("d", 3)).toBe(false);
	away.available = true;
	away.wake.check("d");
	await away.advance(30_000);
	expect(away.started).toEqual([staleReadyInstruction(2, 3)]);
});
