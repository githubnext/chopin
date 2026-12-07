/**
 * A member's `invoke_planner` instruction sent while a machine starts the document's Planner, from a
 * caller who can be asked about again as it starts (an MCP caller's grant and Chopin login), waits
 * in line for the Planner as a Chat message does, instead of being refused: it starts once, as the
 * caller's request, when the Planner attaches, and only while the caller still stands then. A start
 * that failed, a machine that is away, an automatic follow-up, or a caller who can't be asked about
 * again is still refused, posting nothing.
 */
import { expect, jest, setSystemTime, test } from "bun:test";
import { refusal } from "@chopin/protocol/reasons";

import * as Chat from "./service";
import { harness, installJobCleanup, member, reopened, until } from "./job.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { KeptCaller } from "./service";
import type { Socket } from "../wire";

installJobCleanup();

const ANA = { id: "U_ana", login: "ana" };
const CALLER: KeptCaller = { asked: "2026-12-07T00:00:00.000Z", generation: 3, grant: "grant-ana" };

/** The document's Planner is being started, as a machine is leased or boots for it. */
function starting(h: ReturnType<typeof harness>): void {
	h.context.plannerNotAttached = async () => refusal("still-starting");
}

/** Its Planner attaches: the line is told, as `resumeLine` tells it. */
function attach(h: ReturnType<typeof harness>): void {
	h.context.plannerNotAttached = undefined;
	Chat.resume(h.context);
}

/** An MCP caller who can be asked about again, and what they were told. */
function keeping(stands = true) {
	let told = { waiting: 0, stands: 0 };
	return {
		told,
		keep: {
			caller: CALLER,
			stands: async () => {
				told.stands++;
				return stands;
			},
			waiting: () => {
				told.waiting++;
			},
		},
	};
}

function entryOf(h: ReturnType<typeof harness>, id: string): Wire.Entry {
	let found = h.chat.entries.find(entry => entry.id === id);
	if (!found) throw new Error("not in the transcript");
	return found;
}

function invoke(
	h: ReturnType<typeof harness>,
	entryId: string,
	keep?: ReturnType<typeof keeping>["keep"],
	notice?: string,
) {
	return Chat.invoke(h.context, ANA, "draft it", undefined, undefined, undefined, notice, {
		entryId,
		...(keep ? { keep } : {}),
	});
}

test("an instruction sent while its machine starts waits in line, says so, and starts once, as its caller's request, when the Planner attaches", async () => {
	let h = harness();
	starting(h);
	let asked: Array<[string, string | undefined, KeptCaller]> = [];
	h.context.callerStands = async (userId, sessionId, caller) => {
		asked.push([userId, sessionId, caller]);
		return true;
	};
	let { keep, told } = keeping();
	expect(await invoke(h, "e1", keep)).toBeUndefined();
	expect(told).toEqual({ waiting: 1, stands: 1 });
	expect(entryOf(h, "e1").queued).toMatchObject({ position: 1, machine: true });
	expect([...h.line.rows.values()]).toEqual([
		expect.objectContaining({ entryId: "e1", invoked: true, sessionId: "session", caller: CALLER }),
	]);
	await Bun.sleep(10);
	expect(h.prompts).toEqual([]);
	// Told twice, as a room hears it from the attachment and again from its runner.
	attach(h);
	Chat.resume(h.context);
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect(h.prompts).toEqual(["@ana: draft it"]);
	// Asked as the line reaches it, again last before the line starts it, and again just before its
	// prompt goes out.
	expect(asked).toEqual([
		["U_ana", "session", CALLER],
		["U_ana", "session", CALLER],
		["U_ana", "session", CALLER],
		["U_ana", "session", CALLER],
	]);
	expect(entryOf(h, "e1").queued?.position).toBeUndefined();
});

test("the same instruction sent again while it waits posts nothing, and it still starts once", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	let first = keeping();
	let again = keeping();
	expect(await invoke(h, "e1", first.keep)).toBeUndefined();
	expect(await invoke(h, "e1", again.keep)).toBeUndefined();
	expect(again.told.waiting).toBe(1);
	expect(h.chat.entries.map(entry => entry.id)).toEqual(["e1"]);
	expect(h.chat.queue.map(item => item.entry)).toEqual(["e1"]);
	attach(h);
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect(h.prompts).toEqual(["@ana: draft it"]);
});

