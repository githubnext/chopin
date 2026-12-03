import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { workPhase } from "./model";
import { runningDrawn, settleWork, WORK_DWELL_MS, WORK_HOLD_MS } from "./steady-work";

import type { Chat } from "@chopin/protocol";
import type { WorkPhase } from "./model";
import type { SteadyWork, WorkReport } from "./steady-work";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

type Drawn = { at: number; phase: WorkPhase | undefined };

/**
 * The active turn reported to the row as `useSteadyWork` reports it: each report settles at once,
 * and a timer asks again when words wait, with whatever was last reported. `drawn` is every change
 * to what the row draws, timed from the start.
 */
function row() {
	let start = performance.now();
	let state: SteadyWork | undefined;
	let latest: WorkReport | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let drawn: Drawn[] = [];
	let ask = () => {
		clearTimeout(timer);
		timer = undefined;
		let now = performance.now();
		let before = state;
		let next = settleWork(state, latest, now);
		state = next.state;
		if (!drawn.length || before?.shown !== state?.shown || before?.turn !== state?.turn) {
			drawn.push({ at: now - start, phase: state?.shown });
		}
		if (next.wake !== undefined) timer = setTimeout(ask, next.wake - now);
	};
	return {
		drawn,
		report(report: WorkReport | undefined) {
			latest = report;
			ask();
		},
		wait(ms: number) {
			jest.advanceTimersByTime(ms);
		},
	};
}

/** A turn's calls, reported through `workPhase` as Chat reads them from its tool frames. */
function turn(view = row(), id = "turn-1") {
	let tools: Chat.Activity[] = [];
	let report = () => view.report({ turn: id, phase: workPhase(tools, false, true, false)! });
	report();
	let call = (name: string, runs: number, status: "done" | "failed" = "done") => {
		let call = `call-${tools.length + 1}`;
		tools = [...tools, { id: call, name, status: "running" }];
		report();
		view.wait(runs);
		tools = tools.map(tool => tool.id === call ? { ...tool, status } : tool);
		report();
	};
	return {
		...view,
		call,
		/** `count` calls, one every `every` ms, each running for `runs` ms. */
		burst(count: number, every = 30, runs = 15, names = ["read_plan"]) {
			for (let index = 0; index < count; index++) {
				call(names[index % names.length]!, runs);
				view.wait(every - runs);
			}
		},
		/** The next turn, straight after this one, as a message waiting in line starts it. */
		next(id: string) {
			return turn(view, id);
		},
		end() {
			view.report(undefined);
		},
	};
}

function changes(drawn: Drawn[]): number {
	return drawn.length - 1;
}

describe("the working row through a burst of quick calls", () => {
	test("draws one phase for the whole burst, and says it paused only once the burst is over", () => {
		let work = turn();
		work.wait(2_000);
		work.burst(20);
		work.wait(1_500);

		expect(work.drawn).toEqual([
			{ at: 0, phase: "Getting oriented" },
			{ at: 2_000, phase: "Gathering context" },
			// The last call ends at 2,585 and the row may change again from 3,200.
			{ at: 3_200, phase: "Reviewing the next step" },
		]);
	});

	test("keeps its words through a pause shorter than the hold", () => {
		let work = turn();
		work.wait(2_000);
		work.burst(20);
		work.wait(WORK_HOLD_MS - 100);
		work.burst(20);

		expect(work.drawn.map(item => item.phase)).toEqual(["Getting oriented", "Gathering context"]);
	});

	test("says it paused once in a pause longer than the hold, then carries on", () => {
		let work = turn();
		work.wait(2_000);
		work.burst(20);
		work.wait(2_000);
		work.burst(20);
		work.wait(1_500);

		expect(work.drawn).toEqual([
			{ at: 0, phase: "Getting oriented" },
			{ at: 2_000, phase: "Gathering context" },
			{ at: 3_200, phase: "Reviewing the next step" },
			// Said as the second burst starts, the pause having been drawn for the dwell.
			{ at: 4_600, phase: "Gathering context" },
			{ at: 5_800, phase: "Reviewing the next step" },
		]);
	});

	test("changes its words no faster than the dwell when calls of different kinds alternate", () => {
		let work = turn();
		work.burst(200, 30, 15, ["read_plan", "edit_plan", "run_command"]);

		let times = work.drawn.map(item => item.at);
		for (let index = 1; index < times.length; index++) {
			expect(times[index]! - times[index - 1]!).toBeGreaterThanOrEqual(WORK_DWELL_MS);
		}
		expect(work.drawn.map(item => item.phase)).not.toContain("Reviewing the next step");
		// Twenty calls a second: drawn as reported, 400 changes in six seconds.
		expect(changes(work.drawn)).toBeLessThanOrEqual(5);
	});

	test("keeps its words when a call in the burst fails", () => {
		let work = turn();
		work.wait(2_000);
		for (let index = 0; index < 10; index++) {
			work.call("read_plan", 15, index === 4 ? "failed" : "done");
			work.wait(15);
		}

		expect(work.drawn.map(item => item.phase)).toEqual(["Getting oriented", "Gathering context"]);
	});
});

