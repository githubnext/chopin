/**
 * A message to the Planner sent while its session's machine is being started, which the message
 * itself asks for, waits in line for it, saved, instead of being refused: it starts once, as its
 * sender's request, when the Planner runs, and in the next process too after a restart. If the
 * machine doesn't start, or the message has waited an hour, it ends failed, with Retry for its
 * sender. A start that already failed, or a machine that is away, still refuses it.
 */
import { expect, spyOn, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { refusal } from "@chopin/protocol/reasons";

import * as Chat from "./service";
import { harness, installJobCleanup, member, reopened, until } from "./job.test-fixtures";

import type { Chat as Wire, Request } from "@chopin/protocol";
import type { Socket } from "../wire";

installJobCleanup();

type Frame = { kind: string; [key: string]: unknown };

function speaking(handle: string, frames: Frame[] = []): Socket {
	return {
		data: { handle, principalId: `U_${handle}` },
		send: (raw: string) => frames.push(JSON.parse(raw) as Frame),
	} as unknown as Socket;
}

/** The document's Planner is being started, as a machine is leased or boots for it. */
function starting(h: ReturnType<typeof harness>): void {
	h.context.plannerNotAttached = async () => refusal("still-starting");
}

/** Its Planner attaches: the line is told, as `resumeLine` tells it. */
function attach(h: ReturnType<typeof harness>): void {
	h.context.plannerNotAttached = undefined;
	Chat.resume(h.context);
}

function entryOf(h: ReturnType<typeof harness>, id: string): Wire.Entry {
	let found = h.chat.entries.find(entry => entry.id === id);
	if (!found) throw new Error("not in the transcript");
	return found;
}

const DIDNT_START = (handle: string) =>
	chopinWords(
		`This session can't start: its machine didn't boot, so @${handle}'s message wasn't answered.`,
	);

function retrying(message: string): Request<Wire.Retry> {
	return { kind: "chat:retry", rid: crypto.randomUUID(), ts: 0, message };
}

test("a message sent while its machine starts is kept and shown as sent, waits for it, and starts once, as its sender's request, when the Planner attaches", async () => {
	let h = harness();
	starting(h);
	let frames: Frame[] = [];
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana", frames), ask);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	expect(entryOf(h, ask.requestId).queued).toMatchObject({ position: 1, machine: true });
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	await Bun.sleep(10);
	expect(h.prompts).toEqual([]);
	// The attach is told twice, as a room hears it from the attachment and again from its runner.
	attach(h);
	Chat.resume(h.context);
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect(h.prompts).toEqual(["@ana: draft it"]);
	expect(h.chat.activeRequest?.userId).toBe("U_ana");
	expect(entryOf(h, ask.requestId).queued?.position).toBeUndefined();
});

test("a sender's second message waits behind their first, and both start in the order they were sent", async () => {
	let h = harness();
	h.context.steers = () => false;
	starting(h);
	let first = member("@chopin one");
	let second = member("@chopin two");
	await Chat.send(h.context, speaking("ana"), first);
	await Chat.send(h.context, speaking("ana"), second);
	expect([first, second].map(ask => entryOf(h, ask.requestId).queued?.position)).toEqual([1, 2]);
	attach(h);
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts).toEqual(["@ana: one", "@ana: two"]);
});

test("a restart while it waits leaves it waiting in the next process, which starts it once when the Planner attaches", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let next = await reopened(h);
	starting(next);
	expect(next.chat.queue.map(item => item.entry)).toEqual([ask.requestId]);
	expect(entryOf(next, ask.requestId).queued).toMatchObject({ machine: true });
	Chat.resume(next.context);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
	attach(next);
	attach(next);
	await until(() => next.prompts.length === 1);
	await Bun.sleep(10);
	expect(next.prompts).toEqual(["@ana: draft it"]);
});

test("a machine that didn't start ends the message as failed, saying why, with Retry for its sender alone, and no process starts it afterwards", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let told: Array<[string, Wire.Yours]> = [];
	h.context.tellAccount = (principalId, frame) => told.push([principalId, frame]);
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START)).toBe(1);
	expect(h.chat.queue).toEqual([]);
	expect(entryOf(h, ask.requestId).queued?.position).toBeUndefined();
	expect(entryOf(h, ask.requestId).queued?.machine).toBeUndefined();
	expect(h.chat.entries.at(-1)).toMatchObject({
		text: "This session can't start: its machine didn't boot, so @ana's message wasn't answered.",
		turnFailure: { kind: "error", code: "machine-didnt-start", request: ask.requestId },
	});
	expect([...h.line.rows.values()]).toEqual([]);
	expect(told).toEqual([["U_ana", { kind: "chat:yours", ts: 0, requests: [ask.requestId] }]]);
	expect(Chat.yoursOf(h.chat, speaking("ana"))).toEqual([ask.requestId]);
	expect(Chat.yoursOf(h.chat, speaking("bo"))).toEqual([]);
	// Neither this process nor the next starts it once a Planner attaches.
	let next = await reopened(h);
	attach(next);
	attach(h);
	await Bun.sleep(20);
	expect(h.prompts).toEqual([]);
	expect(next.prompts).toEqual([]);
	// Its sender's Retry runs it, once.
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	await until(() => h.prompts.length === 1);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: ask.requestId })]);
	expect(h.prompts).toEqual(["@ana: draft it"]);
});

test("a message ends the same way once it has waited an hour for its machine, and not a moment before", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let sent = entryOf(h, ask.requestId).ts * 1000;
	let entry = entryOf(h, ask.requestId);
	let hour = 60 * 60 * 1000;
	expect(Chat.machineWaitOver(entry, sent + hour - 1)).toBe(false);
	expect(Chat.machineWaitOver(entry, sent + hour)).toBe(true);
	let at = sent + hour - 1;
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START, e => Chat.machineWaitOver(e, at)))
		.toBe(0);
	expect(h.chat.queue.map(item => item.entry)).toEqual([ask.requestId]);
	at += 1;
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START, e => Chat.machineWaitOver(e, at)))
		.toBe(1);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ code: "machine-didnt-start" });
});

