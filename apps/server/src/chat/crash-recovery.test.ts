/**
 * A process that dies while a turn runs (killed, so nothing of its own shutdown runs) leaves the
 * reply as it was last saved. The next process sends the person's message whose reply it cut off
 * back to wait in line once, as a restart's cut does, where that is safe: run again as at first when
 * the cut attempt called nothing but reads, gone on with from the agent's saved session when it
 * called a write and its harness keeps one. Otherwise Chat says the reply was not run again, and
 * offers Retry.
 */
import { afterEach, expect, test } from "bun:test";

import * as Chat from "./service";
import { appendEntries } from "./chronology";
import { harness, installJobCleanup, member, socket, until } from "./job.test-fixtures";
import { queueRows } from "./job-harness.test-fixtures";
import { MemoryStorage } from "../storage/memory/adapter";
import { testLease } from "../storage/contract-support";
import { senderSignedIn } from "./sender-access";
import { SteerUnsent } from "../harness/turn-errors";
import { HandedTurn } from "../harness/remote/handed-turns";
import { guard } from "./handover";

import type { Chat as Wire } from "@chopin/protocol";
import type { Socket } from "../wire";

installJobCleanup();
afterEach(() => Chat.holdStarts(false));

const WAITS = "Chopin stopped during this reply, so @ana's message waits to be answered again.";

function speaking(handle: string): Socket {
	return { data: { handle, principalId: `U_${handle}` }, send() {} } as unknown as Socket;
}

/** Emits the calls `made` on the running turn (read_plan reads, refine_decision writes). */
async function calls(h: ReturnType<typeof harness>, made: Array<"read_plan" | "refine_decision">) {
	let before = h.chat.entries.flatMap(entry => entry.tools ?? []).length;
	h.emit("assistant.message_delta", { messageId: `m${before}`, deltaContent: "Writing" });
	made.forEach((toolName, at) => {
		h.emit("tool.execution_start", { toolCallId: `call-${before + at}`, toolName });
	});
	await until(() =>
		h.chat.entries.flatMap(entry => entry.tools ?? []).length === before + made.length
	);
}

/** A Chat whose saves keep a copy of its transcript as saved (`saved`), as storage would. */
function recorded(h = harness()) {
	let saved: Wire.Entry[] = [];
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	return Object.assign(h, { saved: () => saved });
}

/** A turn on @ana's message, sent while nothing ran, that has made the calls `made`. */
async function running(made: Array<"read_plan" | "refine_decision">, setUp = (_: Recorded) => {}) {
	let h = recorded();
	setUp(h);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	await calls(h, made);
	return h;
}

type Recorded = ReturnType<typeof recorded>;

/**
 * What a process killed now leaves behind, opened by the next one: the transcript as it last saved
 * it and the line's rows, nothing of this process's shutdown run. The next process's own saves are
 * kept too, for a kill of it in turn.
 */
async function killed(h: Recorded, options: Chat.RestoreOptions = {}) {
	let line = queueRows();
	for (let row of h.line.rows.values()) await line.put(undefined, structuredClone(row));
	let next = recorded(harness(true, line));
	let restored = Chat.restore(
		structuredClone(h.saved()),
		false,
		await line.list("room"),
		"",
		options,
	);
	Object.assign(next.chat, {
		entries: restored.entries,
		queue: restored.queue,
		...(restored.staleRows ? { staleRows: restored.staleRows } : {}),
		...(restored.senders ? { senders: restored.senders } : {}),
	});
	return next;
}

function atomic(h: Recorded): void {
	h.context.config.harness = "atomic";
	h.context.sessionForks = { prepareTurn: () => ({}), finishTurn: () => {} };
}

test("a reply that only read, cut off by a process that died, is run again by the next process, once, as at first", async () => {
	let h = await running(["read_plan"]);
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	// Nobody is offered a Retry of a message that waits to be answered.
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(next.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
	// Clients are told it waits again: its waiting state is a newer revision than any they had.
	expect(next.chat.entries[0]?.queued).toEqual({ rev: 1, position: 1 });

	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan"]);
	next.emit("assistant.message_delta", { messageId: "again", deltaContent: "Done." });
	next.emit("session.idle");
	await until(() => !next.chat.busy);
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan", "Done."]);
	// Its turn ended here: nothing is left running, and its row is gone.
	expect(next.line.rows.size).toBe(0);
	expect(next.chat.entries.some(entry => "turnRunning" in entry)).toBe(false);
});

test("a message that waited in line, its reply cut off by a process that died, waits in line again", async () => {
	let h = recorded();
	h.context.steers = () => false;
	await Chat.send(h.context, speaking("bo"), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.chat.queue.length === 1);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	// Its row stays while its turn runs.
	expect([...h.line.rows.values()].map(row => row.handle)).toEqual(["ana"]);
	await calls(h, ["read_plan"]);

	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a reply that called a write is gone on with from the saved session, told what each call came to, where the harness keeps one", async () => {
	let h = await running(["read_plan", "refine_decision"]);
	let next = await killed(h, { continues: true });
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	atomic(next);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	let prompt = next.prompts[0]!;
	expect(prompt).toContain("Chopin restarted while you were answering @ana's message");
	expect(prompt).toContain(
		"- refine_decision: No result: a restart interrupted the turn before this call reported one. It may have been applied.",
	);
	expect(prompt).toContain("Do not repeat a call that took effect");
	// The saved session may hold neither the message nor the reply: both are given again.
	expect(prompt).toContain("@ana: write the plan");
	expect(prompt).toContain("What you had written of the reply:\nWriting");
	// What the cut attempt wrote stays: the reply goes on after it.
	expect(next.chat.entries.map(entry => entry.text)).toContain("Writing");
});

test("a reply gone on with after a restart is told again which child document was open", async () => {
	let h = await running(["read_plan", "refine_decision"]);
	for (let row of h.line.rows.values()) row.focus = { channelId: "C_child", title: "Rollout" };
	let next = await killed(h, { continues: true });
	atomic(next);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain(
		'The member is viewing the nested document "Rollout" (child id C_child).',
	);
});

test("a thread's answer copied into Chat after a cut message is not part of its cut reply: not given again, and not taken out", async () => {
	for (let continues of [false, true]) {
		let h = await running(continues ? ["read_plan", "refine_decision"] : ["read_plan"]);
		// A thread's answer to a message also sent to Chat lands in Chat meanwhile, as a copy.
		appendEntries(h.chat, {
			id: "thread-answer",
			author: { kind: "agent" },
			text: "The thread's answer.",
			ts: 0,
			fromThread: "thread-root",
		});
		await h.context.persist();
		let next = await killed(h, { continues });
		if (continues) atomic(next);
		Chat.resume(next.context);
		await until(() => next.prompts.length === 1);
		expect(next.prompts[0]).not.toContain("The thread's answer.");
		expect(next.chat.entries.map(entry => entry.id)).toContain("thread-answer");
	}
});

test("a reply that called a write where no session is kept is not run again: Chat says so, and offers Retry", async () => {
	let h = await running(["refine_decision"]);
	let request = h.chat.entries[0]!.id;
	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(next.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "error", request });
	Chat.resume(next.context);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
});