test("a caller whose grant or sign-in ended while it waited has it let go as the Planner attaches, saying so, and no turn starts", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => false;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	attach(h);
	await until(() => h.chat.queue.length === 0);
	await Bun.sleep(10);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toBe(
		"chopin did not read @ana's message: its sender's Chopin sign-in, or the access of the MCP "
			+ "client that sent it, ended while it waited for the Planner's machine.",
	);
	expect([...h.line.rows.values()]).toEqual([]);
});

test("a caller who can't be asked about now holds it, and one no process can ask about never starts", async () => {
	let h = harness();
	starting(h);
	let answer: boolean | undefined = undefined;
	h.context.callerStands = async () => answer;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	attach(h);
	await until(() => entryOf(h, "e1").queued?.held === true);
	expect(h.prompts).toEqual([]);
	expect(h.chat.queue.map(item => item.entry)).toEqual(["e1"]);
	// Kept through a restart into a process that can't ask about its caller: it never starts.
	let next = await reopened(h);
	expect(next.chat.queue.map(item => item.caller)).toEqual([CALLER]);
	next.context.callerStands = undefined;
	attach(next);
	await until(() => next.chat.queue.length === 0);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
});

test("a failed start, a machine that is away, no machine, an automatic follow-up, an orchestrated instruction, or a caller who can't be asked about again is still refused, posting nothing", async () => {
	let refusals = [
		refusal("cant-start", "its machine didn't boot"),
		refusal("start-stalled"),
		refusal("pool-start-paused"),
		refusal("no-machine"),
	];
	for (let refused of refusals) {
		let h = harness();
		h.context.plannerNotAttached = async () => refused;
		let { keep, told } = keeping();
		expect(await invoke(h, "e1", keep), refused.reason).toBe("planner-not-attached");
		expect(told, refused.reason).toEqual({ waiting: 0, stands: 0 });
		expect(h.chat.entries).toEqual([]);
		expect([...h.line.rows.values()]).toEqual([]);
	}
	let h = harness();
	starting(h);
	// No caller to ask about again.
	expect(await invoke(h, "e1")).toBe("planner-not-attached");
	// An automatic follow-up.
	expect(await invoke(h, "e2", keeping().keep, "Automatic follow-up requested by @ana."))
		.toBe("planner-not-attached");
	// Another document's orchestration.
	expect(
		await Chat.invoke(h.context, ANA, "draft it", undefined, undefined, undefined, undefined, {
			entryId: "e3",
			keep: keeping().keep,
			orchestrated: { source: "other", from: "Other" },
		}),
	).toBe("planner-not-attached");
	// Sent from no Chopin login.
	h.context.claimantSessionId = undefined;
	expect(await invoke(h, "e4", keeping().keep)).toBe("planner-not-attached");
	// A caller whose standing ended as it was to be kept.
	h.context.claimantSessionId = "session";
	let ended = keeping(false);
	expect(await invoke(h, "e5", ended.keep)).toBe("planner-not-attached");
	expect(ended.told).toEqual({ waiting: 0, stands: 1 });
	expect(h.chat.entries).toEqual([]);
	expect([...h.line.rows.values()]).toEqual([]);
});

test("a machine that didn't start ends it as failed, and no Planner that attaches afterwards starts it", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	// The line has read the start as it stood when the instruction joined it.
	await Bun.sleep(10);
	h.context.plannerNotAttached = async () => refusal("cant-start", "its machine didn't boot");
	Chat.resume(h.context);
	await until(() => h.chat.queue.length === 0);
	expect(h.chat.entries.at(-1)).toMatchObject({
		turnFailure: { kind: "error", code: "machine-didnt-start", request: "e1" },
	});
	attach(h);
	await Bun.sleep(20);
	expect(h.prompts).toEqual([]);
});