test("a message the line was starting as its machine's start failed either starts or ends failed, never both", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	// The line reads it and waits on its sender's access, as the Planner attaches.
	let reading = Promise.withResolvers<void>();
	let answer = Promise.withResolvers<boolean>();
	h.context.writes = async () => {
		reading.resolve();
		return await answer.promise;
	};
	attach(h);
	await reading.promise;
	// Its machine's start failed meanwhile: it ends at once.
	let ending = Chat.endWaitingForMachine(h.context, DIDNT_START);
	answer.resolve(true);
	expect(await ending).toBe(1);
	await Bun.sleep(20);
	expect(h.prompts).toEqual([]);
	expect(h.chat.busy).toBe(false);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: ask.requestId });
});

test("a start that already failed, or a machine that is away, still refuses the message and keeps nothing", async () => {
	for (
		let refused of [
			refusal("cant-start", "Its machine didn't boot."),
			refusal("start-stalled"),
			refusal("pool-start-paused"),
			refusal("offline"),
			refusal("reconnecting"),
			refusal("no-machine"),
		]
	) {
		let h = harness();
		h.context.plannerNotAttached = async () => refused;
		let frames: Frame[] = [];
		let ask = member("@chopin draft it");
		await Chat.send(h.context, speaking("ana", frames), ask);
		expect(frames).toEqual([
			expect.objectContaining({
				kind: "session:error",
				code: "planner-not-attached",
				reason: refused.reason,
			}),
		]);
		expect(h.chat.entries.some(entry => entry.id === ask.requestId)).toBe(false);
		expect([...h.line.rows.values()]).toEqual([]);
	}
});

for (
	let [what, refused] of [
		["the pool finds its session a machine", refusal("waiting", 2)],
		["its session moves to another machine", refusal("runner-moving")],
	] as const
) {
	test(`a message sent while ${what} waits the same way`, async () => {
		let h = harness();
		h.context.plannerNotAttached = async () => refused;
		let ask = member("@chopin draft it");
		await Chat.send(h.context, speaking("ana"), ask);
		expect(entryOf(h, ask.requestId).queued).toMatchObject({ position: 1, machine: true });
		attach(h);
		await until(() => h.prompts.length === 1);
	});
}

test("an end that can't be saved leaves the message waiting with its row, so the next process still has it", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	h.context.persist = async () => {
		throw new Error("the transcript can't be written");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
	} finally {
		logged.mockRestore();
	}
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("Chat says why a message that waited for its machine wasn't answered, in the start's own words", () => {
	let said = (refused?: Parameters<typeof Chat.machineDidntStart>[0]) =>
		String(Chat.machineDidntStart(refused)("ana"));
	expect(said()).toBe(
		"This session's machine didn't start within an hour, so @ana's message wasn't answered.",
	);
	expect(said(refusal("cant-start", "Its machine's sandbox couldn't start it"))).toBe(
		"This session can't start: its machine's sandbox couldn't start it, so @ana's message wasn't answered.",
	);
	expect(said(refusal("start-stalled"))).toBe(
		"This session didn't start on 2 machines in a row, so @ana's message wasn't answered.",
	);
	expect(said(refusal("pool-start-paused"))).toBe(
		"Chopin paused new sessions after several in a row failed to start, so @ana's message wasn't answered.",
	);
	expect(said(refusal("no-machine"))).toBe(
		"No machine for this session yet, so @ana's message wasn't answered.",
	);
});

test("the line ends what waits for its machine only as the start stands when it reads it: still starting, it waits; failed, it ends", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	// A failure seen earlier, read again once a new start is under way, ends nothing.
	Chat.resume(h.context);
	await Bun.sleep(10);
	expect(h.chat.queue.map(item => item.entry)).toEqual([ask.requestId]);
	h.context.plannerNotAttached = async () =>
		refusal("cant-start", "Its machine's sandbox couldn't start it");
	Chat.resume(h.context);
	await until(() => h.chat.queue.length === 0);
	expect(h.chat.entries.at(-1)).toMatchObject({
		text:
			"This session can't start: its machine's sandbox couldn't start it, so @ana's message wasn't answered.",
		turnFailure: { code: "machine-didnt-start", request: ask.requestId },
	});
});

for (
	let [cause, refused, said] of [
		[
			"its start failed",
			refusal("cant-start", "Its machine's sandbox couldn't start it"),
			"This session can't start: its machine's sandbox couldn't start it, so @ana's message wasn't answered.",
		],
		[
			"it didn't start on two machines in a row",
			refusal("start-stalled"),
			"This session didn't start on 2 machines in a row, so @ana's message wasn't answered.",
		],
		[
			"the pool's start breaker is open",
			refusal("pool-start-paused"),
			"Chopin paused new sessions after several in a row failed to start, so @ana's message wasn't answered.",
		],
		[
			"no machine will take its lease",
			refusal("no-machine"),
			"No machine for this session yet, so @ana's message wasn't answered.",
		],
		[
			"no agent client is attached, on a server that runs no machines",
			refusal("no-client", "https://chopin.test", "owner/repo"),
			"This session has no agent client yet, so @ana's message wasn't answered.",
		],
	] as const
) {
	test(`a message waiting for its machine ends failed, with Retry for its sender, once ${cause}`, async () => {
		let h = harness();
		starting(h);
		let ask = member("@chopin draft it");
		await Chat.send(h.context, speaking("ana"), ask);
		h.context.plannerNotAttached = async () => refused;
		Chat.resume(h.context);
		await until(() => h.chat.queue.length === 0);
		expect(h.chat.entries.at(-1)).toMatchObject({
			text: said,
			turnFailure: { kind: "error", code: "machine-didnt-start", request: ask.requestId },
		});
		expect([...h.line.rows.values()]).toEqual([]);
		expect(Chat.yoursOf(h.chat, speaking("ana"))).toEqual([ask.requestId]);
		// Its sender's Retry runs it once its Planner is there.
		h.context.plannerNotAttached = undefined;
		let frames: Frame[] = [];
		await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		await until(() => h.prompts.length === 1);
		expect(frames).toEqual([
			expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
		]);
	});
}