test("the Retry Chat offers for a reply cut off while a child document was open runs it with that child open", async () => {
	let h = await running(["refine_decision"]);
	for (let row of h.line.rows.values()) row.focus = { channelId: "C_child", title: "Rollout" };
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.turnFailure).toMatchObject({
		request: h.chat.entries[0]!.id,
		focus: "C_child",
	});
});

test("a message given to a turn while it ran is not that turn's reply: a turn that may have changed something and saved nothing of its own is not gone on with", async () => {
	let h = recorded();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	await h.chat.beforeWrite!();
	await Chat.send(h.context, speaking("bo"), member("and add tests"));
	await until(() => h.chat.entries.some(entry => entry.text === "and add tests"));
	await h.context.persist();
	let next = await killed(h, { continues: true });
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
});

test("a thread's answer copied into Chat while a Chat turn ran is not that turn's reply: a turn that may have changed something and saved nothing of its own is not gone on with", async () => {
	let h = recorded();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	await h.chat.beforeWrite!();
	// A thread's answer to a message also sent to Chat lands in Chat meanwhile, as a copy.
	appendEntries(h.chat, {
		id: "thread-answer",
		author: { kind: "agent" },
		text: "The thread's answer.",
		ts: 0,
		fromThread: "thread-root",
	});
	await h.context.persist();
	let next = await killed(h, { continues: true });
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
});

test("a reply a process that died cut off is retried in the next process by the account that sent its message, from the row its turn kept, and by no other", async () => {
	let h = await running(["refine_decision"]);
	let request = h.chat.entries[0]!.id;
	let next = await killed(h);
	let said = (principalId: string) => {
		let frames: Array<{ kind: string; message?: string }> = [];
		let ws = {
			data: { handle: "ana", principalId },
			send: (raw: string) => frames.push(JSON.parse(raw)),
		} as unknown as Socket;
		return { ws, frames };
	};
	// Another account that holds the sender's login now.
	let other = said("U_someone_else");
	await Chat.retry(next.context, other.ws, {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request,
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
		message: request,
	});
	expect(own.frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: request })]);
});

