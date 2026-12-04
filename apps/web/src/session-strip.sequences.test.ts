import { expect, test } from "bun:test";

import { plannerSessionState, sessionStatus } from "./session-status";
import { QUIET_STRIP, sessionStripStep, sessionStripView } from "./session-strip";

import type { SessionAsked, SessionState } from "./session-status";
import type { SessionStrip, SessionStripEvent } from "./session-strip";

import sequences from "./session-strip.sequences.json" with { type: "json" };

/**
 * Each sequence is one random order of what reaches the strip (the room's words, Retries and their
 * answers or failures, refused messages, grace timers, another document) written as
 * `<event> => <drawn> <Retry> <Build plan's reason>`. What the strip must draw after each event was
 * worked out from the rules alone, apart from this code: the room's word is drawn at once, except a
 * start or a reconnect over nothing, which waits out its grace; while no machine holds the Planner,
 * what asking last answered stands in; Retry waits only for its own ask; another document starts
 * from nothing; Build plan says the strip's own fact.
 */
const WORDS: Record<string, { state: SessionState; unheld: boolean }> = {
	idle: { state: { kind: "idle" }, unheld: true },
	running: { state: { kind: "running" }, unheld: false },
	away: { state: { kind: "away" }, unheld: false },
	starting: { state: { kind: "starting" }, unheld: false },
	stopped: { state: { kind: "starting", stopped: "Exit 1" }, unheld: false },
	moved: { state: { kind: "moved", why: "start-moved" }, unheld: false },
	wait: { state: { kind: "waiting", position: 2 }, unheld: false },
	nomach: { state: { kind: "no-machine", os: "linux" }, unheld: false },
	nosize: { state: { kind: "no-machine-of-size", os: "linux" }, unheld: false },
	failed: { state: { kind: "failed-after-retries" }, unheld: false },
	failedwhy: {
		state: {
			kind: "failed-after-retries",
			reason: "It didn't start on 2 machines in a row: the session exited with code 1",
		},
		unheld: false,
	},
	breaker: { state: { kind: "breaker-open" }, unheld: false },
	reconn: { state: { kind: "reconnecting" }, unheld: false },
};

const ANSWERS: Record<string, SessionAsked> = {
	yes: { asked: true },
	nomach: { asked: false, why: "no-machine" },
	attached: { asked: false, why: "attached" },
	disc: { asked: false, why: "disconnected" },
	held: { asked: false, why: "held" },
	unavailable: { asked: false, why: "unavailable" },
};

/** The words each name in a sequence stands for. */
const SAID: Record<string, string | undefined> = {
	"-": undefined,
	starting: "Starting on a machine",
	moved: "Starting on another machine",
	waiting: "Waiting for a machine, 2nd in line",
	"no-machine": "This server has no Linux machines yet",
	"no-machine-of-size": "Linux machines are changing size",
	"couldnt-start": "This session couldn't start",
	paused: "No session can start right now",
	reconnecting: "Reconnecting to its machine",
	unplaced: "No machine for this session yet",
	"not-running": "This session isn't running yet",
	offline: "This session's machine is offline",
};

function eventOf(words: string[]): SessionStripEvent {
	let [kind, a, b] = words;
	switch (kind) {
		case "room":
			return { kind: "room", ...WORDS[a!]! };
		case "retry":
			return { kind: "retry", id: Number(a) };
		case "answered":
			return { kind: "answered", id: Number(a), answer: ANSWERS[b!]! };
		case "retry-failed":
			return { kind: "retry-failed", id: Number(a) };
		case "refused":
			return { kind: "refused" };
		case "lasted":
			return { kind: "lasted" };
		case "document":
			return { kind: "document" };
	}
	throw new Error(`no such event: ${kind}`);
}

function run(...events: SessionStripEvent[]): SessionStrip {
	return events.reduce(sessionStripStep, QUIET_STRIP);
}

test("every recorded order of words, Retries, answers, refusals, timers and documents draws what it should", () => {
	for (let [n, steps] of (sequences as string[][]).entries()) {
		let strip: SessionStrip = QUIET_STRIP;
		let seen: string[] = [];
		for (let line of steps) {
			let [event, expected] = line.split(" => ");
			let [drawn, retry, reason] = expected!.split(" ");
			seen.push(event!);
			strip = sessionStripStep(strip, eventOf(event!.split(" ")));
			let view = sessionStripView(strip);
			let where = `sequence ${n}: ${seen.join(", ")}`;
			expect(view.status?.text, where).toBe(SAID[drawn!]);
			expect(view.retryDisabled, where).toBe(retry === "disabled");
			expect(view.reason, where).toBe(SAID[reason!]);
		}
	}
});