test("a start that fails while the message is still being kept ends it once it is in line, not later", async () => {
	let h = harness();
	starting(h);
	let checking = Promise.withResolvers<void>();
	let checked = Promise.withResolvers<undefined>();
	h.context.aiAccount = async () => {
		checking.resolve();
		return await checked.promise;
	};
	let frames: Frame[] = [];
	let ask = member("@chopin draft it");
	let sending = Chat.send(h.context, speaking("ana", frames), ask);
	await checking.promise;
	// The start fails while the sender's AI account is read.
	h.context.plannerNotAttached = async () => refusal("start-stalled");
	checked.resolve(undefined);
	await sending;
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	await until(() => h.chat.queue.length === 0);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({
		code: "machine-didnt-start",
		request: ask.requestId,
	});
	expect([...h.line.rows.values()]).toEqual([]);
});

test("a message past its hour never starts, though the Planner attaches before anything looks at it", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	// Restored an hour on, as after a restart: nothing has ended it yet.
	entryOf(h, ask.requestId).ts -= 60 * 60;
	let next = await reopened(h);
	attach(next);
	await until(() => next.chat.queue.length === 0);
	await Bun.sleep(10);
	expect(next.prompts).toEqual([]);
	expect(next.chat.entries.at(-1)).toMatchObject({
		text: "This session's machine didn't start within an hour, so @ana's message wasn't answered.",
		turnFailure: { code: "machine-didnt-start", request: ask.requestId },
	});
});

test("a Retry sent while its message's end is still being saved waits for it, and keeps its own running row", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let saving = Promise.withResolvers<void>();
	let saved = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async (...args) => {
		saving.resolve();
		await saved.promise;
		h.context.persist = persist;
		await persist(...args);
	};
	let ending = Chat.endWaitingForMachine(h.context, DIDNT_START);
	await saving.promise;
	// The machine is back, and its sender asks again before the end is saved.
	h.context.plannerNotAttached = undefined;
	let frames: Frame[] = [];
	let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	await Bun.sleep(10);
	expect(frames).toEqual([]);
	saved.resolve();
	await ending;
	await retried;
	await until(() => h.prompts.length === 1);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: ask.requestId })]);
	// Its turn runs with its own row kept, for a process that stops under it to send it back.
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("a Retry's own running row stays though its message's old row couldn't be let go when it ended", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete;
	h.line.delete = async () => {
		throw new Error("the row can't be deleted now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
	} finally {
		logged.mockRestore();
		h.line.delete = remove;
	}
	// The machine is back; its sender asks again, and its turn runs with a row of its own.
	h.context.plannerNotAttached = undefined;
	h.context.steers = () => false;
	await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	await until(() => h.prompts.length === 1);
	// The line is resumed, as a reconnect or the next send resumes it: the old row isn't let go now,
	// as that would be the Retry's.
	Chat.resume(h.context);
	await Bun.sleep(10);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("a Retry's row written while an old row of its message is still being let go is written after that, and stays", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		// The first delete, as the message ends, fails; the next, as the line resumes, is held.
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		deleting.resolve();
		await deleted.promise;
		await remove(...args);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		// The line resumes, and lets the old row go again: that delete is under way.
		Chat.resume(h.context);
		await deleting.promise;
		// The machine is back, and its sender asks again meanwhile.
		h.context.plannerNotAttached = undefined;
		let frames: Frame[] = [];
		let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		await Bun.sleep(10);
		deleted.resolve();
		await retried;
		await until(() => h.prompts.length === 1);
		expect(frames).toEqual([
			expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
		]);
		expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	} finally {
		deleted.resolve();
		logged.mockRestore();
	}
});

test("a Retry in a Chat opened again for its document waits for a delete of its message's old row the Chat before it started", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		deleting.resolve();
		await deleted.promise;
		await remove(...args);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		Chat.resume(h.context);
		await deleting.promise;
		// The room closes and opens again, as an idle one does, while that delete is under way.
		let next = await reopened(h);
		next.context.steers = () => false;
		let frames: Frame[] = [];
		let retried = Chat.retry(next.context, speaking("ana", frames), retrying(ask.requestId));
		await Bun.sleep(10);
		deleted.resolve();
		await retried;
		await until(() => next.prompts.length === 1);
		expect(frames).toEqual([
			expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
		]);
		expect([...next.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	} finally {
		deleted.resolve();
		logged.mockRestore();
	}
});

test("a Retry in a Chat opened again keeps its row while the closed Chat still ends other messages that waited for the machine", async () => {
	let h = harness();
	starting(h);
	h.context.steers = () => false;
	let first = member("@chopin draft it");
	let latest = member("@chopin revise it");
	await Chat.send(h.context, speaking("ana"), first);
	await Chat.send(h.context, speaking("ana"), latest);
	let remove = h.line.delete.bind(h.line);
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		if (args[3] === first.requestId) {
			deleting.resolve();
			await deleted.promise;
		}
		await remove(...args);
	};
	let ending = Chat.endWaitingForMachine(h.context, DIDNT_START);
	try {
		await deleting.promise;
		// The room closes and opens again while the first message's row is still being let go; its
		// sender retries the latest.
		await Chat.close(h.chat);
		let next = await reopened(h);
		// Who sent each message stays with this process's document (`sendersOf`).
		next.chat.senders = h.chat.senders;
		next.context.steers = () => false;
		let frames: Frame[] = [];
		await Chat.retry(next.context, speaking("ana", frames), retrying(latest.requestId));
		expect(frames).toEqual([
			expect.objectContaining({ kind: "chat:retry", message: latest.requestId }),
		]);
		await until(() => next.prompts.length === 1);
		deleted.resolve();
		expect(await ending).toBe(2);
		await Bun.sleep(10);
		// The closed Chat let go the rows it ended, and none written after.
		expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([latest.requestId]);
	} finally {
		deleted.resolve();
		await ending;
	}
});

test("a closed Chat lets no row go as it is resumed, though one of its rows couldn't be let go before", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	h.line.delete = async (...args) => {
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		await remove(...args);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		expect(h.chat.staleRows?.map(row => row.entryId)).toEqual([ask.requestId]);
		await Chat.close(h.chat);
		Chat.resume(h.context);
		await Bun.sleep(10);
		expect(deletes).toBe(1);
	} finally {
		logged.mockRestore();
	}
});