test("a message is sent back once: its reply cut off again by a process that died, it is not run a third time", async () => {
	let h = await running(["read_plan"]);
	let next = await killed(h);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	await calls(next, ["read_plan"]);

	let third = await killed(next);
	expect(third.chat.queue).toEqual([]);
	expect(third.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	Chat.resume(third.context);
	await Bun.sleep(10);
	expect(third.prompts).toEqual([]);
});

test("a message sent back whose sender can no longer edit is let go, saying why, and not run", async () => {
	let h = await running(["read_plan"]);
	let next = await killed(h);
	next.context.writes = async () => false;
	Chat.resume(next.context);
	await until(() =>
		next.chat.entries.some(entry => /did not read @ana's message/.test(entry.text))
	);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
	expect(next.chat.queue).toEqual([]);
});

test("a row left behind for a message that was answered is never run again when a later reply is cut off", async () => {
	let h = recorded();
	h.context.steers = () => false;
	await Chat.send(h.context, socket(), member("@chopin answered already"));
	await until(() => h.prompts.length === 1);
	let remove = h.line.delete;
	h.line.delete = async () => {
		throw new Error("storage is down");
	};
	h.emit("assistant.message_delta", { messageId: "a1", deltaContent: "Done." });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	h.line.delete = remove;
	expect(h.line.rows.size).toBe(1);
	// The next message's row cannot be saved: its turn runs, marked as running with no row.
	let put = h.line.put;
	h.line.put = async () => {
		throw new Error("storage is down");
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 2);
	h.line.put = put;
	await calls(h, ["read_plan"]);
	// Something else saves the transcript while the reply runs.
	await h.context.persist();

	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	Chat.resume(next.context);
	await until(() => next.line.rows.size === 0);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
});

test("a reply that ended leaves no row and no running mark, and no client is ever sent the mark", async () => {
	let h = await running(["read_plan"]);
	let request = h.chat.entries[0]!;
	expect("turnRunning" in request).toBe(true);
	expect("turnRunning" in Chat.publicEntry(request)).toBe(false);
	h.emit("tool.execution_complete", {
		toolCallId: "call-0",
		success: true,
		result: { content: "{}" },
	});
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect("turnRunning" in request).toBe(false);
	expect(h.line.rows.size).toBe(0);
	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan", "Writing"]);
});

test("a change is saved as one the turn may have made before it runs, so a reply cut off before its line was saved is never run again as at first", async () => {
	let h = await running(["read_plan"]);
	// What a call that may change something waits for before it runs.
	await h.chat.beforeWrite!();
	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(h.chat.entries[0]!.id);
});

test("a machine's Planner's reply cut off by a process that died is never run again by itself: Chat says so, and offers Retry", async () => {
	let h = await running(["read_plan"], h => h.context.config.harness = "remote");
	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(h.chat.entries[0]!.id);
});

test("a change waits for that save, and is refused when it fails; the next change tries the save again", async () => {
	let h = await running(["read_plan"]);
	let persist = h.context.persist;
	h.context.persist = async () => {
		throw new Error("storage is down");
	};
	await expect(h.chat.beforeWrite!()).rejects.toThrow(
		"Chopin couldn't save its progress before this change, so the change wasn't made.",
	);
	h.context.persist = persist;
	await h.chat.beforeWrite!();
	expect("turnWrote" in h.saved()[0]!).toBe(true);
});

for (
	let [signedIn, why] of [
		["signed-out", "its sender signed out of Chopin after a restart stopped its reply."],
		["refused", "GitHub refused its sender's sign-in after a restart stopped its reply."],
	] as const
) {
	test(`a message sent back whose sender ${signedIn === "refused" ? "GitHub refused" : "signed out"} meanwhile is let go, saying why, and not run`, async () => {
		let h = await running(["read_plan"]);
		let next = await killed(h);
		let asked: Array<[string, string | undefined]> = [];
		next.context.signedIn = async (userId, sessionId) => {
			asked.push([userId, sessionId]);
			return signedIn;
		};
		Chat.resume(next.context);
		await until(() => next.chat.entries.some(entry => entry.text.endsWith(why)));
		await Bun.sleep(10);
		expect(asked).toEqual([["U_ana", "session"]]);
		expect(next.prompts).toEqual([]);
		expect(next.chat.queue).toEqual([]);
		expect(next.line.rows.size).toBe(0);
	});
}

test("an MCP caller's message sent back, whose sender's only login a browser signed out of, though kept for other work, is let go and not run", async () => {
	let h = await running(["read_plan"]);
	// Its row as an MCP caller's is saved: with no login of theirs.
	for (let row of h.line.rows.values()) delete row.sessionId;
	let storage = new MemoryStorage();
	let now = new Date();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now });
	await storage.sessions.create({
		id: "L_ana",
		userId: "U_ana",
		createdAt: now,
		expiresAt: new Date(now.getTime() + 60 * 60_000),
		credentials: { secretHash: new Uint8Array(32), ciphertext: new Uint8Array(8), revision: 1 },
	});
	let lease = await testLease(storage);
	await storage.sessions.rest(
		"L_ana",
		"planner",
		{ session: "S_other", turn: "T_other" },
		now,
		lease,
	);
	expect((await storage.sessions.signOut("L_ana", now, lease)).outcome).toBe("held");
	let next = await killed(h);
	let asked: Array<string | undefined> = [];
	next.context.signedIn = (userId, sessionId) => {
		asked.push(sessionId);
		return senderSignedIn(storage, userId, sessionId, new Date());
	};
	Chat.resume(next.context);
	await until(() =>
		next.chat.entries.some(entry =>
			entry.text.endsWith("its sender signed out of Chopin after a restart stopped its reply.")
		)
	);
	await Bun.sleep(10);
	expect(asked).toEqual([undefined]);
	expect(next.prompts).toEqual([]);
	expect(next.chat.queue).toEqual([]);
});

for (
	let [signedIn, why] of [
		["signed-out", "its sender signed out of Chopin after a restart stopped its reply."],
		["refused", "GitHub refused its sender's sign-in after a restart stopped its reply."],
		[
			"pending",
			"whether its sender is still signed in to Chopin couldn't be confirmed after a restart stopped its reply.",
		],
	] as const
) {
	test(`a message sent back whose sender's sign-in becomes ${signedIn} as its start is saved never reaches the Planner: Chat says why, and nothing is left running`, async () => {
		let h = await running(["read_plan"]);
		let next = await killed(h);
		let now: Chat.Room["signedIn"] = async () => "live";
		next.context.signedIn = (...args) => now!(...args);
		let save = next.context.persist;
		next.context.persist = async (...args) => {
			// The sign-in changes while the line saves that the message started.
			if (next.chat.entries.some(entry => "turnRunning" in entry)) now = async () => signedIn;
			return save(...args);
		};
		Chat.resume(next.context);
		await until(() => next.chat.entries.some(entry => entry.text.endsWith(why)));
		await until(() => !next.chat.busy);
		await Bun.sleep(10);
		expect(next.prompts).toEqual([]);
		expect(next.saved().some(entry => "turnRunning" in entry)).toBe(false);
		expect(next.line.rows.size).toBe(0);
	});
}

test("a message sent back whose sender's refusal can't be confirmed yet waits, and runs once it can", async () => {
	let h = await running(["read_plan"]);
	let next = await killed(h);
	let signedIn: Chat.Room["signedIn"] = async () => "pending";
	next.context.signedIn = (...args) => signedIn!(...args);
	Chat.resume(next.context);
	await until(() => !!next.chat.entries[0]?.queued?.held);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
	signedIn = async () => "live";
	Chat.holdStarts(false);
	next.chat.heldSenders?.clear();
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a message that waited in line and was never cut off starts without being asked whether its sender is signed in", async () => {
	let h = recorded();
	h.context.steers = () => false;
	let asked = 0;
	h.context.signedIn = async () => {
		asked++;
		return "signed-out";
	};
	await Chat.send(h.context, speaking("bo"), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.chat.queue.length === 1);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(asked).toBe(0);
});