describe("a wait on a person", () => {
	test("is said the moment the turn asks, inside the dwell, and the scribble returns at the answer", () => {
		let work = turn();
		work.wait(2_000);
		work.call("read_plan", 15);
		work.call("ask", 5_000);

		expect(work.drawn).toEqual([
			{ at: 0, phase: "Getting oriented" },
			{ at: 2_000, phase: "Gathering context" },
			// Asked 15ms after the words changed: said at once all the same.
			{ at: 2_015, phase: "Waiting for an answer" },
			// The answer, then nothing running yet: busy again, at once.
			{ at: 7_015, phase: "Reviewing the next step" },
		]);
	});

	test("is said at once as the turn starts asking", () => {
		let work = turn();
		work.call("ask", 5_000);

		expect(work.drawn[1]).toEqual({ at: 0, phase: "Waiting for an answer" });
	});
});

describe("the start and end of a turn", () => {
	test("a turn that follows another directly says its own start at once", () => {
		let first = turn();
		first.wait(2_000);
		first.call("read_plan", 15);
		first.wait(75);
		first.next("turn-2");

		// The first turn's words changed 90ms before; the second turn is not made to wait them out.
		expect(first.drawn.slice(-2)).toEqual([
			{ at: 2_000, phase: "Gathering context" },
			{ at: 2_090, phase: "Getting oriented" },
		]);
	});

	test("a turn that follows another directly and asks at once says so at once", () => {
		let first = turn();
		first.wait(2_000);
		first.call("edit_plan", 15);
		first.next("turn-2").call("ask", 1_000);

		expect(first.drawn.slice(-3)).toEqual([
			{ at: 2_015, phase: "Getting oriented" },
			{ at: 2_015, phase: "Waiting for an answer" },
			{ at: 3_015, phase: "Reviewing the next step" },
		]);
	});

	test("clears the row at once, inside the dwell and the hold, and leaves no timer", () => {
		let work = turn();
		work.wait(2_000);
		work.burst(5);
		work.call("read_plan", 15);
		work.end();

		expect(work.drawn.at(-1)).toEqual({ at: 2_000 + 5 * 30 + 15, phase: undefined });
		expect(jest.getTimerCount()).toBe(0);
	});

	test("clears the row at once when the turn fails mid-burst, and the next turn starts afresh", () => {
		let work = turn();
		work.burst(5);
		work.end();
		work.next("turn-2");

		expect(work.drawn.slice(-2)).toEqual([
			{ at: 150, phase: undefined },
			{ at: 150, phase: "Getting oriented" },
		]);
		expect(jest.getTimerCount()).toBe(0);
	});
});

const PHASES: WorkPhase[] = [
	"Getting oriented",
	"Gathering context",
	"Waiting for an answer",
	"Making changes",
	"Working through the request",
	"Writing a response",
	"Reviewing the next step",
];

/** A small seeded generator, so a failing script can be played again. */
function random(seed: number) {
	return () => {
		seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
		return seed / 2_147_483_648;
	};
}

function waits(phase: WorkPhase | undefined): boolean {
	return phase === "Waiting for an answer";
}