test("a Retry sent while its message's end is being saved, which then fails, changes nothing: the message still waits with its row, as last saved", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let saved = structuredClone(h.chat.entries);
	let saving = Promise.withResolvers<void>();
	h.context.persist = () => saving.promise;
	let logged = spyOn(console, "error").mockImplementation(() => {});
	let ending = Chat.endWaitingForMachine(h.context, DIDNT_START);
	try {
		h.context.plannerNotAttached = undefined;
		let frames: Frame[] = [];
		let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		await Bun.sleep(10);
		saving.reject(new Error("the transcript can't be written"));
		await ending;
		await retried;
		expect(frames.at(-1)).toMatchObject({ kind: "session:error", message: "chat is closed" });
		expect(h.prompts).toEqual([]);
		// The next process finds it waiting, with its row, as last saved.
		let restored = Chat.restore(saved, false, await h.line.list("room"));
		expect(restored.queue.map(item => item.entry)).toEqual([ask.requestId]);
	} finally {
		logged.mockRestore();
	}
});

test("a Retry's own running row stays though the line is resumed while it is being written, its message's old row not let go when it ended", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	h.line.delete = async () => {
		throw new Error("the row can't be deleted now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
	} finally {
		logged.mockRestore();
		h.line.delete = remove;
	}
	h.context.plannerNotAttached = undefined;
	h.context.steers = () => false;
	// The Retry's running row is being written when the line is resumed, as a reconnect resumes it.
	let put = h.line.put.bind(h.line);
	let writing = Promise.withResolvers<void>();
	let written = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		h.line.put = put;
		writing.resolve();
		await written.promise;
		return await put(...args);
	};
	let retried = Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	await writing.promise;
	Chat.resume(h.context);
	written.resolve();
	await retried;
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("a Retry's row written again keeps only its own message's old row from being let go: another's that couldn't be let go still goes as the line is resumed", async () => {
	let h = harness();
	starting(h);
	let first = member("@chopin draft it");
	await Chat.send(h.context, speaking("bo"), first);
	let ask = member("@chopin and the tests");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	h.line.delete = async () => {
		throw new Error("the row can't be deleted now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await Chat.endWaitingForMachine(h.context, DIDNT_START)).toBe(2);
	} finally {
		logged.mockRestore();
		h.line.delete = remove;
	}
	expect(h.chat.staleRows?.map(row => row.entryId)).toEqual([first.requestId, ask.requestId]);
	// The machine is back; the later message's sender asks again, and its turn runs with a row of its own.
	h.context.plannerNotAttached = undefined;
	h.context.steers = () => false;
	await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	await until(() => h.prompts.length === 1);
	// Resumed: the other message's old row goes, and the Retry's stays.
	Chat.resume(h.context);
	await until(() => h.line.rows.size === 1);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("a closed Chat ends nothing: what waited for its machine still waits, with its row, for the Chat that opens next", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await Chat.close(h.chat);
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START)).toBe(0);
	expect(entryOf(h, ask.requestId).queued).toMatchObject({ position: 1, machine: true });
	expect(h.chat.entries.some(entry => entry.turnFailure)).toBe(false);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("with nothing waiting for its machine, ending what waits ends nothing and saves nothing", async () => {
	let h = harness();
	let saves = 0;
	h.context.persist = async () => {
		saves++;
	};
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START)).toBe(0);
	expect(saves).toBe(0);
});

test("a message waiting for its machine behind one already answered is the one that ends", async () => {
	let h = harness();
	await Chat.send(h.context, speaking("ana"), member("@chopin hello"));
	await until(() => h.prompts.length === 1);
	h.emit("assistant.message_delta", { messageId: "reply-1", deltaContent: "Hi." });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	expect(await Chat.endWaitingForMachine(h.context, DIDNT_START)).toBe(1);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: ask.requestId });
});

test("everyone in the room is told a message that waited for its machine no longer waits", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await Chat.endWaitingForMachine(h.context, DIDNT_START);
	let shown = h.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === ask.requestId);
	expect(shown.at(-1)?.queued).toBeDefined();
	expect(shown.at(-1)?.queued?.position).toBeUndefined();
});

test("a message that waited for its machine with a child document open says which, for its Retry", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	h.chat.queue[0]!.focus = { channelId: "C_child", title: "Rollout" };
	await Chat.endWaitingForMachine(h.context, DIDNT_START);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({
		request: ask.requestId,
		focus: "C_child",
	});
});

test("one message ending past its hour moves the one behind it up to first in line", async () => {
	let h = harness();
	starting(h);
	let first = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), first);
	let second = member("@chopin and the tests");
	await Chat.send(h.context, speaking("bo"), second);
	expect(entryOf(h, second.requestId).queued?.position).toBe(2);
	entryOf(h, first.requestId).ts -= 60 * 60;
	let at = Date.now();
	expect(
		await Chat.endWaitingForMachine(h.context, DIDNT_START, e => Chat.machineWaitOver(e, at)),
	).toBe(1);
	expect(entryOf(h, second.requestId).queued).toMatchObject({ position: 1, machine: true });
});

test("as the Planner attaches, only the message past its hour ends: the one behind it starts", async () => {
	let h = harness();
	starting(h);
	let first = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), first);
	let second = member("@chopin and the tests");
	await Chat.send(h.context, speaking("bo"), second);
	entryOf(h, first.requestId).ts -= 60 * 60;
	attach(h);
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toContain("and the tests");
	expect(h.chat.entries.find(entry => entry.turnFailure)?.turnFailure).toMatchObject({
		request: first.requestId,
	});
});

test("only a message still waiting for its machine can have waited its hour: not one that never waited, nor one that started", async () => {
	let h = harness();
	let hour = 60 * 60 * 1000;
	let direct = member("@chopin hello");
	await Chat.send(h.context, speaking("ana"), direct);
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	let never = entryOf(h, direct.requestId);
	expect(Chat.machineWaitOver(never, never.ts * 1000 + hour)).toBe(false);
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	attach(h);
	await until(() => h.prompts.length === 2);
	let started = entryOf(h, ask.requestId);
	expect(Chat.machineWaitOver(started, started.ts * 1000 + hour)).toBe(false);
});

