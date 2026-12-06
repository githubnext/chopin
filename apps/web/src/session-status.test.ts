import { expect, test } from "bun:test";

import {
	askedState,
	ordinal,
	placementState,
	plannerSessionState,
	SESSION_NOT_RUNNING,
	sessionReason,
	sessionStatus,
	shownState,
} from "./session-status";

import type { Chat as Wire } from "@chopin/protocol";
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
	restoring: { kind: "restoring" },
	moved: { kind: "moved", why: "start-moved" },
	resumed: { kind: "resumed" },
	"machine-coming": { kind: "machine-coming", os: "linux" },
	waiting: { kind: "waiting", position: 2 },
	"no-machine": { kind: "no-machine", os: "windows" },
	"no-machine-of-size": { kind: "no-machine-of-size", os: "linux" },
	"failed-after-retries": { kind: "failed-after-retries" },
	"breaker-open": { kind: "breaker-open" },
	reconnecting: { kind: "reconnecting" },
	"no-capable": { kind: "no-capable", missing: "CUDA" },
	unplaced: { kind: "unplaced" },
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
		restoring: undefined,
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
		unplaced: "runners",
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

test("a session placed again says why while it waits for its next machine, unless none of its kind is left", () => {
	let waiting = { os: "linux", phase: "waiting", position: 2 } as const;
	expect(plannerSessionState({ planner: { ...POOL, again: "start-moved" }, runner: waiting }))
		.toEqual({ kind: "moved", why: "start-moved" });
	expect(
		plannerSessionState({
			planner: { ...POOL, again: "machine-lost", waiting: 2 },
			runner: { os: "linux", phase: "starting" },
		}),
	).toEqual({ kind: "resumed" });
	expect(
		plannerSessionState({
			planner: { ...POOL, again: "start-moved" },
			runner: { ...waiting, reason: "no-machine-for-os" },
		}),
	).toEqual({ kind: "no-machine", os: "linux" });
});

test("a stalled start or paused starts outrank where placement stands", () => {
	let stalled = {
		...POOL,
		failure: { attempts: 2, reason: "", at: AT, code: "start-stalled" as const },
	};
	expect(
		plannerSessionState({
			planner: stalled,
			runner: { os: "linux", phase: "waiting", position: 1 },
		}),
	)
		.toEqual({ kind: "failed-after-retries" });
	let said = {
		...stalled,
		failure: {
			...stalled.failure,
			reason:
				"It didn't start on 2 machines in a row: its AI provider refused the sign-in or key it was given",
		},
	};
	// The server's words for why, as they are: nothing is read out of them.
	expect(plannerSessionState({ planner: said })).toEqual({
		kind: "failed-after-retries",
		reason:
			"It didn't start on 2 machines in a row: its AI provider refused the sign-in or key it was given",
	});
	expect(sessionStatus(plannerSessionState({ planner: said }))?.next).toBe(
		"It didn't start on 2 machines in a row: its AI provider refused the sign-in or key it was given.",
	);
	let paused = {
		...POOL,
		failure: { attempts: 3, reason: "x", at: AT, code: "pool-start-paused" as const },
	};
	expect(plannerSessionState({ planner: paused })).toEqual({ kind: "breaker-open" });
	// A stalled session waits for someone to ask, even while new starts are paused.
	expect(
		plannerSessionState({
			planner: stalled,
			runner: { os: "linux", phase: "waiting", reason: "pool-start-paused" },
		}),
	).toEqual({ kind: "failed-after-retries" });
	expect(
		plannerSessionState({
			planner: POOL,
			runner: { os: "linux", phase: "waiting", reason: "pool-start-paused" },
		}),
	)
		.toEqual({ kind: "breaker-open", os: "linux" });
});

test("a session its OS's start breaker holds back says that OS's sessions are unavailable for now", () => {
	let held = (os: "linux" | "windows") =>
		sessionStatus(plannerSessionState({
			planner: POOL,
			runner: { os, phase: "waiting", reason: "pool-start-paused" },
		}));
	expect(held("windows")).toMatchObject({
		tone: "warning",
		text: "Windows sessions are temporarily unavailable",
		next:
			"Several Windows sessions in a row failed to start, so Chopin paused new ones. It tries again by itself.",
	});
	expect(held("linux")?.text).toBe("Linux sessions are temporarily unavailable");
	// A build's or investigation's runner says the same.
	expect(placementState({ os: "windows", phase: "waiting", reason: "pool-start-paused" }))
		.toEqual({ kind: "breaker-open", os: "windows" });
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

/**
 * Every reason `chat:wake` gives for asking no machine: a reason added to `Wire.Woke` without a line
 * here is a type error, so every answer is checked below.
 */
const REFUSED: { [K in NonNullable<Wire.Woke["why"]>]: SessionState["kind"] | "quiet" } = {
	"no-machine": "unplaced",
	unavailable: "unplaced",
	held: "reconnecting",
	// The session runs, or its machine is away a moment and comes back by itself: the room's own
	// word, which says nothing of either, is the strip's.
	attached: "quiet",
	disconnected: "quiet",
};

test("every answer to asking for the session tells the strip where it stands: none leaves it blank unless the session runs or its machine is away a moment", () => {
	expect(sessionStatus(askedState({ asked: true }))).toMatchObject({
		text: "Starting on a machine",
	});
	for (let [why, kind] of Object.entries(REFUSED)) {
		let state = askedState({ asked: false, why: why as keyof typeof REFUSED });
		if (kind === "quiet") {
			expect(sessionStatus(state), why).toBeUndefined();
			continue;
		}
		expect(state.kind, why).toBe(kind);
		expect(sessionStatus(state)?.next.length, why).toBeGreaterThan(0);
	}
});

test("a session no machine will start says so, and who can add one", () => {
	expect(sessionStatus({ kind: "unplaced" })).toEqual({
		tone: "warning",
		glyph: "server",
		text: "No machine for this session yet",
		next: "Ask whoever runs this Chopin server to add runners.",
		action: "runners",
	});
});

test("the strip and Build plan draw the room's word, and what asking answered only while the room says nothing and no machine holds the session", () => {
	let waiting = { kind: "waiting", position: 2 } as const;
	let noMachine = { asked: false, why: "no-machine" } as const;
	expect(shownState(waiting, true, noMachine)).toBe(waiting);
	expect(shownState({ kind: "idle" }, true, noMachine)).toEqual({ kind: "unplaced" });
	expect(shownState({ kind: "idle" }, false, noMachine)).toEqual({ kind: "idle" });
	expect(shownState({ kind: "idle" }, true)).toEqual({ kind: "idle" });
});

test("Build plan waits in the strip's own words, and says the session isn't running where the strip says nothing", () => {
	for (let state of Object.values(EVERY)) {
		let status = sessionStatus(state);
		if (status) expect(sessionReason(state), state.kind).toBe(status.text);
	}
	expect(sessionReason({ kind: "running" })).toBeUndefined();
	expect(sessionReason({ kind: "idle" })).toBe(SESSION_NOT_RUNNING);
	expect(sessionReason({ kind: "away" })).toBe("This session's machine is offline");
});
