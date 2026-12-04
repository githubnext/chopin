import { expect, test } from "bun:test";

import {
	clockTime,
	NO_MACHINE,
	plannerButtonLabel,
	plannerGlyph,
	plannerPresence,
	plannerSentence,
	plannerStatus,
	plannerWithheld,
} from "./planner-status";

import type { Session } from "@chopin/protocol";

const AT = "2026-11-04T18:29:00.000Z";

function failing(attempts = 3, reason = "The checkout's git config sets a credential helper") {
	return { state: "starting", login: "mona", failure: { attempts, reason, at: AT } } as const;
}

test("shows nothing for a healthy Planner, or where the server reports none at all", () => {
	expect(plannerStatus({ state: "attached", login: "mona" })).toBeUndefined();
	expect(plannerStatus(undefined)).toBeUndefined();
});

test("says what is happening and where while a Planner starts, naming the viewer's machine plainly", () => {
	expect(plannerStatus({ state: "starting", login: "mona" }, "Build box")).toEqual({
		kind: "starting",
		text: "Connecting to Build box",
	});
});

test("a starting Planner is connecting, whichever launch it waits on: no count is carried to a person", () => {
	expect(
		plannerStatus({ state: "starting", login: "mona", attempt: 2 }, "Build box"),
	).toEqual({ kind: "starting", text: "Connecting to Build box" });
	// A machine that cannot start is told by what it tried, not by the launch it waits on.
	expect(plannerStatus({ ...failing(), attempt: 4 }, "Build box")).toMatchObject({
		kind: "cant-start",
		attempts: 3,
	});
});