test("resuming a Chat with nothing in line holds its room open for nothing", async () => {
	let h = harness();
	let holds = 0;
	h.context.hold = () => {
		holds++;
		return () => {};
	};
	Chat.resume(h.context);
	expect(holds).toBe(0);
	starting(h);
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	expect(holds).toBe(1);
});

test("a Retry's row stays though the old row's second delete, under way as it is asked for, fails too, and the line is resumed after", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		// The first delete, as the message ends, fails; the next, as the line resumes, is held, then
		// fails too.
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		if (deletes === 2) {
			deleting.resolve();
			await deleted.promise;
			throw new Error("the row can't be deleted now");
		}
		await remove(...args);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		Chat.resume(h.context);
		await deleting.promise;
		h.context.plannerNotAttached = undefined;
		h.context.steers = () => false;
		let retried = Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
		await Bun.sleep(10);
		deleted.resolve();
		await retried;
		await until(() => h.prompts.length === 1);
		// Resumed again, as a reconnect resumes it: the old row isn't let go now, as that would be the
		// Retry's.
		Chat.resume(h.context);
		await Bun.sleep(10);
		expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	} finally {
		deleted.resolve();
		logged.mockRestore();
	}
});

test("a Retry's row in a Chat opened again stays though that Chat's line is resumed while the closed Chat's delete of the old row is under way", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		if (deletes === 2) {
			deleting.resolve();
			await deleted.promise;
		}
		await remove(...args);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		Chat.resume(h.context);
		await deleting.promise;
		// The room closes and opens again while that delete is under way: the Chat opened again finds
		// the old row with no message waiting for it.
		let next = await reopened(h);
		expect(next.chat.staleRows?.map(row => row.entryId)).toEqual([ask.requestId]);
		next.context.steers = () => false;
		let retried = Chat.retry(next.context, speaking("ana"), retrying(ask.requestId));
		await Bun.sleep(10);
		// Its line is resumed, as a reconnect resumes it, before the closed Chat's delete is done.
		Chat.resume(next.context);
		deleted.resolve();
		await retried;
		await until(() => next.prompts.length === 1);
		await Bun.sleep(10);
		expect([...next.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	} finally {
		deleted.resolve();
		logged.mockRestore();
	}
});

test("a Retry's row stays though the old row's delete, under way as the Retry asks for its row, fails and the line is resumed before that row is written", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	let deletes = 0;
	let deleting = Promise.withResolvers<void>();
	let deleted = Promise.withResolvers<void>();
	h.line.delete = async (...args) => {
		// The first delete, as the message ends, fails; the next, as the line resumes, is held, then
		// fails too.
		if (++deletes === 1) throw new Error("the row can't be deleted now");
		if (deletes === 2) {
			deleting.resolve();
			await deleted.promise;
			throw new Error("the row can't be deleted now");
		}
		await remove(...args);
	};
	// As soon as that second delete has failed, before anything else runs, the line is resumed, as a
	// reconnect resumes it.
	let resumeOnFailure = false;
	let logged = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		if (
			resumeOnFailure && String(args[0]).includes("could not let a waiting message's record go")
		) {
			resumeOnFailure = false;
			queueMicrotask(() => Chat.resume(h.context));
		}
	});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		Chat.resume(h.context);
		await deleting.promise;
		h.context.plannerNotAttached = undefined;
		h.context.steers = () => false;
		let retried = Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
		await Bun.sleep(10);
		resumeOnFailure = true;
		deleted.resolve();
		await retried;
		await until(() => h.prompts.length === 1);
		await Bun.sleep(10);
		expect(resumeOnFailure).toBe(false);
		expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	} finally {
		deleted.resolve();
		logged.mockRestore();
	}
});

test("a Retry's row that couldn't be let go as its turn ended is let go by the Chat opened again, though this process wrote it", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await Chat.endWaitingForMachine(h.context, DIDNT_START);
	h.context.plannerNotAttached = undefined;
	h.context.steers = () => false;
	await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	await until(() => h.prompts.length === 1);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
	// Its turn ends, and its row can't be let go then.
	let remove = h.line.delete.bind(h.line);
	h.line.delete = async () => {
		throw new Error("the row can't be deleted now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		h.emit("session.idle");
		await until(() => !h.chat.busy && !!h.chat.staleRows?.length);
	} finally {
		logged.mockRestore();
		h.line.delete = remove;
	}
	// The room closes and opens again: the Chat opened again finds the row stale, and lets it go.
	let next = await reopened(h);
	Chat.resume(next.context);
	await until(() => next.line.rows.size === 0);
});

test("a Retry whose own row can't be written leaves its message's old row to be let go as the line is resumed", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	let remove = h.line.delete.bind(h.line);
	h.line.delete = async () => {
		throw new Error("the row can't be deleted now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		h.line.delete = remove;
		// The machine is back; its sender asks again, and the Retry's own row can't be written.
		h.context.plannerNotAttached = undefined;
		h.context.steers = () => false;
		let put = h.line.put.bind(h.line);
		h.line.put = async () => {
			throw new Error("the row can't be written now");
		};
		await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
		h.line.put = put;
		await until(() => !h.chat.busy);
		// Resumed: the old row goes.
		Chat.resume(h.context);
		await until(() => h.line.rows.size === 0);
	} finally {
		logged.mockRestore();
		h.line.delete = remove;
	}
});

test("a row written and let go as its turn ends leaves nothing kept for it", async () => {
	let h = harness();
	starting(h);
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	attach(h);
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await until(() => !h.chat.busy && h.line.rows.size === 0);
	await Bun.sleep(10);
	expect(h.chat.rowWrites?.size ?? 0).toBe(0);
});

/** @ana's message, ended failed as its machine didn't start, with Retry for her. */
async function failedForMachine(h: ReturnType<typeof harness>): Promise<string> {
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await Chat.endWaitingForMachine(h.context, DIDNT_START);
	expect(Chat.yoursOf(h.chat, speaking("ana"))).toEqual([ask.requestId]);
	return ask.requestId;
}

