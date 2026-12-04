import { describe, expect, test } from "bun:test";

import {
	CLOSED,
	leasable,
	POOL_START_BREAKER_BACKOFF_MS,
	POOL_START_BREAKER_MAX_BACKOFF_MS,
	step,
	view,
} from "./start-breaker";

import type { StartBreaker, StartBreakerEvent } from "./start-breaker";

/** The breaker after `events`, each at its time, from closed. */
function after(events: Array<[number, StartBreakerEvent]>, from: StartBreaker = CLOSED) {
	let state = from;
	let changes: string[] = [];
	for (let [now, event] of events) {
		let stepped = step(state, event, now);
		state = stepped.state;
		if (stepped.change) changes.push(stepped.change);
	}
	return { state, changes };
}

const miss = (document: string, machine: string): StartBreakerEvent => ({
	type: "miss",
	document,
	machine,
});

describe("the pool's start breaker", () => {
	test("opens on the third Planner in a row that fails, each for a document of its own on a runner of its own", () => {
		let two = after([[0, miss("a", "m1")], [1, miss("b", "m2")]]);
		expect(two.state.phase).toBe("closed");
		expect(leasable(two.state, "c")).toBe(true);
		let three = after([[2, miss("c", "m3")]], two.state);
		expect(three.changes).toEqual(["opened"]);
		expect(three.state).toEqual({
			phase: "open",
			openedAt: 2,
			retryAt: 2 + POOL_START_BREAKER_BACKOFF_MS,
			backoffMs: POOL_START_BREAKER_BACKOFF_MS,
		});
		expect(leasable(three.state, "d")).toBe(false);
	});

	test("counts one document missing on several runners once, and one runner once", () => {
		let state = after([
			[0, miss("a", "m1")],
			[1, miss("a", "m2")],
			[2, miss("a", "m3")],
			[3, miss("b", "m4")],
		]).state;
		expect(state.phase).toBe("closed");
		expect(after([[4, miss("c", "m5")]], state).changes).toEqual(["opened"]);
	});

	test("starts the count again once a Planner attaches anywhere", () => {
		let state = after([[0, miss("a", "m1")], [1, miss("b", "m2")], [2, { type: "attach" }]]).state;
		expect(state).toEqual(CLOSED);
		expect(after([[3, miss("c", "m3")], [4, miss("d", "m4")]], state).state.phase).toBe("closed");
	});

	test("turns half-open once its wait is up, lets one Planner try, and closes when a Planner attaches", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		expect(step(open, { type: "probe-due" }, POOL_START_BREAKER_BACKOFF_MS - 1).state).toBe(open);
		let half = step(open, { type: "probe-due" }, POOL_START_BREAKER_BACKOFF_MS);
		expect(half.change).toBe("half-open");
		expect(leasable(half.state, "d")).toBe(true);
		let trying = step(half.state, { type: "try", document: "d" }, POOL_START_BREAKER_BACKOFF_MS);
		expect(leasable(trying.state, "d")).toBe(true);
		expect(leasable(trying.state, "e")).toBe(false);
		expect(view(trying.state)).toEqual({
			state: "half-open",
			openedAt: new Date(0).toISOString(),
			retryAt: new Date(POOL_START_BREAKER_BACKOFF_MS).toISOString(),
			probing: true,
		});
		// A second Planner taking a runner then isn't a second try.
		expect(step(trying.state, { type: "try", document: "e" }, 0).state).toBe(trying.state);
		let closed = step(trying.state, { type: "attach" }, POOL_START_BREAKER_BACKOFF_MS + 1);
		expect(closed).toEqual({ state: CLOSED, change: "closed" });
		expect(view(closed.state)).toEqual({ state: "closed" });
	});

	test("opens again, waiting twice as long, when its try fails too, up to an hour; another's miss changes nothing", () => {
		let state = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		let now = 0;
		let waits: number[] = [];
		for (let round = 0; round < 6; round++) {
			now = state.phase === "closed" ? now : state.retryAt;
			state = after([[now, { type: "probe-due" }], [now, { type: "try", document: "p" }]], state)
				.state;
			// A miss of a document that isn't its try, as one placed before it opened, counts for nothing.
			expect(step(state, miss("q", "m9"), now).state).toBe(state);
			let failed = step(state, miss("p", `m${round}`), now);
			expect(failed.change).toBe("reopened");
			state = failed.state;
			if (state.phase !== "closed") waits.push(state.retryAt - now);
		}
		expect(waits).toEqual([
			2 * POOL_START_BREAKER_BACKOFF_MS,
			4 * POOL_START_BREAKER_BACKOFF_MS,
			8 * POOL_START_BREAKER_BACKOFF_MS,
			POOL_START_BREAKER_MAX_BACKOFF_MS,
			POOL_START_BREAKER_MAX_BACKOFF_MS,
			POOL_START_BREAKER_MAX_BACKOFF_MS,
		]);
	});

	test("closes when an operator resets it, open or half-open", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		expect(step(open, { type: "reset" }, 1)).toEqual({ state: CLOSED, change: "closed" });
		expect(step(CLOSED, { type: "reset" }, 1)).toEqual({ state: CLOSED });
	});
});