test("says nothing while the machine is not known, rather than a name that may be another machine's", () => {
	expect(plannerStatus({ state: "starting", login: "mona" }, null)).toBeUndefined();
	expect(plannerStatus({ state: "disconnected", login: "mona" }, null)).toBeUndefined();
	expect(plannerStatus(failing(), null)).toBeUndefined();
	// What the Planner's own state says, and needs no machine's name, is still said.
	expect(plannerStatus({ state: "none" }, null)).toEqual({ kind: "none", text: NO_MACHINE });
	expect(plannerStatus({ state: "held", login: "mona", until: AT }, null)).toMatchObject({
		kind: "held",
		text: expect.stringMatching(/^@mona's machine stepped away\./),
	});
});

test("names whose machine it is when it is not the viewer's, never the machine itself", () => {
	expect(plannerStatus({ state: "starting", login: "mona" })).toEqual({
		kind: "starting",
		text: "Connecting to @mona's machine",
	});
});

test("says a Planner waits its turn in the line, with its place, naming no machine, rather than connecting", () => {
	expect(plannerStatus({ state: "starting", login: "Chopin pool", machine: "pool", waiting: 2 }))
		.toEqual({ kind: "starting", text: "Waiting for a machine, 2nd in line" });
});

test("says plainly that the pool has no machine of the document's OS yet, rather than a place in line", () => {
	let waiting = { state: "starting", login: "Chopin pool", machine: "pool", waiting: 1 } as const;
	expect(plannerStatus(waiting, undefined, undefined, 0, "windows")).toEqual({
		kind: "starting",
		text: "No Windows machines are available in this pool yet",
	});
	// Once a machine of its OS exists, it is a place in line again.
	expect(plannerStatus(waiting, undefined, undefined, 0)).toEqual({
		kind: "starting",
		text: "Waiting for a machine, 1st in line",
	});
});

test("names a pool machine as the pool, never as someone's", () => {
	expect(plannerStatus({ state: "starting", login: "Chopin pool", machine: "M_1", pool: true }))
		.toEqual({ kind: "starting", text: "Connecting to the pool" });
});

test("says why a Planner that keeps failing cannot start, and what has been tried", () => {
	expect(plannerStatus(failing(), "Build box")).toEqual({
		kind: "cant-start",
		attempts: 3,
		title: "Can't connect to Build box",
		reason: "The checkout's git config sets a credential helper",
		detail: `Last tried at ${clockTime(AT)}.`,
		where: "Build box",
		login: "mona",
	});
	expect(plannerStatus(failing(1))).toMatchObject({
		title: "Can't connect to @mona's machine",
		detail: `Last tried at ${clockTime(AT)}.`,
	});
});

test("says a machine that has not answered has not, instead of counting launches it has not made", () => {
	expect(plannerStatus(failing(0, "It hasn't answered yet"), "Build box")).toEqual({
		kind: "cant-start",
		attempts: 0,
		title: "Can't connect to Build box",
		reason: "It hasn't answered yet",
		detail: `Waiting since ${clockTime(AT)}.`,
		where: "Build box",
		login: "mona",
	});
});

test("keeps the reason exactly as the machine reported it: no trimming, no stop added or removed", () => {
	for (
		let reason of [
			"  path ends in a slash /  ",
			"unsafe-checkout: ~/src/score",
			"exit 127: node is missing.",
			"what?!",
			"first line\nsecond line",
			"",
		]
	) {
		expect(plannerStatus(failing(2, reason))).toMatchObject({ kind: "cant-start", reason });
	}
});

test("says when an offline machine was last seen, as a contact's last seen is said", () => {
	// Noon on the viewer's own clock: a minute before is the same day in any time zone, whenever the
	// test runs.
	let now = new Date(2026, 11, 3, 12, 0).getTime();
	let seen = new Date(now - 60_000).toISOString();
	expect(plannerStatus({ state: "disconnected", login: "mona" }, "Build box", seen, now)).toEqual({
		kind: "disconnected",
		text: `Build box is offline. Last seen ${clockTime(seen)}.`,
		where: "Build box",
		login: "mona",
		seen: clockTime(seen),
	});
	// Another day is said with its date, so a machine away since last week is not read as this morning.
	let before = new Date(now - 3 * 86_400_000).toISOString();
	let text = plannerStatus({ state: "disconnected", login: "mona" }, "Build box", before, now);
	expect(text).toMatchObject({
		kind: "disconnected",
		text: expect.stringMatching(/^Build box is offline\. Last seen .+\d.*\.$/),
	});
	expect((text as { text: string }).text).not.toBe(
		`Build box is offline. Last seen ${clockTime(before)}.`,
	);
	// So is yesterday, though it was only a minute before midnight.
	let late = new Date(2026, 11, 2, 23, 59).toISOString();
	let justAfter = new Date(2026, 11, 3, 0, 0, 30).getTime();
	let yesterday = plannerStatus(
		{ state: "disconnected", login: "mona" },
		"Build box",
		late,
		justAfter,
	);
	expect(yesterday).toMatchObject({ kind: "disconnected", seen: expect.stringMatching(/\d.*\d/) });
	expect((yesterday as { seen: string }).seen).not.toBe(clockTime(late));
	// Without a time, the work is still said to be kept.
	expect(plannerStatus({ state: "disconnected", login: "mona" }, "Build box")).toEqual({
		kind: "disconnected",
		text: "Build box is offline. Your work is kept.",
		where: "Build box",
		login: "mona",
	});
});

test("says a disconnected machine is offline and the work is kept, naming it when it is the viewer's", () => {
	expect(plannerStatus({ state: "disconnected", login: "mona" }, "Build box")).toEqual({
		kind: "disconnected",
		text: "Build box is offline. Your work is kept.",
		where: "Build box",
		login: "mona",
	});
	expect(plannerStatus({ state: "disconnected", login: "mona" })).toEqual({
		kind: "disconnected",
		text: "@mona's machine is offline. Your work is kept.",
		where: "@mona's machine",
		login: "mona",
	});
});

test("says a machine whose holder stepped away, that the work is kept, and until when", () => {
	let until = "2026-10-12T19:42:00.000Z";
	expect(plannerStatus({ state: "held", login: "mona", until }, "Build box")).toEqual({
		kind: "held",
		text: `Build box stepped away. Your work is kept until ${clockTime(until)}.`,
	});
	expect(plannerStatus({ state: "held", login: "mona", until })).toEqual({
		kind: "held",
		text: `@mona's machine stepped away. Your work is kept until ${clockTime(until)}.`,
	});
});

test("says that a machine is needed when none is connected", () => {
	expect(plannerStatus({ state: "none" })).toEqual({ kind: "none", text: NO_MACHINE });
	expect(NO_MACHINE).toBe("No machine is connected.");
});

test("tells each state as one sentence, a failure's with its stop", () => {
	expect(plannerSentence(plannerStatus(failing(), "Build box")!)).toBe(
		"Can't connect to Build box.",
	);
	expect(plannerSentence(plannerStatus({ state: "starting", login: "mona" }, "Build box")!)).toBe(
		"Connecting to Build box",
	);
});

test("turns the machine button's dot into a spinner, a warning, a muted grey or no dot, and leaves only a healthy one", () => {
	let glyph = (planner: Session.PlannerAttachment, machine?: string) =>
		plannerGlyph(plannerStatus(planner, machine));
	expect(glyph({ state: "starting", login: "mona" }, "Build box")).toBe("starting");
	expect(glyph(failing())).toBe("failing");
	expect(glyph({ state: "disconnected", login: "mona" })).toBe("away");
	expect(glyph({ state: "held", login: "mona", until: AT })).toBe("away");
	// No machine connected is no dot, never the machine's own green; only healthy keeps that.
	expect(glyph({ state: "none" })).toBe("none");
	expect(glyph({ state: "attached", login: "mona" })).toBeUndefined();
	expect(plannerGlyph(undefined)).toBeUndefined();
});

test("adds what is happening to the machine button's name, and leaves a healthy one alone", () => {
	let label = "Runs on Build box";
	expect(plannerButtonLabel(label, undefined)).toBe(label);
	expect(
		plannerButtonLabel(label, plannerStatus({ state: "starting", login: "mona" }, "Build box")),
	)
		.toBe("Runs on Build box. Connecting to Build box");
	expect(plannerButtonLabel(label, plannerStatus(failing(), "Build box"))).toBe(
		"Runs on Build box. Can't connect to Build box.",
	);
});

/** Every problem state a Planner can be in, as the server reports it. */
const PROBLEMS = [
	{ state: "starting", login: "mona" },
	failing(),
	{ state: "disconnected", login: "mona" },
	{ state: "held", login: "mona", until: AT },
	{ state: "none" },
] as const satisfies readonly Session.PlannerAttachment[];

test("chopin's presence follows its machine: active while attached, connecting, can't connect, else away", () => {
	let expected = ["connecting", "failing", "away", "away", "away"] as const;
	PROBLEMS.forEach((planner, index) => {
		expect(plannerPresence(planner, plannerStatus(planner, "Build box"))).toBe(expected[index]);
	});
	expect(plannerPresence({ state: "attached", login: "mona" }, undefined)).toBe("active");
	// No remote Planner at all, or a status still withheld, shows no presence rather than a guess.
	expect(plannerPresence(undefined, undefined)).toBeUndefined();
	expect(plannerPresence({ state: "starting", login: "mona" }, undefined)).toBeUndefined();
});

test("a word whose machine is not known yet is withheld, not over: only a starting or dropped Planner waits for a name", () => {
	for (
		let planner of [{ state: "starting", login: "mona" }, failing(), {
			state: "disconnected",
			login: "mona",
		}] as const
	) {
		expect(plannerWithheld(planner, null)).toBe(true);
		expect(plannerWithheld(planner, "Build box")).toBe(false);
		expect(plannerWithheld(planner, undefined)).toBe(false);
	}
	// What needs no machine's name, and a healthy Planner, are never waiting for one.
	for (
		let planner of [
			{ state: "attached", login: "mona" },
			{ state: "none" },
			{ state: "held", login: "mona", until: AT },
			undefined,
		] as const
	) {
		expect(plannerWithheld(planner, null)).toBe(false);
	}
});