test("a Retry pressed while its machine starts again waits for it, its failed reply taken back, and runs once as the Planner attaches", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	// The Retry asks for the machine, which is being started now.
	starting(h);
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(message));
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message })]);
	expect(h.chat.entries.some(entry => entry.turnFailure)).toBe(false);
	expect(entryOf(h, message).queued).toMatchObject({ position: 1, machine: true });
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([message]);
	expect(h.prompts).toEqual([]);
	// Its turn runs the message again as a Retry does: nothing of the failed attempt is kept.
	let prepared = preparing(h);
	attach(h);
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect(h.prompts).toEqual(["@ana: draft it"]);
	expect(prepared).toEqual([[message, true]]);
});

test("a Retry waiting for its machine, whose machine doesn't start again, ends failed again with Retry for its sender", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	expect(entryOf(h, message).queued).toMatchObject({ machine: true });
	h.context.plannerNotAttached = async () => refusal("start-stalled");
	Chat.resume(h.context);
	await until(() => h.chat.queue.length === 0);
	expect(h.chat.entries.at(-1)).toMatchObject({
		text: "This session didn't start on 2 machines in a row, so @ana's message wasn't answered.",
		turnFailure: { code: "machine-didnt-start", request: message },
	});
	expect(Chat.yoursOf(h.chat, speaking("ana"))).toEqual([message]);
	expect(h.prompts).toEqual([]);
});

/** Records each turn's start as `prepareTurn` hears it: whether it runs its message again as a Retry. */
function preparing(h: ReturnType<typeof harness>) {
	let prepared: Array<[string | undefined, boolean | undefined]> = [];
	h.context.sessionForks = {
		prepareTurn: (entry, retry) => {
			prepared.push([entry, retry]);
			return {};
		},
		finishTurn: () => {},
	};
	return prepared;
}

test("a Retry waiting for its machine waits in the next process after a restart, which runs it once, as a Retry, when the Planner attaches", async () => {
	let h = harness();
	// What was last saved, as storage would keep it: the next process opens that.
	let saved: Wire.Entry[] = [];
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	let message = await failedForMachine(h);
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	starting(next);
	expect(next.chat.queue.map(item => item.entry)).toEqual([message]);
	// Its row keeps the repository it was sent for, which the line is resumed by.
	expect(next.chat.queue[0]?.repository).toEqual(h.context.repository);
	let prepared = preparing(next);
	attach(next);
	await until(() => next.prompts.length === 1);
	await Bun.sleep(10);
	expect(next.prompts).toEqual(["@ana: draft it"]);
	expect(prepared).toEqual([[message, true]]);
});

test("a Retry of a message sent more than an hour ago, selected while its machine starts, has its own hour to wait", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	// Sent two hours ago: its own wait, then, is long over.
	entryOf(h, message).ts -= 2 * 60 * 60;
	starting(h);
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(message));
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message })]);
	let entry = entryOf(h, message);
	let now = Date.now();
	expect(Chat.machineWaitOver(entry, now)).toBe(false);
	expect(Chat.machineWaitOver(entry, now + 60 * 60 * 1000 - 5_000)).toBe(false);
	expect(Chat.machineWaitOver(entry, now + 60 * 60 * 1000 + 5_000)).toBe(true);
	// The line, reading the start as still under way, keeps it waiting.
	Chat.resume(h.context);
	await Bun.sleep(10);
	expect(h.chat.queue.map(item => item.entry)).toEqual([message]);
	attach(h);
	await until(() => h.prompts.length === 1);
	expect(h.prompts).toEqual(["@ana: draft it"]);
});

test("a Retry whose machine is being started again just before its turn would start waits for it rather than being refused", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	// Attached as the Retry is checked; being started again as its turn would start.
	let asked = 0;
	h.context.plannerNotAttached = async () => ++asked > 2 ? refusal("still-starting") : undefined;
	h.context.steers = () => false;
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(message));
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message })]);
	expect(entryOf(h, message).queued).toMatchObject({ position: 1, machine: true });
	await until(() => h.line.rows.size === 1);
	expect(h.prompts).toEqual([]);
	attach(h);
	await until(() => h.prompts.length === 1);
	await Bun.sleep(10);
	expect(h.prompts).toEqual(["@ana: draft it"]);
});

test("a Retry whose machine is away is refused in words for a Retry, and changes nothing", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	h.context.plannerNotAttached = async () => refusal("offline");
	let askedAccount = 0;
	h.context.aiAccount = async () => {
		askedAccount++;
		return { message: "sign in to an AI account first", code: "no-ai-account" };
	};
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(message));
	expect(askedAccount).toBe(0);
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			code: "planner-not-attached",
			reason: "offline",
			message:
				"This session's machine is offline, so the reply wasn't retried. Select Retry again once it's back.",
		}),
	]);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: message });
	expect(h.chat.queue).toEqual([]);
});

for (let when of ["as its row is saved to wait", "just before its turn would start"] as const) {
	test(`a Retry whose process begins stopping ${when} is held by nothing, and its failure stands`, async () => {
		let h = harness();
		let message = await failedForMachine(h);
		// Being started, or attached until the Retry's own row is being written.
		if (when === "as its row is saved to wait") starting(h);
		else h.context.plannerNotAttached = undefined;
		let put = h.line.put.bind(h.line);
		let writing = Promise.withResolvers<void>();
		let written = Promise.withResolvers<void>();
		h.line.put = async (...args) => {
			writing.resolve();
			await written.promise;
			return await put(...args);
		};
		let frames: Frame[] = [];
		let retried = Chat.retry(h.context, speaking("ana", frames), retrying(message));
		try {
			await writing.promise;
			Chat.holdStarts();
			starting(h);
			written.resolve();
			await retried;
			expect(frames.some(frame => frame.kind === "chat:retry")).toBe(false);
			expect(h.chat.queue).toEqual([]);
			expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: message });
			await until(() => h.line.rows.size === 0);
		} finally {
			written.resolve();
			await retried;
			Chat.holdStarts(false);
		}
		expect(Chat.admission(h.context)).toBe("running");
	});
}

