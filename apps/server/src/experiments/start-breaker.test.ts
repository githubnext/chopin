import { describe, expect, test } from "bun:test";

import {
	CLOSED,
	leasable,
	POOL_START_BREAKER_BACKOFF_MS,
	POOL_START_BREAKER_DOCUMENTS,
	POOL_START_BREAKER_MAX_BACKOFF_MS,
	POOL_START_BREAKER_MISSES,
	POOL_START_BREAKER_TRY_MS,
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
	test("opens on the third runner in a row a Planner fails to start on, once two documents have failed", () => {
		let two = after([[0, miss("a", "m1")], [1, miss("b", "m2")]]);
		expect(two.state.phase).toBe("closed");
		expect(leasable(two.state, "c")).toBe(true);
		// Two people's Planners are enough: the third runner may be either's.
		let three = after([[2, miss("a", "m3")]], two.state);
		expect(three.changes).toEqual(["opened"]);
		expect(three.state).toEqual({
			phase: "open",
			openedAt: 2,
			retryAt: 2 + POOL_START_BREAKER_BACKOFF_MS,
			backoffMs: POOL_START_BREAKER_BACKOFF_MS,
		});
		expect(leasable(three.state, "d")).toBe(false);
	});

	test("never opens for one document alone, however many runners it fails on, nor for documents on fewer runners", () => {
		let alone = after(Array.from({ length: 20 }, (_, index) => [index, miss("a", `m${index}`)]));
		expect(alone.changes).toEqual([]);
		expect(alone.state.phase).toBe("closed");
		// A second document's miss opens it then: it fails on the pool too.
		expect(after([[20, miss("b", "m20")]], alone.state).changes).toEqual(["opened"]);
		let shared = after([[0, miss("a", "m1")], [1, miss("b", "m1")], [2, miss("c", "m2")]]);
		expect(shared.state.phase).toBe("closed");
		expect(after([[3, miss("a", "m3")]], shared.state).changes).toEqual(["opened"]);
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
		// The rest hear they are held back again.
		expect(trying.change).toBe("trying");
		expect(leasable(trying.state, "d")).toBe(true);
		expect(leasable(trying.state, "e")).toBe(false);
		expect(view(trying.state)).toEqual({
			state: "half-open",
			openedAt: new Date(0).toISOString(),
			retryAt: new Date(POOL_START_BREAKER_BACKOFF_MS).toISOString(),
			probing: true,
		});
		// Stepped on another clock, it tells the times it is given, as the wall clock reads them.
		let wall = Date.parse("2026-12-07T00:00:00Z");
		expect(view(trying.state, { openedAt: wall, retryAt: wall + 60_000 })).toMatchObject({
			openedAt: new Date(wall).toISOString(),
			retryAt: new Date(wall + 60_000).toISOString(),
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

	test("gives its try up when that Planner leaves its runner without starting or failing, and waits as long again", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		let at = POOL_START_BREAKER_BACKOFF_MS;
		let trying = after([[at, { type: "probe-due" }], [at, { type: "try", document: "d" }]], open)
			.state;
		// Another document's Planner leaving changes nothing.
		expect(step(trying, { type: "probe-ended", document: "e" }, at + 1).state).toBe(trying);
		let ended = step(trying, { type: "probe-ended", document: "d" }, at + 1);
		expect(ended).toEqual({
			state: {
				phase: "open",
				openedAt: 0,
				retryAt: at + 1 + POOL_START_BREAKER_BACKOFF_MS,
				backoffMs: POOL_START_BREAKER_BACKOFF_MS,
			},
			change: "rearmed",
		});
		expect(leasable(ended.state, "d")).toBe(false);
	});

	test("hands its try on, still half-open, when that Planner waits for its person to sign in again", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		let at = POOL_START_BREAKER_BACKOFF_MS;
		let trying = after([[at, { type: "probe-due" }], [at, { type: "try", document: "d" }]], open)
			.state;
		// Another document's Planner waiting changes nothing.
		expect(step(trying, { type: "probe-refused", document: "e" }, at + 1).state).toBe(trying);
		let handed = step(trying, { type: "probe-refused", document: "d" }, at + 1);
		expect(handed).toEqual({
			state: {
				phase: "half-open",
				openedAt: 0,
				retryAt: at,
				backoffMs: POOL_START_BREAKER_BACKOFF_MS,
			},
		});
		// The next Planner to take a runner is the try.
		expect(leasable(handed.state, "e")).toBe(true);
		expect(step(handed.state, { type: "try", document: "e" }, at + 2).state).toMatchObject({
			phase: "half-open",
			probe: "e",
		});
	});

	test("gives its try up once it has taken longer than its runner's start deadline, however it ended", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		let at = POOL_START_BREAKER_BACKOFF_MS;
		let trying = after([[at, { type: "probe-due" }], [at, { type: "try", document: "d" }]], open)
			.state;
		expect(step(trying, { type: "probe-due" }, at + POOL_START_BREAKER_TRY_MS - 1).state)
			.toBe(trying);
		let given = step(trying, { type: "probe-due" }, at + POOL_START_BREAKER_TRY_MS);
		expect(given.change).toBe("rearmed");
		expect(given.state).toMatchObject({
			phase: "open",
			retryAt: at + POOL_START_BREAKER_TRY_MS + POOL_START_BREAKER_BACKOFF_MS,
		});
	});

	test("holds no more of a streak than opens it, however often one document fails", () => {
		let events: Array<[number, StartBreakerEvent]> = [];
		for (let index = 0; index < 50; index++) events.push([index, miss("a", `m${index}`)]);
		let state = after(events).state;
		expect(state).toEqual({
			phase: "closed",
			documents: ["a"],
			machines: ["m0", "m1", "m2"],
		});
		// And no more documents than open it, on one runner.
		let one = after(["a", "b", "c", "d"].map((document, index) => [index, miss(document, "m0")]));
		expect(one.state).toEqual({ phase: "closed", documents: ["a", "b"], machines: ["m0"] });
	});

	test("never stays wedged, and lets at most one Planner try at once, over any run of events", () => {
		// A seeded walk over every event, checking after each step what must always hold.
		let seed = 7;
		// mulberry32: every bit of it is random enough to pick small choices with.
		let random = (below: number) => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
			return ((t ^ (t >>> 14)) >>> 0) % below;
		};
		let documents = ["a", "b", "c", "d"];
		let state: StartBreaker = CLOSED;
		let now = 0;
		for (let index = 0; index < 20_000; index++) {
			now += random(4) === 0 ? random(POOL_START_BREAKER_TRY_MS) : random(1000);
			let document = documents[random(documents.length)]!;
			let events: StartBreakerEvent[] = [
				miss(document, `m${random(6)}`),
				{ type: "attach" },
				{ type: "probe-due" },
				{ type: "try", document },
				{ type: "probe-ended", document },
				{ type: "reset" },
				{ type: "probe-refused", document },
			];
			// Resets and attaches are rarer, so the breaker spends time open and half-open.
			let event = events[[0, 0, 0, 2, 2, 3, 3, 4, 6, 1, 5][random(11)]!]!;
			state = step(state, event, now).state;
			if (state.phase === "closed") {
				expect(state.documents.length).toBeLessThanOrEqual(POOL_START_BREAKER_DOCUMENTS);
				expect(state.machines.length).toBeLessThanOrEqual(POOL_START_BREAKER_MISSES);
				continue;
			}
			expect(state.backoffMs).toBeGreaterThanOrEqual(POOL_START_BREAKER_BACKOFF_MS);
			expect(state.backoffMs).toBeLessThanOrEqual(POOL_START_BREAKER_MAX_BACKOFF_MS);
			// A try, only while half-open, and then no other Planner may take a runner.
			if (state.probe !== undefined) {
				expect(state.phase).toBe("half-open");
				expect(documents.filter(value => leasable(state, value))).toEqual([state.probe]);
			}
			// However it stands, the clock alone frees it within a try and the longest wait: it
			// turns half-open with no try under way, from which the next Planner may try.
			let later = step(state, { type: "probe-due" }, now + POOL_START_BREAKER_TRY_MS).state;
			later = step(
				later,
				{ type: "probe-due" },
				now + POOL_START_BREAKER_TRY_MS * 2
					+ POOL_START_BREAKER_MAX_BACKOFF_MS,
			).state;
			expect(later).toMatchObject({ phase: "half-open" });
			expect(later.phase !== "closed" && later.probe).toBeUndefined();
		}
	});

	test("closes when an operator resets it, open or half-open", () => {
		let open = after([[0, miss("a", "m1")], [0, miss("b", "m2")], [0, miss("c", "m3")]]).state;
		expect(step(open, { type: "reset" }, 1)).toEqual({ state: CLOSED, change: "closed" });
		expect(step(CLOSED, { type: "reset" }, 1)).toEqual({ state: CLOSED });
	});
});