test("an answer that asked a machine frees Retry even when the room's word never changes again", () => {
	// The room's word after a Retry is sent later and only if it changed: a session that stops
	// again before it is sent is never said to have started, so Retry can't wait for that word.
	let strip = run(room("failed"), { kind: "retry", id: 1 }, {
		kind: "answered",
		id: 1,
		answer: { asked: true },
	});
	expect(sessionStripView(strip)).toMatchObject({
		status: { text: "This session couldn't start", action: "retry" },
		retryDisabled: false,
	});
});

test("a Retry's answer and the room's word after it draw the same in either order", () => {
	let cases: [SessionStripEvent, string, string | undefined][] = [
		[
			{ kind: "answered", id: 1, answer: { asked: false, why: "no-machine" } },
			"idle",
			"No machine for this session yet",
		],
		[
			{ kind: "answered", id: 1, answer: { asked: false, why: "no-machine" } },
			"nomach",
			"This server has no Linux machines yet",
		],
		[{ kind: "answered", id: 1, answer: { asked: true } }, "starting", "Starting on a machine"],
		[
			{ kind: "answered", id: 1, answer: { asked: true } },
			"wait",
			"Waiting for a machine, 2nd in line",
		],
	];
	for (let [answer, word, drawn] of cases) {
		let pressed: SessionStripEvent[] = [room("failed"), { kind: "retry", id: 1 }];
		let answerFirst = run(...pressed, answer, room(word));
		let wordFirst = run(...pressed, room(word), answer);
		expect(sessionStripView(answerFirst).status?.text, `answer, then ${word}`).toBe(drawn);
		expect(sessionStripView(wordFirst).status?.text, `${word}, then answer`).toBe(drawn);
		expect(sessionStripView(answerFirst).retryDisabled).toBe(false);
		expect(sessionStripView(wordFirst).retryDisabled).toBe(false);
	}
});

test("a message refused for want of a machine says so, whether the refusal or the room's word comes first", () => {
	let drawn = "No machine for this session yet";
	let refusedFirst = run({ kind: "document" }, { kind: "refused" }, room("idle"));
	let wordFirst = run({ kind: "document" }, room("idle"), { kind: "refused" });
	expect(sessionStripView(refusedFirst).status?.text).toBe(drawn);
	expect(sessionStripView(wordFirst).status?.text).toBe(drawn);
	// A machine taking the session clears it.
	expect(sessionStripView(sessionStripStep(refusedFirst, room("starting"))).status?.text).toBe(
		"Starting on a machine",
	);
});

test("an earlier Retry's answer neither frees the Retry under way nor speaks for another document", () => {
	let again = run(
		room("failed"),
		{ kind: "retry", id: 1 },
		room("idle"),
		room("failed"),
		{ kind: "answered", id: 7, answer: { asked: false, why: "no-machine" } },
	);
	expect(sessionStripView(again).retryDisabled).toBe(true);
	let elsewhere = run(
		room("failed"),
		{ kind: "retry", id: 1 },
		{ kind: "document" },
		room("idle"),
		{ kind: "answered", id: 1, answer: { asked: false, why: "no-machine" } },
	);
	expect(sessionStripView(elsewhere)).toEqual({
		retryDisabled: false,
		reason: "This session isn't running yet",
	});
});

test("a press while an ask is under way, or where no Retry is drawn, asks nothing", () => {
	let asking = run(room("failed"), { kind: "retry", id: 1 }, { kind: "retry", id: 2 });
	let answered = sessionStripStep(asking, {
		kind: "answered",
		id: 2,
		answer: { asked: false, why: "no-machine" },
	});
	expect(sessionStripView(answered).retryDisabled).toBe(true);
	let nothing = run(room("wait"), { kind: "retry", id: 1 });
	expect(sessionStripView(nothing).retryDisabled).toBe(false);
});

test("a session stopped for not starting says so, with Retry, even while the pool pauses new starts", () => {
	let state = plannerSessionState({
		planner: {
			state: "starting",
			login: "pool",
			pool: true,
			failure: {
				attempts: 2,
				reason: "It didn't start on 2 machines in a row: the session exited with code 1",
				at: "2026-12-04T19:00:00.000Z",
				code: "start-stalled",
			},
		},
		runner: { os: "linux", phase: "waiting", reason: "pool-start-paused" },
	});
	expect(state).toEqual({
		kind: "failed-after-retries",
		reason: "It didn't start on 2 machines in a row: the session exited with code 1",
	});
	expect(sessionStatus(state)).toMatchObject({
		next: "It didn't start on 2 machines in a row: the session exited with code 1.",
		action: "retry",
	});
});

function room(word: keyof typeof WORDS): SessionStripEvent {
	return { kind: "room", ...WORDS[word]! };
}