test("what a held Retry keeps for itself is never shown: only that its message waits for the machine", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	let shown = Chat.publicEntry(entryOf(h, message));
	expect(Object.keys(shown.queued ?? {}).sort()).toEqual(["machine", "position", "rev"]);
	expect(shown).not.toHaveProperty("heldRetry");
	let sent = h.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === message);
	expect(sent.length).toBeGreaterThan(0);
	expect(sent.every(entry => !("heldRetry" in entry) && !("retry" in (entry.queued ?? {})))).toBe(
		true,
	);
});

test("a held Retry keeps the child document open beside its message, and is shown waiting in its place, the failed reply's removal said", async () => {
	let h = harness();
	starting(h);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	h.chat.queue[0]!.focus = { channelId: "C_child", title: "Rollout" };
	await Chat.endWaitingForMachine(h.context, DIDNT_START);
	let failure = h.chat.entries.at(-1)!;
	h.context.children = { resolve: async (id: string) => ({ id, title: "Rollout" }) } as never;
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	expect([...h.line.rows.values()][0]?.focus).toEqual({ channelId: "C_child", title: "Rollout" });
	expect(h.frames).toContainEqual(
		expect.objectContaining({ kind: "chat:removed", ids: [failure.id] }),
	);
	let shown = h.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === ask.requestId);
	expect(shown.at(-1)?.queued).toMatchObject({ position: 1, machine: true });
});

test("a held Retry is the failed message's, behind one already answered", async () => {
	let h = harness();
	await Chat.send(h.context, speaking("ana"), member("@chopin hello"));
	await until(() => h.prompts.length === 1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	let message = await failedForMachine(h);
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	expect(h.chat.queue.map(item => item.entry)).toEqual([message]);
	expect(entryOf(h, message).queued).toMatchObject({ position: 1, machine: true });
});

for (let failing of ["its row", "its place in the transcript"] as const) {
	test(`a Retry whose ${failing} can't be saved as it would wait for its machine is refused, and its failure stands`, async () => {
		let h = harness();
		let message = await failedForMachine(h);
		let priorQueued = structuredClone(entryOf(h, message).queued);
		starting(h);
		let failureId = h.chat.entries.at(-1)!.id;
		let put = h.line.put.bind(h.line);
		let logged = spyOn(console, "error").mockImplementation(() => {});
		if (failing === "its row") {
			h.line.put = async () => {
				throw new Error("the row can't be written now");
			};
		} else {
			h.context.persist = async () => {
				h.chat.entries.push({
					id: "concurrent-note",
					author: { kind: "system" },
					text: "saved meanwhile",
					ts: 0,
				});
				throw new Error("the transcript can't be written now");
			};
		}
		let frames: Frame[] = [];
		try {
			await Chat.retry(h.context, speaking("ana", frames), retrying(message));
		} finally {
			logged.mockRestore();
		}
		expect(frames).toEqual([
			expect.objectContaining({ kind: "session:error", message: "could not retry the reply" }),
		]);
		expect(h.chat.queue).toEqual([]);
		expect(h.chat.entries.some(entry => entry.id === failureId)).toBe(true);
		if (failing === "its place in the transcript") {
			expect(h.chat.entries.some(entry => entry.id === "concurrent-note")).toBe(true);
		}
		expect(entryOf(h, message).queued).toEqual(priorQueued);
		expect(entryOf(h, message)).not.toHaveProperty("heldRetry");
		await until(() => h.line.rows.size === 0);
		// Nothing is left holding the line: the Retry, asked again once it can be saved, waits.
		h.line.put = put;
		h.context.persist = async () => {};
		await Chat.retry(h.context, speaking("ana", frames), retrying(message));
		expect(frames.at(-1)).toMatchObject({ kind: "chat:retry", message });
	});
}

test("while a held Retry's row is being saved, nothing may start ahead of it, and once it is, the line is free", async () => {
	let h = harness();
	// A reply that failed as it ran, its Retry selected once the session's machine is being started.
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy && h.chat.entries.at(-1)?.turnFailure?.request === ask.requestId);
	let first = ask.requestId;
	starting(h);
	let put = h.line.put.bind(h.line);
	let writing = Promise.withResolvers<void>();
	let written = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		h.line.put = put;
		writing.resolve();
		await written.promise;
		return await put(...args);
	};
	let retried = Chat.retry(h.context, speaking("ana"), retrying(first));
	try {
		await writing.promise;
		// Nothing may start ahead of it while it is saved.
		expect(Chat.admission(h.context)).toBe("busy");
	} finally {
		written.resolve();
		await retried;
	}
	// Saved and waiting, it is what holds the Chat; once it has run, the Chat is free again.
	attach(h);
	await until(() => h.prompts.length === 2);
	h.emit("session.idle");
	await until(() => !h.chat.busy && h.chat.queue.length === 0);
	expect(Chat.admission(h.context)).toBe("running");
});

test("a thread's held Retry keeps its wait deadline through the thread's save, and only that message", () => {
	let held = {
		id: "held",
		author: { kind: "member" as const, handle: "ana" },
		text: "draft it",
		ts: 1,
		heldRetry: { since: 500 },
	};
	expect(Chat.storedThreadEntry(held as Wire.Entry)).toHaveProperty("heldRetry", { since: 500 });
	let { heldRetry: _, ...plain } = held;
	expect(Chat.storedThreadEntry(plain)).not.toHaveProperty("heldRetry");
});

test("a Retry selected while its machine starts goes straight into line as waiting without starting or flipping room busy state", async () => {
	let h = harness();
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	let message = await failedForMachine(h);
	starting(h);
	let before = h.frames.length;
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	expect(h.frames.slice(before).some(frame => frame.kind === "chat:state")).toBe(false);
	expect(h.prompts).toEqual([]);
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	expect(next.chat.queue.map(item => item.entry)).toEqual([message]);
	expect(entryOf(next, message).queued).toMatchObject({ position: 1, machine: true });
	expect(entryOf(next, message).queued?.started).toBeUndefined();
	expect(next.prompts).toEqual([]);
});