test("a caller whose grant ended while the turn's session opened gets no prompt sent, and Chat says why", async () => {
	let h = harness();
	starting(h);
	let asked = 0;
	// It still stands as the line starts it, and no longer as its prompt would go out.
	let opening = false;
	h.context.callerStands = async () => {
		asked++;
		return !opening;
	};
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	await Bun.sleep(10);
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		opening = true;
		return await open(...args);
	};
	attach(h);
	await until(() => opening && asked >= 4);
	await Bun.sleep(20);
	expect(h.prompts).toEqual([]);
	expect([...h.line.rows.values()]).toEqual([]);
	expect(
		h.chat.entries.some(entry =>
			entry.text
				=== "chopin did not read @ana's message: its sender's Chopin sign-in, or the access "
					+ "of the MCP client that sent it, ended while it waited for the Planner's machine."
		),
	).toBe(true);
});

test("before the Planner is asked for again, a kept instruction whose caller ended is let go, saying so, and one whose caller can't be told about stays", async () => {
	let h = harness();
	starting(h);
	let answers = new Map<string, boolean | undefined>([["U_ana", undefined]]);
	h.context.callerStands = async userId => answers.get(userId);
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	await Chat.letGoEndedCallers(h.context);
	expect(h.chat.queue.map(item => item.entry)).toEqual(["e1"]);
	expect([...h.line.rows.keys()]).toHaveLength(1);
	answers.set("U_ana", false);
	await Chat.letGoEndedCallers(h.context);
	expect(h.chat.queue).toEqual([]);
	expect(entryOf(h, "e1").queued?.position).toBeUndefined();
	expect([...h.line.rows.values()]).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toContain("ended while it waited for the Planner's machine.");
	attach(h);
	await Bun.sleep(20);
	expect(h.prompts).toEqual([]);
});

test("after a restart, a kept instruction whose caller can't be told about yet is held, not ended; once its caller stands it asks for its machine itself, with nothing else to wake it, and starts once the Planner attaches", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	await Bun.sleep(10);
	// The next process: nothing has asked for the machine there yet, and the caller's login isn't
	// open there yet.
	let next = await reopened(h);
	let asked: string[] = [];
	let answer: boolean | undefined = undefined;
	next.context.callerStands = async () => answer;
	next.context.plannerNotAttached = async () =>
		asked.length ? refusal("still-starting") : refusal("no-machine");
	next.context.askForWaiting = async item => {
		asked.push(item.userId);
		return "asked";
	};
	/** Waits for `condition` on promises alone, as the timers are fake meanwhile. */
	let settled = async (condition: () => boolean) => {
		for (let turn = 0; turn < 10_000 && !condition(); turn++) await Promise.resolve();
		expect(condition()).toBe(true);
	};
	jest.useFakeTimers();
	try {
		Chat.resume(next.context);
		// Held, and the line done with it for now.
		await settled(() => entryOf(next, "e1").queued?.held === true && !next.chat.starting);
		expect(next.chat.queue.map(item => item.entry)).toEqual(["e1"]);
		expect(next.chat.entries.some(entry => entry.turnFailure)).toBe(false);
		expect(asked).toEqual([]);
		// Its login opens; the hold asks again by itself.
		answer = true;
		setSystemTime(new Date(Date.now() + 30_000));
		jest.advanceTimersByTime(30_000);
		await settled(() => asked.length === 1);
	} finally {
		jest.useRealTimers();
		setSystemTime();
	}
	expect(asked).toEqual(["U_ana"]);
	await Bun.sleep(10);
	expect(next.chat.queue.map(item => item.entry)).toEqual(["e1"]);
	expect(entryOf(next, "e1").queued?.held).toBeUndefined();
	expect(next.prompts).toEqual([]);
	attach(next);
	await until(() => next.prompts.length === 1);
	expect(next.prompts).toEqual(["@ana: draft it"]);
});

/** Ana's and Bo's kept instructions, waiting in that order, in a process where nothing asked yet. */
async function twoKept() {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	expect(
		await Chat.invoke(
			h.context,
			{ id: "U_bo", login: "bo" },
			"review it",
			undefined,
			undefined,
			undefined,
			undefined,
			{ entryId: "e2", keep: keeping().keep },
		),
	).toBeUndefined();
	await Bun.sleep(10);
	let next = await reopened(h);
	let asked: string[] = [];
	next.context.callerStands = async () => true;
	next.context.plannerNotAttached = async () =>
		asked.length ? refusal("still-starting") : refusal("no-machine");
	return { next, asked };
}

