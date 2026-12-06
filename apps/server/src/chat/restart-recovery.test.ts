/**
 * A turn a restart cuts off that cannot be handed to the next process (one run in this process, or
 * on a client that takes no hand-over): Chat says so, and a person's message whose reply it cut off
 * waits in line again, at the place it was sent, for the next process to pick up once. That process
 * runs it again as at first when the cut attempt called nothing but reads, goes on from the agent's
 * saved session when it called a write and its harness keeps one, and otherwise leaves the notice
 * and its Retry.
 */
import { afterEach, expect, test } from "bun:test";

import * as Chat from "./service";
import {
	harness,
	installJobCleanup,
	JOB,
	member,
	reopened,
	savedLine,
	socket,
	until,
} from "./job.test-fixtures";

import type { Socket } from "../wire";

installJobCleanup();
afterEach(() => Chat.holdStarts(false));

const WAITS = "A restart interrupted this reply, so @ana's message waits to be answered again.";

function speaking(handle: string): Socket {
	return { data: { handle, principalId: `U_${handle}` }, send() {} } as unknown as Socket;
}

/**
 * A turn on @ana's message that has made the calls `made` (read_plan reads, refine_decision
 * writes), each reported unless `reported` is false: a call made whose result has not come back.
 */
async function running(made: Array<"read_plan" | "refine_decision">, reported = true) {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	h.emit("assistant.message_delta", { messageId: "m1", deltaContent: "Writing" });
	made.forEach((toolName, at) => {
		h.emit("tool.execution_start", { toolCallId: `call-${at}`, toolName });
		if (!reported) return;
		h.emit("tool.execution_complete", {
			toolCallId: `call-${at}`,
			success: true,
			result: { content: "{}" },
		});
	});
	await until(() => h.chat.entries.flatMap(entry => entry.tools ?? []).length === made.length);
	return h;
}

/** What a restart does once its turn-wait runs out: starts held, the turn cut off. */
async function restart(h: ReturnType<typeof harness>): Promise<void> {
	Chat.holdStarts();
	Chat.interrupt(h.chat, Chat.RESTART_INTERRUPTED);
	await Chat.settled(h.chat);
	await until(() => !h.chat.busy);
}

/** The next process: it opens what was saved and starts the line, as `resumeLine` does. */
async function nextProcess(h: ReturnType<typeof harness>) {
	Chat.holdStarts(false);
	let next = await reopened(h);
	Chat.resume(next.context);
	return next;
}

test("a reply that only read is run again by the next process, once, as at first, its cut attempt taken out", async () => {
	let h = await running(["read_plan"]);
	await restart(h);
	expect(h.chat.entries.at(-1)?.text).toBe(WAITS);
	// Nobody is offered a Retry of a message that waits to be answered.
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(await savedLine(h)).toEqual(["write the plan"]);

	let next = await nextProcess(h);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan"]);
	expect(next.frames).toContainEqual(expect.objectContaining({ kind: "chat:removed" }));
	next.emit("assistant.message_delta", { messageId: "m2", deltaContent: "Done." });
	next.emit("session.idle");
	await until(() => !next.chat.busy);
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan", "Done."]);
});

for (let reported of [true, false]) {
	test(`a reply that called a write ${reported ? "that reported" : "that had not reported"} is not run again: it is gone on with from the saved session, told what each call truly came to`, async () => {
		let h = await running(["read_plan", "refine_decision"], reported);
		h.context.config.harness = "atomic";
		h.context.sessionForks = { prepareTurn: () => ({}), finishTurn: () => {} };
		await restart(h);
		expect(h.chat.entries.at(-1)?.text).toBe(WAITS);

		let next = await nextProcess(h);
		next.context.config.harness = "atomic";
		next.context.sessionForks = { prepareTurn: () => ({}), finishTurn: () => {} };
		Chat.resume(next.context);
		await until(() => next.prompts.length === 1);
		let prompt = next.prompts[0]!;
		expect(prompt).toContain("Chopin restarted while you were answering @ana's message");
		expect(prompt).toContain(reported ? "- read_plan: it completed" : "- read_plan: No result");
		expect(prompt).toContain(
			reported
				? "- refine_decision: it completed"
				: "- refine_decision: No result: a restart interrupted the turn before this call reported one. It may have been applied.",
		);
		expect(prompt).toContain("Do not repeat a call that took effect");
		// Whatever the saved session holds, the message is given again, once, after what became of it.
		expect(prompt.split("write the plan")).toHaveLength(2);
		expect(prompt.endsWith("@ana: write the plan")).toBe(true);
		// What the cut attempt wrote stays: the reply goes on after it.
		expect(next.chat.entries.map(entry => entry.text)).toContain("Writing");
	});
}

test("a reply that called a write on a harness that keeps no session is left with the notice and its Retry", async () => {
	let h = await running(["refine_decision"]);
	await restart(h);
	expect(h.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "error" });
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeDefined();
	expect(await savedLine(h)).toEqual([]);
});

test("a reply a restart left with its Retry is retried in the next process by the account that sent it, and by no other", async () => {
	let h = await running(["refine_decision"]);
	await restart(h);
	let request = h.chat.entries.at(-1)?.turnFailure?.request;
	expect(request).toBeDefined();
	let next = await nextProcess(h);
	let said = (principalId: string) => {
		let frames: Array<{ kind: string; message?: string }> = [];
		let ws = {
			data: { handle: "ana", principalId },
			send: (raw: string) => frames.push(JSON.parse(raw)),
		} as unknown as Socket;
		return { ws, frames };
	};
	let other = said("U_someone_else");
	await Chat.retry(next.context, other.ws, {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request!,
	});
	expect(other.frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "only the person who sent the message can retry its reply",
		}),
	]);
	let own = said("U_ana");
	await Chat.retry(next.context, own.ws, {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request!,
	});
	expect(own.frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: request })]);
});

test("a message is picked up once: cut again after it was, it is left with the notice and its Retry", async () => {
	let h = await running(["read_plan"]);
	await restart(h);
	let next = await nextProcess(h);
	await until(() => next.prompts.length === 1);
	await restart(next);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(await savedLine(next)).toEqual([]);
});

test("a message sent back to the line waits where it was sent, ahead of one sent after it", async () => {
	let h = await running(["read_plan"]);
	h.context.steers = undefined;
	h.context.config.harness = "copilot-sdk";
	await Chat.send(h.context, speaking("bo"), member("@chopin and then this"));
	await until(() => h.chat.queue.length === 1);
	await restart(h);
	expect(await savedLine(h)).toEqual(["write the plan", "and then this"]);
});

test("a reply whose write was called but has not reported is not run again, though nothing says it was applied", async () => {
	let h = await running(["refine_decision"], false);
	await restart(h);
	expect(h.chat.entries.flatMap(entry => entry.tools ?? []).map(tool => tool.status)).toEqual([
		"failed",
	]);
	expect(h.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(await savedLine(h)).toEqual([]);
});

test("a background job whose owner can't be had because its process began stopping as it opened goes back to wait, its attempts unspent", async () => {
	let h = harness();
	h.context.activeOwner = async () => {
		Chat.holdStarts();
		return undefined;
	};
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	expect(await job).toMatchObject({ status: "preempted" });
	expect(h.prompts).toEqual([]);
});

test("a background job a restart cuts off goes back to wait, its attempts unspent", async () => {
	let h = harness();
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await until(() => h.prompts.length === 1);
	await restart(h);
	expect(await job).toMatchObject({ status: "preempted" });
});