test("a held Retry keeps its message's references on the waiting item", async () => {
	let h = harness();
	let message = await failedForMachine(h);
	let reference: Wire.DocumentReference = {
		id: "01J00000000000000000000001",
		kind: "document",
		start: 0,
		end: 6,
		label: "#intro",
		href: "/documents/owner/repository/intro",
		repositoryId: "R_test",
		observedRevision: 1,
		channelId: crypto.randomUUID(),
		observedSourceHash: `sha256:${"0".repeat(64)}`,
	};
	entryOf(h, message).references = [reference];
	starting(h);
	await Chat.retry(h.context, speaking("ana"), retrying(message));
	expect(h.chat.queue[0]?.references).toEqual([reference]);
});

test("a Retry of a message that never waited in line, whose place in the transcript can't be saved, leaves no queued mark behind", async () => {
	let h = harness();
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy && h.chat.entries.at(-1)?.turnFailure?.request === ask.requestId);
	expect("queued" in entryOf(h, ask.requestId)).toBe(false);
	starting(h);
	h.context.persist = async () => {
		throw new Error("the transcript can't be written now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	} finally {
		logged.mockRestore();
	}
	expect("queued" in entryOf(h, ask.requestId)).toBe(false);
});

test("when starting from the line can't be saved, a held Retry keeps its wait deadline and a plain queued message gains none", async () => {
	// Held Retry of an old message: failed start save restores heldRetry so its own hour still holds.
	let h1 = harness();
	let message = await failedForMachine(h1);
	entryOf(h1, message).ts -= 2 * 60 * 60;
	starting(h1);
	await Chat.retry(h1.context, speaking("ana"), retrying(message));
	let beforeHeld = structuredClone(
		(entryOf(h1, message) as { heldRetry?: { since: number } }).heldRetry,
	);
	expect(beforeHeld?.since).toBeGreaterThan(0);
	h1.context.persist = async () => {
		throw new Error("the transcript can't be written now");
	};
	let logged1 = spyOn(console, "error").mockImplementation(() => {});
	try {
		attach(h1);
		await until(() => h1.chat.closed);
	} finally {
		logged1.mockRestore();
	}
	expect(entryOf(h1, message)).toHaveProperty("heldRetry", beforeHeld);

	// Plain queued message: failed start save does not add heldRetry.
	let h2 = harness();
	starting(h2);
	let ask = member("@chopin draft it");
	await Chat.send(h2.context, speaking("ana"), ask);
	h2.context.persist = async () => {
		throw new Error("the transcript can't be written now");
	};
	let logged2 = spyOn(console, "error").mockImplementation(() => {});
	try {
		attach(h2);
		await until(() => h2.chat.closed);
	} finally {
		logged2.mockRestore();
	}
	expect("heldRetry" in entryOf(h2, ask.requestId)).toBe(false);
});

/**
 * Leaves a held sender's machine-waiting message in `chat.queue` while another person's message runs
 * and fails, so `lineAhead` is false and `endWaitingForMachine` can still close the Chat on a
 * persistence failure while that person's Retry is mid-save.
 */
async function failedWithHeldSenderInLine(h: ReturnType<typeof harness>): Promise<string> {
	starting(h);
	let bos = member("@chopin bo waits");
	await Chat.send(h.context, speaking("bo"), bos);
	h.context.writes = async userId => {
		if (userId === "U_bo") throw new Error("github unreachable");
		return true;
	};
	attach(h);
	await until(() => h.chat.heldSenders?.has("U_bo") === true && !h.chat.starting);
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy && h.chat.entries.at(-1)?.turnFailure?.request === ask.requestId);
	return ask.requestId;
}

test("a Retry whose Chat closes while its running row is saved hears that the Chat is closed, and its failure stands", async () => {
	let h = harness();
	let message = await failedWithHeldSenderInLine(h);
	let put = h.line.put.bind(h.line);
	let writing = Promise.withResolvers<void>();
	let written = Promise.withResolvers<void>();
	h.line.put = async (...args) => {
		h.line.put = put;
		writing.resolve();
		await written.promise;
		return await put(...args);
	};
	let frames: Frame[] = [];
	let logged = spyOn(console, "error").mockImplementation(() => {});
	let retried = Chat.retry(h.context, speaking("ana", frames), retrying(message));
	try {
		await writing.promise;
		h.context.persist = async () => {
			throw new Error("the transcript can't be written now");
		};
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		expect(h.chat.closed).toBe(true);
		written.resolve();
		await retried;
	} finally {
		written.resolve();
		await retried;
		logged.mockRestore();
	}
	expect(frames).toEqual([
		expect.objectContaining({ kind: "session:error", message: "chat is closed" }),
	]);
	expect(h.chat.entries.some(entry => entry.turnFailure?.request === message)).toBe(true);
	expect(h.prompts).toEqual(["@ana: draft it"]);
	await until(() => [...h.line.rows.values()].every(row => row.entryId !== message));
});

test("a held Retry whose Chat closes while its place in the transcript is saved joins no queue and holds the room for nothing", async () => {
	let h = harness();
	let holds = 0;
	let released = 0;
	h.context.hold = () => {
		holds++;
		return () => released++;
	};
	let message = await failedWithHeldSenderInLine(h);
	starting(h);
	let saving = Promise.withResolvers<void>();
	let saved = Promise.withResolvers<void>();
	let holdHeld = false;
	h.context.persist = async () => {
		if (!holdHeld && entryOf(h, message).queued?.machine) {
			holdHeld = true;
			saving.resolve();
			await saved.promise;
			return;
		}
		throw new Error("the transcript can't be written now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	let retried = Chat.retry(h.context, speaking("ana"), retrying(message));
	try {
		await saving.promise;
		await Chat.endWaitingForMachine(h.context, DIDNT_START);
		expect(h.chat.closed).toBe(true);
		saved.resolve();
		await retried;
	} finally {
		saved.resolve();
		await retried;
		logged.mockRestore();
	}
	expect(h.chat.queue).toEqual([]);
	expect(released).toBe(holds);
	expect(h.prompts).toEqual(["@ana: draft it"]);
});