test("where the line's own ask can't tell whether Ana may still edit, only Ana's instruction is held; Bo's asks for the machine and nothing ends", async () => {
	let { next, asked } = await twoKept();
	next.context.askForWaiting = async item => {
		if (item.userId === "U_ana") return "unknown";
		asked.push(item.userId);
		return "asked";
	};
	Chat.resume(next.context);
	await until(() => asked.length === 1 && !next.chat.starting);
	expect(asked).toEqual(["U_bo"]);
	expect(entryOf(next, "e1").queued).toMatchObject({ held: true, machine: true });
	expect(next.chat.queue.map(item => item.entry)).toEqual(["e1", "e2"]);
	expect(next.chat.entries.some(entry => entry.turnFailure)).toBe(false);
});

test("where the line's own ask finds Ana may no longer edit, Ana's instruction is let go as unread, not as a failed start, and Bo's waits on", async () => {
	let { next, asked } = await twoKept();
	next.context.askForWaiting = async item => {
		if (item.userId === "U_ana") return "denied";
		asked.push(item.userId);
		return "asked";
	};
	Chat.resume(next.context);
	await until(() => asked.length === 1 && !next.chat.starting);
	expect(next.chat.queue.map(item => item.entry)).toEqual(["e2"]);
	expect(
		next.chat.entries.some(entry =>
			entry.text
				=== "chopin did not read @ana's message: its sender can no longer edit this document."
		),
	).toBe(true);
	expect(next.chat.entries.some(entry => entry.turnFailure)).toBe(false);
});

test("where the line's own ask finds Ana's instruction past its hour, it alone ends as unanswered", async () => {
	let { next, asked } = await twoKept();
	next.context.askForWaiting = async item => {
		if (item.userId === "U_ana") return "over";
		asked.push(item.userId);
		return "asked";
	};
	Chat.resume(next.context);
	await until(() => asked.length === 1 && !next.chat.starting);
	expect(next.chat.queue.map(item => item.entry)).toEqual(["e2"]);
	expect(next.chat.entries.filter(entry => entry.turnFailure).map(entry => entry.turnFailure))
		.toEqual([expect.objectContaining({ code: "machine-didnt-start", request: "e1" })]);
});

test("a release from before kept instructions, which reads no kept row, finds its entry waiting with no row and never starts it", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	await Bun.sleep(10);
	// What such a release reads of the line: the rows of the messages it knows, not the kept one's.
	let rows = (await h.line.list("room")).filter(row => !row.caller);
	let restored = Chat.restore(structuredClone(h.chat.entries), false, rows);
	expect(restored.queue).toEqual([]);
	expect(restored.entries.find(entry => entry.id === "e1")?.queued?.position).toBeUndefined();
});

test("after a restart with nothing asked for a machine, a person's message ahead of a kept instruction whose caller can't be told about ends alone; the kept one is held, not ended", async () => {
	let h = harness();
	starting(h);
	h.context.callerStands = async () => true;
	// Bo's own Chat message waits for the machine, and Ana's kept instruction behind it.
	let bo = member("@chopin review it");
	await Chat.send(
		h.context,
		{ data: { handle: "bo", principalId: "U_bo" }, send() {} } as unknown as Socket,
		bo,
	);
	expect(await invoke(h, "e1", keeping().keep)).toBeUndefined();
	await Bun.sleep(10);
	expect(h.chat.queue.map(item => item.entry)).toEqual([bo.requestId, "e1"]);
	// The next process: no runner was recovered, nothing asked, and Ana's login isn't open there.
	let next = await reopened(h);
	next.context.callerStands = async () => undefined;
	next.context.plannerNotAttached = async () => refusal("no-machine");
	next.context.askForWaiting = async () => "unknown";
	Chat.resume(next.context);
	await until(() => entryOf(next, "e1").queued?.held === true && !next.chat.starting);
	expect(next.chat.queue.map(item => item.entry)).toEqual(["e1"]);
	expect(next.chat.entries.filter(entry => entry.turnFailure).map(entry => entry.turnFailure))
		.toEqual([expect.objectContaining({ code: "machine-didnt-start", request: bo.requestId })]);
});