/** A turn whose reply part and calls `made` all finished, saved before its next step, its end not. */
async function between(made: Array<"read_plan" | "refine_decision">, setUp = (_: Recorded) => {}) {
	let h = await running(made, setUp);
	made.forEach((_, at) =>
		h.emit("tool.execution_complete", {
			toolCallId: `call-${at}`,
			success: true,
			result: { content: "{}" },
		})
	);
	h.emit("assistant.message", { messageId: "m0" });
	await until(() =>
		h.chat.entries.flatMap(entry => entry.tools ?? []).every(tool => tool.status === "done")
		&& !h.chat.entries.some(entry => entry.streaming)
	);
	await h.context.persist();
	return h;
}

test("a reply cut off between its steps, nothing of it mid-way, is still picked up: run again when it only read", async () => {
	let h = await between(["read_plan"]);
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a reply cut off between its steps after a write is gone on with where the harness keeps the session, and says so with Retry where not", async () => {
	let kept = await between(["refine_decision"]);
	let next = await killed(kept, { continues: true });
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	atomic(next);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("- refine_decision: it completed");

	let lost = await between(["refine_decision"]);
	let without = await killed(lost);
	expect(without.chat.queue).toEqual([]);
	expect(without.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(without.chat.entries.at(-1)?.turnFailure?.request).toBe(lost.chat.entries[0]!.id);
});

test("a turn whose end couldn't be saved keeps its row, so a process that takes over still sends its message back", async () => {
	let h = await running(["read_plan"]);
	h.context.persist = async () => {
		throw new Error("storage is down");
	};
	h.emit("tool.execution_complete", {
		toolCallId: "call-0",
		success: true,
		result: { content: "{}" },
	});
	h.emit("assistant.message_delta", { messageId: "m9", deltaContent: "Done." });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.line.rows.size).toBe(1);
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	expect(next.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
});

/**
 * bo's turn runs while ana's message waits in line, bo's reply lands after it, then ana's turn starts
 * and, before saving anything of its own, the process dies.
 */
async function behindAReply(setUp = (_: Recorded) => {}) {
	let h = recorded();
	h.context.steers = () => false;
	setUp(h);
	await Chat.send(h.context, speaking("bo"), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.chat.queue.length === 1);
	h.emit("assistant.message_delta", { messageId: "bo", deltaContent: "Drafted." });
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	return h;
}

test("a message that waited behind an earlier reply, cut off before saving anything of its own, waits in line again and the earlier reply stays", async () => {
	let h = await behindAReply();
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
	expect(next.chat.entries.map(entry => entry.text)).toEqual([
		"draft it",
		"write the plan",
		"Drafted.",
	]);
});

test("on a machine's Planner, a message that waited behind an earlier reply and was cut off says so, with Retry", async () => {
	let h = await behindAReply(h => h.context.config.harness = "remote");
	let request = h.chat.entries.find(entry => entry.text === "write the plan")!.id;
	let next = await killed(h);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(request);
});

test("where the harness keeps the session, a message whose turn saved nothing of its own is not gone on with: Chat says so, with Retry", async () => {
	let h = await behindAReply();
	await h.chat.beforeWrite!();
	let next = await killed(h, { continues: true });
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
});

test("a restart that sends a message back from behind an earlier reply keeps that reply when the message runs again", async () => {
	let h = await behindAReply();
	await calls(h, ["read_plan"]);
	Chat.holdStarts();
	Chat.interrupt(h.chat, Chat.RESTART_INTERRUPTED);
	await Chat.settled(h.chat);
	await until(() => !h.chat.busy);
	Chat.holdStarts(false);
	let next = await killed(h);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.chat.entries.map(entry => entry.text)).toEqual([
		"draft it",
		"write the plan",
		"Drafted.",
	]);
});

test("a message sent while nothing ran, its process killed once the message was saved and before anything else was, waits in line again", async () => {
	let h = recorded();
	let save = h.context.persist;
	let saves = 0;
	// Only the save that keeps the message lands: the process dies before any other.
	h.context.persist = async (...args) => {
		if (++saves === 1) await save(...args);
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a Retry whose process is killed once the retry was saved and before anything else was waits in line again", async () => {
	let h = recorded();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	let request = h.chat.entries.at(-1)?.turnFailure?.request;
	expect(request).toBeString();
	let save = h.context.persist;
	let saves = 0;
	// Only the save that takes the failed attempt out lands: the process dies before any other.
	h.context.persist = async (...args) => {
		if (++saves === 1) await save(...args);
	};
	await Chat.retry(h.context, socket(), {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request!,
	});
	await until(() => h.prompts.length === 2);
	let next = await killed(h);
	expect(next.chat.entries.map(entry => entry.text)).toEqual(["write the plan", WAITS]);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a save of the transcript while a Retry's row is being saved still shows the failed attempt and its Retry", async () => {
	let h = recorded();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	let request = h.chat.entries.at(-1)?.turnFailure?.request;
	expect(request).toBeString();
	let put = h.line.put;
	let entered = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		entered.resolve();
		await release.promise;
		return put(...args);
	};
	let retrying = Chat.retry(h.context, socket(), {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request!,
	});
	await entered.promise;
	// Another save of the transcript lands meanwhile, and the process dies after it.
	await h.context.persist();
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(request);
	release.resolve();
	await retrying;
	// Here, where nothing died, the Retry runs.
	await until(() => h.prompts.length === 2);
	expect(h.saved().map(entry => entry.text)).toEqual(["write the plan"]);
});

