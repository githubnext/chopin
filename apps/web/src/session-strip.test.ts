import { expect, test } from "bun:test";

import { sessionStatus } from "./session-status";
import {
	QUIET_STRIP,
	sessionDrawnAtOnce,
	sessionStripStep,
	sessionStripView,
} from "./session-strip";

import type { SessionState } from "./session-status";
import type { SessionStrip, SessionStripEvent } from "./session-strip";

const COULDNT: SessionState = { kind: "failed-after-retries" };

function run(...events: SessionStripEvent[]): SessionStrip {
	return events.reduce(sessionStripStep, QUIET_STRIP);
}

function room(state: SessionState, unheld = false): SessionStripEvent {
	return { kind: "room", state, unheld };
}

test("starting and reconnecting wait only where nothing is drawn: after a drawn status they take its place at once", () => {
	let couldnt = sessionStatus(COULDNT);
	let waiting = sessionStatus({ kind: "waiting", position: 2 });
	expect(sessionDrawnAtOnce({ kind: "starting" }, undefined)).toBe(false);
	expect(sessionDrawnAtOnce({ kind: "reconnecting" }, undefined)).toBe(false);
	expect(sessionDrawnAtOnce({ kind: "starting" }, couldnt)).toBe(true);
	expect(sessionDrawnAtOnce({ kind: "starting" }, waiting)).toBe(true);
	expect(sessionDrawnAtOnce({ kind: "waiting", position: 1 }, undefined)).toBe(true);
	expect(sessionDrawnAtOnce({ kind: "running" }, couldnt)).toBe(true);
});

test("a start over nothing is drawn once its grace has passed, and one that ends sooner is never drawn", () => {
	let starting = run(room({ kind: "starting" }));
	expect(sessionStripView(starting).status).toBeUndefined();
	expect(sessionStripView(starting).graceMs).toBeGreaterThan(0);
	expect(sessionStripView(sessionStripStep(starting, { kind: "lasted" })).status?.text).toBe(
		"Starting on a machine",
	);
	let quick = sessionStripStep(starting, room({ kind: "running" }));
	expect(sessionStripView(sessionStripStep(quick, { kind: "lasted" })).status).toBeUndefined();
});

test("a session that couldn't start gives way to its start at once once Retry asked for it", () => {
	let couldnt = run(room(COULDNT));
	expect(sessionStripView(couldnt).status?.action).toBe("retry");
	let pressed = sessionStripStep(couldnt, { kind: "retry", id: 1 });
	expect(sessionStripView(pressed).retryDisabled).toBe(true);
	let started = sessionStripStep(pressed, room({ kind: "starting" }));
	expect(sessionStripView(started).status?.text).toBe("Starting on a machine");
});

test("Retry waits for its own answer and nothing else: every answer, or a failed ask, releases it", () => {
	let pressed = sessionStripStep(run(room(COULDNT)), { kind: "retry", id: 1 });
	expect(sessionStripView(pressed).retryDisabled).toBe(true);
	// The room saying the same again changes nothing: Retry still waits.
	expect(sessionStripView(sessionStripStep(pressed, room(COULDNT))).retryDisabled).toBe(true);
	// A second press while the first is under way asks nothing more.
	expect(sessionStripStep(pressed, { kind: "retry", id: 2 })).toEqual(pressed);
	let answers = [
		{ asked: true },
		...(["attached", "disconnected", "held", "no-machine", "unavailable"] as const).map(why => ({
			asked: false,
			why,
		})),
	];
	for (let answer of answers) {
		let answered = sessionStripStep(pressed, { kind: "answered", id: 1, answer });
		expect(sessionStripView(answered).retryDisabled, JSON.stringify(answer)).toBe(false);
	}
	expect(
		sessionStripView(sessionStripStep(pressed, { kind: "retry-failed", id: 1 })).retryDisabled,
	).toBe(false);
});

test("an answer to an earlier Retry, or to another document's, changes nothing", () => {
	let first = sessionStripStep(run(room(COULDNT)), { kind: "retry", id: 1 });
	let second = sessionStripStep(
		sessionStripStep(
			sessionStripStep(
				sessionStripStep(first, { kind: "answered", id: 1, answer: { asked: true } }),
				room(COULDNT),
			),
			{ kind: "retry", id: 2 },
		),
		{ kind: "answered", id: 1, answer: { asked: false, why: "no-machine" } },
	);
	expect(sessionStripView(second).retryDisabled).toBe(true);
	let elsewhere = sessionStripStep(
		sessionStripStep(sessionStripStep(first, { kind: "document" }), room({ kind: "idle" }, true)),
		{ kind: "answered", id: 1, answer: { asked: false, why: "no-machine" } },
	);
	expect(sessionStripView(elsewhere).status).toBeUndefined();
});

test("a session no machine will start says so once asking finds none, and Build plan says the same", () => {
	let idle = run(room({ kind: "idle" }, true));
	expect(sessionStripView(idle)).toEqual({
		retryDisabled: false,
		reason: "This session isn't running yet",
	});
	let refused = sessionStripStep(idle, { kind: "refused" });
	expect(sessionStripView(refused)).toMatchObject({
		status: { text: "No machine for this session yet", action: "runners" },
		reason: "No machine for this session yet",
	});
	let answered = sessionStripStep(sessionStripStep(idle, { kind: "retry", id: 1 }), {
		kind: "answered",
		id: 1,
		answer: { asked: false, why: "no-machine" },
	});
	expect(sessionStripView(answered).status).toBeUndefined();
	// A machine taking it clears what asking answered.
	let held = sessionStripStep(refused, room({ kind: "starting" }));
	expect(sessionStripStep(held, room({ kind: "idle" }, true)).asked).toBeUndefined();
	// A refusal while a machine holds it says nothing of a missing machine.
	expect(
		sessionStripView(sessionStripStep(run(room({ kind: "away" })), { kind: "refused" })).status,
	)
		.toBeUndefined();
});

test("Build plan's reason is the strip's own fact, even while the strip waits out a start's grace", () => {
	let waiting = run(room({ kind: "waiting", position: 2 }));
	expect(sessionStripView(waiting)).toMatchObject({
		status: { text: "Waiting for a machine, 2nd in line" },
		reason: "Waiting for a machine, 2nd in line",
	});
	expect(sessionStripView(run(room({ kind: "starting" }))).reason).toBe("Starting on a machine");
	expect(sessionStripView(run(room({ kind: "running" }))).reason).toBeUndefined();
});

test("another document starts from nothing", () => {
	let refused = sessionStripStep(run(room({ kind: "idle" }, true)), { kind: "refused" });
	expect(sessionStripStep(refused, { kind: "document" })).toEqual(QUIET_STRIP);
});

test("an answer that found no machine is kept when the room's word that none holds the Planner follows it", () => {
	let pressed = sessionStripStep(run(room(COULDNT)), { kind: "retry", id: 1 });
	let answered = sessionStripStep(pressed, {
		kind: "answered",
		id: 1,
		answer: { asked: false, why: "no-machine" },
	});
	expect(sessionStripView(sessionStripStep(answered, room({ kind: "idle" }, true))).status?.text)
		.toBe("No machine for this session yet");
	// A machine taking it first clears the answer.
	let taken = sessionStripStep(answered, room({ kind: "starting" }));
	expect(sessionStripStep(taken, room({ kind: "idle" }, true)).asked).toBeUndefined();
});
