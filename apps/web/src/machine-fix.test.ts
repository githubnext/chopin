import { expect, test } from "bun:test";

import { PLANNER_HOW_TO_FIX, plannerStatus } from "./chat/planner-status";
import { ADD_TO_POOL, machineFix, refusedSentence, startWhy } from "./machine-fix";
import { INTERNAL_IN_STATUS } from "@chopin/protocol/plain-words";

import type { StartCode } from "@chopin/protocol/reasons";
import type { MachineFix } from "./machine-fix";

const AT = "2026-11-04T18:29:00.000Z";
const POOL_MACHINES =
	"https://github.com/githubnext/chopin/blob/main/docs/self-hosting.md#pool-machines";

/** A Planner the pool can't start, as the room says it. */
function failing(
	attempts = 3,
	reason = "Its program wasn't found (exit 127). The machine's log has the details",
	code: StartCode = "not-found",
) {
	return {
		state: "starting",
		login: "Chopin pool",
		pool: true,
		failure: { attempts, reason, at: AT, code },
	} as const;
}

test("nothing to fix while the machine is attached, connecting, or stepped away", () => {
	expect(machineFix(undefined)).toBeUndefined();
	expect(machineFix(plannerStatus({ state: "starting", login: "mona", pool: true })))
		.toBeUndefined();
	expect(machineFix(plannerStatus({ state: "held", login: "mona", until: AT }, "the pool")))
		.toBeUndefined();
});

test("a Planner the pool can't start: why in words, then sending again, and who to tell if it keeps stopping", () => {
	let fix = machineFix(plannerStatus(failing()))!;
	expect(fix).toEqual({
		kind: "cant-start",
		title: "This session can't start",
		why: "A program it needs can't be found on it.",
		steps: [
			{ text: "Send the message again.", hint: "Chopin starts this session on another machine." },
			{ text: "If it keeps stopping, tell whoever runs this Chopin server what the details say." },
		],
		// What Chopin was told of it, and when it was last tried, for Show details; how often is
		// never said. The line it printed stays in the machine's log.
		details: [
			"Its program wasn't found (exit 127). The machine's log has the details",
			expect.stringMatching(/^Last tried at .+\.$/),
		],
		learnMore: PLANNER_HOW_TO_FIX,
	});
	let silent = machineFix(plannerStatus(failing(0, "It hasn't answered yet", "not-answering")))!;
	expect(silent.why).toBe("It hasn't answered yet.");
	expect(silent.details![1]).toMatch(/^Waiting since [^.]+\.$/);
});

test("an offline machine says when it was last seen and that the work is kept, and that it moves", () => {
	let seen = new Date().toISOString();
	let fix = machineFix(plannerStatus({ state: "disconnected", login: "mona" }, "the pool", seen))!;
	expect(fix.kind).toBe("offline");
	expect(fix.title).toBe("This session's machine is offline");
	expect(fix.why).toMatch(/^It was last seen at .+\. Your work is kept\.$/);
	expect(fix.steps).toEqual([{
		text: "Send the message again in a moment.",
		hint: "Chopin moves this session to another machine.",
	}]);
	expect(fix.details).toBeUndefined();
	expect(fix.learnMore).toBe(POOL_MACHINES);
});

test("no machine at all is fixed by whoever runs the server adding one to its pool", () => {
	let fix = machineFix(plannerStatus({ state: "none" }))!;
	expect(fix.title).toBe("No machine for this session yet");
	expect(fix.steps).toEqual([{ text: ADD_TO_POOL }]);
	expect(ADD_TO_POOL).toBe("Ask whoever runs this Chopin server to add runners.");
	expect(fix.learnMore).toBe(POOL_MACHINES);
});

test("the why is a plain sentence for each kind of failure Chopin was told, read by its code, and unknown causes stay general", () => {
	expect(startWhy("not-found")).toBe("A program it needs can't be found on it.");
	expect(startWhy("not-allowed")).toBe("It isn't allowed to run something it needs.");
	expect(startWhy("missing-path")).toBe("A file or folder it needs is missing on it.");
	expect(startWhy("auth")).toBe("Its AI provider turned it away.");
	expect(startWhy("other")).toBe("This session stops each time before it connects.");
	expect(startWhy(undefined)).toBe("This session stops each time before it connects.");
	// A code a newer server added, read by a page loaded before it, stays general.
	expect(startWhy("newer" as StartCode)).toBe("This session stops each time before it connects.");
	// The words the machine reported change nothing: only the code is read.
	let failing = {
		state: "starting",
		login: "pool",
		failure: {
			attempts: 3,
			reason: "Anything at all",
			at: "2026-12-04T18:29:00.000Z",
			code: "auth",
		},
	} as const;
	expect(machineFix(plannerStatus(failing))?.why).toBe("Its AI provider turned it away.");
});

test("every word of the steps is plain: none of Chopin's own terms, one action per step, no command to run", () => {
	let fixes: MachineFix[] = [
		machineFix(plannerStatus(failing()))!,
		machineFix(plannerStatus({ state: "disconnected", login: "mona" }, "the pool"))!,
		machineFix(plannerStatus({ state: "none" }))!,
	];
	for (let fix of fixes) {
		for (let words of [fix.title, fix.why, ...fix.steps.map(step => step.text)]) {
			expect(INTERNAL_IN_STATUS.test(words), words).toBe(false);
			expect(words, words).not.toMatch(/`|chopin (status|update|connect)/);
		}
		for (let step of fix.steps) {
			expect(step.text.split(/[.:] /).length, step.text).toBe(1);
			expect(step.command, step.text).toBeUndefined();
		}
	}
});

test("chopin's row says a refused message's cause in one sentence, the steps' own title, never the machine's raw line", () => {
	expect(refusedSentence(machineFix(plannerStatus(failing()))!)).toBe(
		"This session can't start, so this message wasn't sent.",
	);
	expect(refusedSentence(machineFix(plannerStatus({ state: "none" }))!)).toBe(
		"No machine for this session yet, so this message wasn't sent.",
	);
});