/** A random report: now and then no turn, now and then the next turn, else a random phase. */
function reporting(next: () => number) {
	let turns = 1;
	return (): WorkReport | undefined => {
		if (next() < 0.02) return undefined;
		if (next() < 0.02) turns++;
		return { turn: `turn-${turns}`, phase: PHASES[Math.floor(next() * PHASES.length)]! };
	};
}

describe("settleWork", () => {
	test("asked twice at the same moment says the same thing", () => {
		let next = random(7);
		let report = reporting(next);
		let state: SteadyWork | undefined;
		let now = 0;
		for (let step = 0; step < 2_000; step++) {
			now += Math.floor(next() * 400);
			let reported = report();
			let once = settleWork(state, reported, now);
			expect(settleWork(once.state, reported, now)).toEqual(once);
			state = once.state;
		}
	});

	test("holds its rules over any order of reports", () => {
		for (let seed = 1; seed <= 50; seed++) {
			let next = random(seed);
			let report = reporting(next);
			let state: SteadyWork | undefined;
			let now = 0;
			let raw: WorkReport | undefined;
			// Since when the turn has reported, without a break, that it sits between steps.
			let reviewingSince: number | undefined;
			let check = (after: SteadyWork | undefined) => {
				let before = state;
				state = after;
				// No turn: nothing drawn, at once.
				if (raw === undefined) return expect(after).toBeUndefined();
				expect(after!.turn).toBe(raw.turn);
				// The scribble is drawn exactly while the turn is busy: a wait is said at once, and
				// so is work after it.
				expect(waits(after!.shown)).toBe(waits(raw.phase));
				// A new turn says what it reports at once.
				if (before?.turn !== raw.turn) expect(after!.shown).toBe(raw.phase);
				if (before?.turn === raw.turn && after!.shown !== before.shown) {
					// Words change only to what the turn reports, no sooner than the dwell but for a
					// wait coming or going, and to a pause only once it has lasted the hold.
					expect(after!.shown).toBe(raw.phase);
					if (!waits(before.shown) && !waits(after!.shown)) {
						expect(now - before.shownAt).toBeGreaterThanOrEqual(WORK_DWELL_MS);
					}
					if (after!.shown === "Reviewing the next step" && !waits(before.shown)) {
						expect(now - reviewingSince!).toBeGreaterThanOrEqual(WORK_HOLD_MS);
					}
				}
				// What the turn has reported for the dwell is what is drawn.
				if (now - after!.latestAt >= WORK_DWELL_MS) expect(after!.shown).toBe(raw.phase);
			};
			for (let step = 0; step < 400; step++) {
				let gap = next() < 0.8 ? Math.floor(next() * 40) : Math.floor(next() * 2_000);
				let reported = report();
				// The row's timer asks again at each wake it was given before the next report.
				for (let wake = settleWork(state, raw, now).wake; wake !== undefined;) {
					expect(wake).toBeGreaterThan(now);
					expect(wake - now).toBeLessThanOrEqual(WORK_DWELL_MS);
					if (wake > now + gap) break;
					gap -= wake - now;
					now = wake;
					let settled = settleWork(state, raw, now);
					check(settled.state);
					wake = settled.wake;
				}
				now += gap;
				let between = reported?.phase === "Reviewing the next step";
				let still = between && raw?.phase === "Reviewing the next step"
					&& raw.turn === reported!.turn;
				reviewingSince = !between ? undefined : still ? reviewingSince : now;
				raw = reported;
				check(settleWork(state, raw, now).state);
			}
		}
	});
});

describe("a call's own line", () => {
	test("draws a call running only once it has run for the hold", () => {
		expect(runningDrawn(undefined, 100)).toEqual({ drawn: false });
		expect(runningDrawn(1_000, 1_000)).toEqual({ drawn: false, wake: 1_000 + WORK_HOLD_MS });
		expect(runningDrawn(1_000, 1_000 + WORK_HOLD_MS - 1)).toEqual({
			drawn: false,
			wake: 1_000 + WORK_HOLD_MS,
		});
		expect(runningDrawn(1_000, 1_000 + WORK_HOLD_MS)).toEqual({ drawn: true });
	});
});