test("an instruction an MCP caller gave while nothing ran, its process killed once it was saved and before anything else was, waits in line again", async () => {
	let h = recorded();
	let save = h.context.persist;
	let saves = 0;
	// Only the save that keeps the instruction lands: the process dies before any other.
	h.context.persist = async (...args) => {
		if (++saves === 1) await save(...args);
	};
	expect(await Chat.invoke(h.context, { id: "U_ana", login: "ana" }, "write the plan"))
		.toBeUndefined();
	await until(() => h.prompts.length === 1);
	let next = await killed(h);
	expect(next.chat.entries.at(-1)?.text).toBe(WAITS);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

test("a restart that cuts a reply once it saved that a change is about to run, before the change's line is in the transcript, never runs it again as at first", async () => {
	let h = await running(["read_plan"]);
	let request = h.chat.entries[0]!.id;
	// A change is about to run: the turn saved that it may have changed something.
	await h.chat.beforeWrite!();
	Chat.holdStarts();
	Chat.interrupt(h.chat, Chat.RESTART_INTERRUPTED);
	await until(() => !h.chat.busy);
	await h.context.persist();
	let next = await killed(h);
	Chat.holdStarts(false);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(request);
	Chat.resume(next.context);
	await Bun.sleep(20);
	expect(next.prompts).toEqual([]);
});

test("a restart that cuts a machine's Planner's reply that showed only reads never runs it again as at first: the machine may have run calls of its own", async () => {
	let h = await running(["read_plan"], h => h.context.config.harness = "remote");
	let request = h.chat.entries[0]!.id;
	Chat.holdStarts();
	Chat.interrupt(h.chat, Chat.RESTART_INTERRUPTED);
	await until(() => !h.chat.busy);
	await h.context.persist();
	let next = await killed(h);
	Chat.holdStarts(false);
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.at(-1)?.turnFailure?.request).toBe(request);
	Chat.resume(next.context);
	await Bun.sleep(20);
	expect(next.prompts).toEqual([]);
});

test("a Retry where nothing keeps rows runs, but isn't marked as running: nothing could send it back", async () => {
	let h = recorded();
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	let request = h.chat.entries.at(-1)?.turnFailure?.request;
	(h.context.auth.storage as { chatQueue?: unknown }).chatQueue = undefined;
	await Chat.retry(h.context, socket(), {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: request!,
	});
	await until(() => h.prompts.length === 2);
	expect(h.saved().some(entry => "turnRunning" in entry)).toBe(false);
});

test("a reply nobody's message marked as running, cut off by a process that died, is still said to have been cut off", () => {
	for (
		let cut of [
			{ id: "a", author: { kind: "agent" as const }, text: "Draft", ts: 2, streaming: true },
			{
				id: "a",
				author: { kind: "agent" as const },
				text: "",
				ts: 2,
				tools: [{ id: "call", name: "read_plan", status: "running" as const, args: "{}" }],
			},
		]
	) {
		let chat = Chat.restore([cut] as Wire.Entry[]);
		expect(chat.entries.at(-1)?.text).toBe(Chat.RESTART_INTERRUPTED);
	}
});

test("a message sent while nothing ran, where nothing keeps rows, runs, but isn't marked as running", async () => {
	let h = recorded();
	(h.context.auth.storage as { chatQueue?: unknown }).chatQueue = undefined;
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	expect(h.saved().some(entry => "turnRunning" in entry)).toBe(false);
});

/** An owner binding as the harness's, whose recheck says `valid`. */
function ownerBinding(h: Recorded, valid: () => boolean) {
	return {
		ownerSessionId: "session",
		ownerGeneration: 1,
		credentialRevision: 1,
		repository: h.context.repository,
		signal: new AbortController().signal,
		revalidate: async () => valid(),
		release() {},
	};
}

test("a message whose turn finds no owner because its process began stopping as the turn opened waits in line again, sent nothing, and the next process starts it once", async () => {
	let h = recorded();
	// The process begins stopping as the turn opens, and serves no login for new work from then on.
	h.context.activeOwner = async () => {
		Chat.holdStarts();
		return undefined;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toBe(
		"A restart interrupted this reply, so @ana's message waits to be answered again.",
	);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(h.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
	Chat.holdStarts(false);

	let next = await killed(h);
	expect(next.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
	next.emit("session.idle");
	await until(() => !next.chat.busy);
	Chat.resume(next.context);
	await Bun.sleep(5);
	expect(next.prompts).toHaveLength(1);
});

test("a message whose turn's session fails its last check because its process began stopping as it opened waits in line again, sent nothing", async () => {
	let h = recorded();
	let stopping = false;
	h.context.activeOwner = async () => ownerBinding(h, () => !stopping) as never;
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		let opened = await open(...args);
		stopping = true;
		Chat.holdStarts();
		return opened;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(h.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
});

test("a message whose turn finds no owner while its process keeps running fails with Retry, as before", async () => {
	let h = recorded();
	h.context.activeOwner = async () => undefined;
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(h.prompts).toEqual([]);
	expect(h.chat.queue).toEqual([]);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBe(
		h.chat.entries.find(entry => entry.text === "write the plan")!.id,
	);
});

test("a thread's reply copied into Chat with a call still running is the thread's to call cut off, not Chat's", () => {
	let chat = Chat.restore([
		{ id: "m", author: { kind: "member", handle: "ana" }, text: "plan it", ts: 1 },
		{
			id: "copy",
			author: { kind: "agent" },
			text: "",
			ts: 2,
			fromThread: "root",
			tools: [{ id: "call", name: "read_plan", status: "running", args: "{}" }],
		},
	] as Wire.Entry[]);
	expect(chat.entries.some(entry => entry.text === Chat.RESTART_INTERRUPTED)).toBe(false);
});

test("a message to a machine's Planner whose turn finds no owner because its process began stopping as the turn opened waits in line again: the machine was sent nothing", async () => {
	let h = recorded();
	h.context.config.harness = "remote";
	h.context.activeOwner = async () => {
		Chat.holdStarts();
		return undefined;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(h.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
	Chat.holdStarts(false);

	let next = await killed(h);
	next.context.config.harness = "remote";
	expect(next.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain("write the plan");
});

/**
 * ana's turn runs; her second message is given to it and acknowledged, and the process is killed
 * before the turn takes it (its machine hasn't read it yet).
 */
async function steeredThenKilled(
	made: Array<"read_plan" | "refine_decision"> = ["read_plan"],
	refused = false,
) {
	let h = recorded();
	let taking = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		let opened = await open(...args);
		if (opened.ok && opened.value.steer) {
			let steer = opened.value.steer.bind(opened.value);
			opened.value.steer = async text => {
				await taking.promise;
				// The turn's machine refuses it, having read none of it: it goes in line instead.
				if (refused) throw new SteerUnsent("the turn ended");
				return steer(text);
			};
		}
		return opened;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	await calls(h, made);
	let given = member("@chopin and add a timeline");
	let acked: Record<string, unknown>[] = [];
	await Chat.send(
		h.context,
		{ ...socket(), send: (raw: string) => acked.push(JSON.parse(raw)) } as Socket,
		given,
	);
	expect(acked).toContainEqual(expect.objectContaining({ kind: "chat:send", id: given.requestId }));
	return { h, given: given.requestId, release: () => taking.resolve() };
}

test("a message given to the running turn, acknowledged, and cut off with that turn before the turn took it is never silently lost: Chat says it may not have been read", async () => {
	let { h, given, release } = await steeredThenKilled();
	try {
		let next = await killed(h);
		let entry = next.chat.entries.find(value => value.id === given);
		expect(entry?.unconfirmed).toBe(true);
		expect(entry).not.toHaveProperty("turnGiven");
		Chat.resume(next.context);
		await until(() => next.prompts.length >= 1);
		await Bun.sleep(20);
		// Never run again by itself: the reply it was given to may have read it.
		expect(next.prompts.some(prompt => prompt.includes("add a timeline"))).toBe(false);
	} finally {
		release();
	}
});

test("a message the running turn took ends with that turn: nothing saved says it was given, and no client is sent the mark", async () => {
	let { h, given, release } = await steeredThenKilled();
	expect(h.saved().find(entry => entry.id === given)).toHaveProperty("turnGiven", true);
	expect(JSON.stringify(h.frames)).not.toContain("turnGiven");
	release();
	await until(() => h.steered.length === 1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved).not.toHaveProperty("turnGiven");
	expect(saved.unconfirmed).toBeUndefined();
	let next = await killed(h);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
});

test("a message given to the running turn that the turn's machine refused waits in line instead, saved so, and isn't said to be unread", async () => {
	let { h, given, release } = await steeredThenKilled(["read_plan"], true);
	release();
	await until(() => h.chat.queue.some(item => item.entry === given));
	await until(() => h.saved().find(entry => entry.id === given)?.queued?.position !== undefined);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved).not.toHaveProperty("turnGiven");
	let next = await killed(h);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
	expect(next.chat.queue.map(item => item.entry)).toContain(given);
});

test("a message going into line from the turn it was given to, killed while its row is being saved and the transcript is saved meanwhile, is never silently lost", async () => {
	let { h, given, release } = await steeredThenKilled(["read_plan"], true);
	let put = h.line.put;
	let saving = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		saving.resolve();
		await held.promise;
		return put(...args);
	};
	release();
	await saving.promise;
	// Another save of the transcript lands while its row is being saved; the process dies after it.
	await h.context.persist();
	let next = await killed(h);
	let entry = next.chat.entries.find(value => value.id === given);
	expect(entry?.unconfirmed === true || next.chat.queue.some(item => item.entry === given)).toBe(
		true,
	);
	held.resolve();
});

test("a message going into line from the turn it was given to as the Chat closes, its row refused, is never silently lost", async () => {
	let { h, given, release } = await steeredThenKilled(["read_plan"], true);
	h.line.put = async () => {
		throw new Error("storage refused the row");
	};
	let closing = Chat.close(h.chat);
	release();
	await closing;
	await h.context.persist();
	let next = await killed(h);
	// Its place in line couldn't be saved, which Chat says once: not also that it may not have
	// been read, and nothing waits for it.
	let entry = next.chat.entries.find(value => value.id === given);
	expect(entry?.unconfirmed).toBeUndefined();
	expect(next.chat.queue.some(item => item.entry === given)).toBe(false);
	expect(
		next.chat.entries.filter(value =>
			value.text
				=== "chopin did not read @ana's message: its place in line couldn't be saved. Send it again."
		),
	).toHaveLength(1);
});

/**
 * A turn handed to this process with ana's message, and her second message given to it: one the
 * turn took (`took`), or one the process before saved as given and never knew reached the turn.
 */
function handedWithAGivenMessage(took = true) {
	let h = recorded();
	let request: Wire.Entry = {
		id: "message",
		text: "draft it",
		ts: 0,
		author: { kind: "member", handle: "ana" },
		to: "planner",
	};
	let given = {
		id: "given",
		text: "and add a timeline",
		ts: 1,
		author: { kind: "member" as const, handle: "ana" },
		to: "planner" as const,
		turnGiven: true as const,
	};
	let entries = [request, given as Wire.Entry];
	let handed = new HandedTurn({
		channelId: "room",
		sessionId: "s",
		userId: "U_ana",
		login: "ana",
		adoptable: true,
		until: new Date(Date.now() + 60_000),
		held: {
			id: "turn",
			after: 0,
			withinMs: 10_000,
			decided: [],
			rerun: [],
			hostIds: [],
			own: [],
			ownCalls: [],
			chat: {
				turn: { id: "turn", handle: "ana", started: 0, entryOffset: 1, responded: false },
				messageIds: [],
				toolEntries: [],
				captured: [],
				...(took ? { given: [given.id] } : {}),
				entries: [],
				guard: guard(entries, []),
				request: { entryId: request.id, userId: "U_ana", claimantSessionId: "session" },
			},
		},
	});
	Object.assign(h.chat, Chat.restore(structuredClone(entries), false, [], "", { handed }));
	return { h, handed, given: given.id };
}

test("a message given to a turn handed to this process, which its client never takes back, is said to be one that may not have been read", async () => {
	let { h, handed, given } = handedWithAGivenMessage();
	let done = Chat.adopt(h.context);
	handed.end("unnamed");
	await done;
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved.unconfirmed).toBe(true);
	expect(saved).not.toHaveProperty("turnGiven");
});

test("a message given to a turn handed to this process stays marked given while that turn is held for its client, so dying again says it may not have been read", async () => {
	let { h, given } = handedWithAGivenMessage();
	expect(h.chat.entries.find(entry => entry.id === given)).toHaveProperty("turnGiven", true);
	await h.context.persist();
	let next = await killed(h);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBe(true);
});

test("a message given to a turn handed to this process, which its client takes back and that turn finishes, ends with it, not said to be unread", async () => {
	let { h, handed, given } = handedWithAGivenMessage();
	let done = Chat.adopt(h.context);
	expect(handed.adopt()).toBe(true);
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await done;
	await until(() => !h.chat.busy);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved).not.toHaveProperty("turnGiven");
	expect(saved.unconfirmed).toBeUndefined();
	let next = await killed(h);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
});

test("a message given to a turn handed to this process, which its client takes back and that turn then fails, is said to be one that may not have been read", async () => {
	let { h, handed, given } = handedWithAGivenMessage();
	let done = Chat.adopt(h.context);
	expect(handed.adopt()).toBe(true);
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await done;
	await until(() => !h.chat.busy);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved.unconfirmed).toBe(true);
	expect(saved).not.toHaveProperty("turnGiven");
});

test("a message the running turn took, which that turn then fails, is said to be one that may not have been read", async () => {
	let { h, given, release } = await steeredThenKilled();
	release();
	await until(() => h.steered.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved.unconfirmed).toBe(true);
	expect(saved).not.toHaveProperty("turnGiven");
	expect(h.frames).toContainEqual(
		expect.objectContaining({
			kind: "chat:message",
			entry: expect.objectContaining({ id: given, unconfirmed: true }),
		}),
	);
});

test("a message saved as given to a turn handed to this process that the turn never took is said to be one that may not have been read, though that turn finishes", async () => {
	let { h, handed, given } = handedWithAGivenMessage(false);
	let done = Chat.adopt(h.context);
	expect(handed.adopt()).toBe(true);
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await done;
	await until(() => !h.chat.busy);
	let saved = h.saved().find(entry => entry.id === given)!;
	expect(saved.unconfirmed).toBe(true);
	expect(saved).not.toHaveProperty("turnGiven");
});

test("what Chat keeps of a turn as it runs, for the next process, names a message given to it once the turn took it, and not before", async () => {
	let { h, given, release } = await steeredThenKilled();
	let turn = h.chat.turn!.id;
	expect(Chat.armedChat(h.chat, turn)?.given).toBeUndefined();
	release();
	await until(() => h.steered.length === 1);
	await until(() => Chat.armedChat(h.chat, turn)?.given !== undefined);
	expect(Chat.armedChat(h.chat, turn)?.given).toEqual([given]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a message given to the running turn that went into line, its row saved, waits there after a kill, and isn't also said to be unread", async () => {
	let { h, given, release } = await steeredThenKilled(["read_plan"], true);
	let put = h.line.put;
	let putting = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		putting.resolve();
		await held.promise;
		return put(...args);
	};
	release();
	await putting.promise;
	// Another save of the transcript lands while its row is being saved: it has its place in line,
	// and is still marked given. Its row is saved; the process dies before anything else is.
	await h.context.persist();
	h.context.persist = async () => {};
	held.resolve();
	await until(() => [...h.line.rows.values()].some(row => row.entryId === given));
	let next = await killed(h);
	expect(next.chat.queue.map(item => item.entry)).toContain(given);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
});

test("a turn handed to the next process names a message given to it that it took, and only that", async () => {
	let { h, given, release } = await steeredThenKilled();
	release();
	await until(() => h.steered.length === 1);
	let session = h.chat.agent!;
	session.handOver = async (_withinMs, before) => {
		before();
		return {} as Awaited<ReturnType<NonNullable<typeof session.handOver>>>;
	};
	let half = await Chat.handOver(h.chat, 30_000);
	expect(half?.given).toEqual([given]);
	// It goes on in the next process, and so does the mark: nothing here ends it.
	expect(h.saved().find(entry => entry.id === given)).toHaveProperty("turnGiven", true);
	expect(h.saved().find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
});

test("an instruction its sender gives her running turn, killed before the turn takes it, is said to be one that may not have been read, and isn't run again", async () => {
	let { h, release } = await steeredThenKilled();
	let given = "instruction";
	try {
		expect(
			await Chat.invoke(
				h.context,
				{ id: "U_ana", login: "ana" },
				"and add a summary",
				undefined,
				undefined,
				undefined,
				undefined,
				{ entryId: given },
			),
		).toBeUndefined();
		await until(() => h.saved().some(entry => entry.id === given));
		expect(h.saved().find(entry => entry.id === given)).toHaveProperty("turnGiven", true);
		let next = await killed(h);
		expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBe(true);
		expect(next.chat.queue.map(item => item.entry)).not.toContain(given);
	} finally {
		release();
	}
});

test("a message or instruction that waits in line while a turn runs, not given to it, isn't saved as given", async () => {
	let h = await running(["read_plan"]);
	// Bob's messages aren't given to ana's turn: they wait in line.
	h.context.perPerson = () => true;
	let message = member("@chopin and a budget");
	await Chat.send(h.context, speaking("bob"), message);
	expect(
		await Chat.invoke(
			h.context,
			{ id: "U_bob", login: "bob" },
			"and a summary",
			undefined,
			undefined,
			undefined,
			undefined,
			{ entryId: "instruction" },
		),
	).toBeUndefined();
	await until(() => h.chat.queue.length === 2);
	await until(() => h.saved().filter(entry => entry.queued?.position !== undefined).length === 2);
	for (let id of [message.requestId, "instruction"]) {
		expect(h.saved().find(entry => entry.id === id)).not.toHaveProperty("turnGiven");
	}
	expect(h.steered).toEqual([]);
});

test("a thread's message given to its running turn keeps that mark through the thread's save, and only that message", () => {
	let given = {
		id: "given",
		author: { kind: "member" as const, handle: "ana" },
		text: "and a timeline",
		ts: 1,
		turnGiven: true as const,
	};
	expect(Chat.storedThreadEntry(given as Wire.Entry)).toHaveProperty("turnGiven", true);
	let { turnGiven: _, ...plain } = given;
	expect(Chat.storedThreadEntry(plain)).not.toHaveProperty("turnGiven");
});

test("a message given to a thread's running turn that was also sent to Chat is said to be one that may not have been read by the thread after a kill, and not by Chat, whose copy it is", () => {
	let entry = {
		id: "given",
		author: { kind: "member" as const, handle: "ana" },
		text: "and a timeline",
		ts: 1,
		fromThread: "root",
		turnGiven: true,
	} as Wire.Entry;
	let thread = Chat.restore([structuredClone(entry)], false, [], "root");
	expect(thread.entries[0]?.unconfirmed).toBe(true);
	let top = Chat.restore([structuredClone(entry)], false, [], "");
	expect(top.entries[0]?.unconfirmed).toBeUndefined();
	expect(top.entries[0]).not.toHaveProperty("turnGiven");
});

test("a thread's message given to its running turn, also sent to Chat, stored waiting with its row clears its maybe-unread mark in the thread and not in Chat", () => {
	let entry = {
		id: "given",
		author: { kind: "member" as const, handle: "ana" },
		text: "and a timeline",
		ts: 1,
		fromThread: "root",
		turnGiven: true,
		unconfirmed: true,
		queued: { rev: 2, position: 1 },
	} as Wire.Entry;
	let row = {
		channelId: "room",
		thread: "root",
		entryId: "given",
		userId: "U_ana",
		handle: "ana",
		createdAt: new Date(),
	};
	let thread = Chat.restore([structuredClone(entry)], false, [row], "root");
	expect(thread.entries[0]?.unconfirmed).toBeUndefined();
	let top = Chat.restore([structuredClone(entry)], false, [{ ...row, thread: "" }], "");
	expect(top.entries[0]?.unconfirmed).toBe(true);
});

test("a message given to the running turn that the turn hasn't taken yet as it ends stays marked given, so a kill then says it may not have been read", async () => {
	let { h, given, release } = await steeredThenKilled();
	try {
		// The turn ends while its machine is still being given the message.
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		expect(h.saved().find(entry => entry.id === given)).toHaveProperty("turnGiven", true);
		let next = await killed(h);
		expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBe(true);
	} finally {
		release();
	}
});

test("a message going into line from the turn it was given to as the Chat closes, its row saved, waits for the Chat that opens next and isn't said to be unread", async () => {
	let { h, given, release } = await steeredThenKilled(["read_plan"], true);
	let closing = Chat.close(h.chat);
	release();
	await closing;
	await until(() => [...h.line.rows.values()].some(row => row.entryId === given));
	// The close saves the entry with its place.
	await h.context.persist();
	let next = await killed(h);
	expect(next.chat.queue.map(item => item.entry)).toContain(given);
	expect(next.chat.entries.find(entry => entry.id === given)?.unconfirmed).toBeUndefined();
});

test("a turn handed to this process whose record of the messages it took isn't a list isn't held for its client", () => {
	let entry: Wire.Entry = {
		id: "message",
		text: "draft it",
		ts: 0,
		author: { kind: "member", handle: "ana" },
		to: "planner",
	};
	let handed = (given: unknown) =>
		new HandedTurn({
			channelId: "room",
			sessionId: "s",
			userId: "U_ana",
			login: "ana",
			adoptable: true,
			until: new Date(Date.now() + 60_000),
			held: {
				id: "turn",
				after: 0,
				withinMs: 10_000,
				decided: [],
				rerun: [],
				hostIds: [],
				own: [],
				ownCalls: [],
				chat: {
					turn: { id: "turn", handle: "ana", started: 0, entryOffset: 1, responded: false },
					messageIds: [],
					toolEntries: [],
					captured: [],
					given,
					entries: [],
					guard: guard([entry], []),
					request: { entryId: entry.id, userId: "U_ana" },
				} as never,
			},
		});
	let listed = handed([]);
	expect(Chat.restore([structuredClone(entry)], false, [], "", { handed: listed }).busy).toBe(true);
	listed.refuse();
	let named = handed("message");
	expect(Chat.restore([structuredClone(entry)], false, [], "", { handed: named }).busy).toBe(false);
	expect(named.state).toBe("ended");
});
