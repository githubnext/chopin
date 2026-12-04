import { expect, test } from "bun:test";

import { ordinal, placementState, plannerSessionState, sessionStatus } from "./session-status";

import type { SessionState } from "./session-status";

const AT = "2026-12-04T18:29:00.000Z";

/**
 * One of every state, keyed by its kind: a kind added to `SessionState` without a line here is a
 * type error, so every state's status is checked below.
 */
const EVERY: { [K in SessionState["kind"]]: Extract<SessionState, { kind: K }> } = {
	running: { kind: "running" },
	idle: { kind: "idle" },
	away: { kind: "away" },
	starting: { kind: "starting" },
	moved: { kind: "moved", why: "start-moved" },
	resumed: { kind: "resumed" },
	"machine-coming": { kind: "machine-coming", os: "linux" },
	waiting: { kind: "waiting", position: 2 },
	"no-machine": { kind: "no-machine", os: "windows" },
	"no-machine-of-size": { kind: "no-machine-of-size", os: "linux" },
	"failed-after-retries": { kind: "failed-after-retries" },
	"breaker-open": { kind: "breaker-open" },
	reconnecting: { kind: "reconnecting" },
	"no-capable": { kind: "no-capable", missing: "Verus" },
};

const QUIET = new Set(["running", "idle", "away"]);

test("every state has exactly one status, and every state but running, idle and away says something", () => {
	for (let [kind, state] of Object.entries(EVERY)) {
		let status = sessionStatus(state);
		if (QUIET.has(kind)) expect(status, kind).toBeUndefined();
		else expect(status, kind).toBeDefined();
	}
});

test("every status says what happened and what comes next or what to do", () => {
	for (let state of Object.values(EVERY)) {
		let status = sessionStatus(state);
		if (!status) continue;
		expect(status.text.trim().length, state.kind).toBeGreaterThan(0);
		expect(status.next.trim().length, state.kind).toBeGreaterThan(0);
		expect(status.next, state.kind).toMatch(/[.!?]$/);
	}
});

test("the words name a session and a machine, never Chopin's own parts or filler", () => {
	for (let state of Object.values(EVERY)) {
		let status = sessionStatus(state);
		if (!status) continue;
		let words = `${status.text} ${status.next}`;
		expect(words, state.kind).not.toMatch(
			/\b(planner|builder|pool|spare|connector|local agent|fresh)\b/i,
		);
	}
});

test("no status promises that a message waits: one sent before the session runs is refused, and says so", () => {
	for (let state of Object.values(EVERY)) {
		let status = sessionStatus(state);
		if (!status) continue;
		expect(`${status.text} ${status.next}`, state.kind).not.toMatch(
			/message (waits|is kept)|waits (with it|in line)/i,
		);
	}
});

test("only a session that couldn't start offers Retry, and only a missing machine sends to the runners", () => {
	let actions = Object.fromEntries(
		Object.values(EVERY).map(state => [state.kind, sessionStatus(state)?.action]),
	);
	expect(actions).toEqual({
		running: undefined,
		idle: undefined,
		away: undefined,
		starting: undefined,
		moved: undefined,
		resumed: undefined,
		"machine-coming": undefined,
		waiting: undefined,
		"no-machine": "runners",
		"no-machine-of-size": undefined,
		"failed-after-retries": "retry",
		"breaker-open": undefined,
		reconnecting: undefined,
		"no-capable": "runners",
	});
});

test("the words for the states people see most", () => {
	expect(sessionStatus({ kind: "waiting", position: 2 })).toMatchObject({
		text: "Waiting for a machine, 2nd in line",
		next: "It starts as soon as one is free.",
	});
	expect(sessionStatus({ kind: "moved", why: "start-moved" })).toMatchObject({
		text: "Starting on another machine",
		next: "The last one didn't connect within 10 minutes.",
		passing: true,
	});
	expect(sessionStatus({ kind: "failed-after-retries" })).toMatchObject({
		tone: "danger",
		text: "This session couldn't start",
		next: "It didn't start on 2 machines in a row.",
	});
	expect(sessionStatus({ kind: "no-machine", os: "windows" })).toMatchObject({
		tone: "warning",
		text: "This server has no Windows machines yet",
		next: "Ask whoever runs this Chopin server to add Windows runners.",
	});
	expect(sessionStatus({ kind: "starting", stopped: "Its AI provider's rate limit was reached" }))
		.toMatchObject({
			next:
				"It stopped before it connected: its AI provider's rate limit was reached. Chopin is trying again.",
		});
});

test("ordinals read as people say them", () => {
	expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal)).toEqual([
		"1st",
		"2nd",
		"3rd",
		"4th",
		"11th",
		"12th",
		"13th",
		"21st",
		"22nd",
		"101st",
		"111th",
	]);
});

const POOL = { state: "starting", login: "pool", pool: true } as const;

test("a Planner's state is read from the room's word of it and of its runner", () => {
	expect(plannerSessionState({})).toEqual({ kind: "idle" });
	expect(plannerSessionState({ planner: { state: "none" } })).toEqual({ kind: "idle" });
	expect(plannerSessionState({ planner: { state: "attached", login: "pool" } })).toEqual({
		kind: "running",
	});
	expect(plannerSessionState({ planner: { state: "disconnected", login: "pool" } })).toEqual({
		kind: "away",
	});
	expect(plannerSessionState({ planner: { state: "held", login: "pool", until: AT } })).toEqual({
		kind: "reconnecting",
	});
	expect(plannerSessionState({ planner: POOL })).toEqual({ kind: "starting" });
	expect(
		plannerSessionState({ planner: POOL, runner: { os: "linux", phase: "waiting", position: 3 } }),
	)
		.toEqual({ kind: "waiting", position: 3 });
	expect(plannerSessionState({ planner: POOL, runner: { os: "linux", phase: "starting" } }))
		.toEqual({
			kind: "machine-coming",
			os: "linux",
		});
	expect(
		plannerSessionState({
			planner: POOL,
			runner: { os: "windows", phase: "waiting", position: 1, reason: "no-machine-for-os" },
		}),
	).toEqual({ kind: "no-machine", os: "windows" });
	expect(
		plannerSessionState({
			planner: POOL,
			runner: { os: "linux", phase: "waiting", position: 1, reason: "no-machine-of-size" },
		}),
	).toEqual({ kind: "no-machine-of-size", os: "linux" });
	expect(plannerSessionState({ planner: { ...POOL, again: "start-failed" } })).toEqual({
		kind: "moved",
		why: "start-failed",
	});
	expect(plannerSessionState({ planner: { ...POOL, again: "machine-lost" } })).toEqual({
		kind: "resumed",
	});
});

test("a stalled start or paused starts outrank where placement stands", () => {
	let stalled = { ...POOL, failure: { attempts: 2, reason: "x", at: AT, code: "start-stalled" } };
	expect(
		plannerSessionState({
			planner: stalled,
			runner: { os: "linux", phase: "waiting", position: 1 },
		}),
	)
		.toEqual({ kind: "failed-after-retries" });
	let paused = {
		...POOL,
		failure: { attempts: 3, reason: "x", at: AT, code: "pool-start-paused" },
	};
	expect(plannerSessionState({ planner: paused })).toEqual({ kind: "breaker-open" });
	expect(
		plannerSessionState({
			planner: POOL,
			runner: { os: "linux", phase: "waiting", reason: "pool-start-paused" },
		}),
	)
		.toEqual({ kind: "breaker-open" });
});

test("a start that stopped but goes on says why, as the machine reported it", () => {
	let failing = { ...POOL, failure: { attempts: 1, reason: "Its program wasn't found", at: AT } };
	expect(plannerSessionState({ planner: failing })).toEqual({
		kind: "starting",
		stopped: "Its program wasn't found",
	});
});

test("a build's or investigation's placement is read from its runner alone", () => {
	expect(placementState(undefined)).toBeUndefined();
	expect(placementState({ os: "linux" })).toBeUndefined();
	expect(placementState({ os: "linux", phase: "ready" })).toBeUndefined();
	expect(placementState({ os: "linux", phase: "connecting" })).toBeUndefined();
	expect(placementState({ os: "linux", phase: "waiting", position: 4 })).toEqual({
		kind: "waiting",
		position: 4,
	});
});
