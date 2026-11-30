/**
 * A person can always send to the Planner while it works: a message no running turn can take waits
 * in line, saved with the transcript, and starts a turn of its own, as its sender's request, when
 * the turns ahead of it have ended. Only a message that can no longer be read leaves the line
 * unstarted, and Chat says why.
 */
import { expect, test } from "bun:test";
import { ulid } from "@chopin/dialect";

import * as Chat from "./service";
import { harness, installJobCleanup, JOB, member, savedLine, until } from "./job.test-fixtures";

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

/** A Chat whose harness takes no message mid-run, as a remote client without `steer-turn`. */
function nonSteering() {
	let h = harness();
	h.context.steers = () => false;
	return h;
}

async function busy(h: ReturnType<typeof harness>): Promise<void> {
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
}

async function next(h: ReturnType<typeof harness>, count: number): Promise<void> {
	h.emit("session.idle");
	await until(() => h.prompts.length === count);
}

function entryOf(h: ReturnType<typeof harness>, id: string): Wire.Entry {
	let found = h.chat.entries.find(entry => entry.id === id);
	if (!found) throw new Error("not in the transcript");
	return found;
}

function unread(h: ReturnType<typeof harness>): string[] {
	return h.chat.entries.filter(entry => /did not read/.test(entry.text)).map(entry => entry.text);
}

function edit(message: string, text: string): Request<Wire.EditQueued> {
	return { kind: "chat:edit-queued", rid: crypto.randomUUID(), ts: 0, message, text };
}

function cancel(message: string): Request<Wire.CancelQueued> {
	return { kind: "chat:cancel-queued", rid: crypto.randomUUID(), ts: 0, message };
}

test("several people's messages sent while a turn runs each start a turn of their own, in the order they were sent, each as its sender's request", async () => {
	let h = nonSteering();
	await busy(h);
	let sent = ["bo", "cy", "bo", "di"].map((handle, index) => ({
		handle,
		request: member(`@chopin point ${index + 1}`),
	}));
	for (let { handle, request } of sent) await Chat.send(h.context, speaking(handle), request);
	expect(sent.map(({ request }) => entryOf(h, request.requestId).queued?.position)).toEqual([
		1,
		2,
		3,
		4,
	]);
	let requests: Array<string | undefined> = [];
	for (let count = 2; count <= 5; count++) {
		await next(h, count);
		requests.push(h.chat.activeRequest?.userId);
	}
	expect(h.prompts.slice(1)).toEqual([
		"@bo: point 1",
		"@cy: point 2",
		"@bo: point 3",
		"@di: point 4",
	]);
	expect(requests).toEqual(["U_bo", "U_cy", "U_bo", "U_di"]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(unread(h)).toEqual([]);
});

test("a message waiting in line goes ahead of Chopin's own turns and of a saved answer's turn, which stays the saver's request when it runs", async () => {
	let h = nonSteering();
	await busy(h);
	let saved = { userId: "U_cy", handle: "cy", stands: () => true };
	await Chat.instruct(h.context, "chopin", "Act on the saved answer.", '@cy answered "Split?"', {
		notice: ulid(),
		requester: saved,
		answered: "cy",
	});
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await Chat.send(h.context, speaking("bo"), member("@chopin your turn"));
	await next(h, 2);
	expect(h.prompts[1]).toBe("@bo: your turn");
	await next(h, 3);
	expect(h.prompts[2]).toContain("Act on the saved answer.");
	expect(h.chat.savedRequest).toMatchObject({ userId: "U_cy" });
	expect(h.chat.activeRequest).toBeUndefined();
	await next(h, 4);
	expect(h.prompts[3]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
});

test("a machine that is away holds the line: nothing starts, nothing is said unread, and it starts once a machine takes it again", async () => {
	let h = nonSteering();
	await busy(h);
	let ask = member("@chopin when you are back");
	await Chat.send(h.context, speaking("bo"), ask);
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	h.context.plannerNotAttached = async () => "@mona's machine is offline, so it can't reply now.";
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(1);
	expect(h.chat.queue.map(item => item.entry)).toEqual([ask.requestId]);
	// Chopin's own turns wait behind the line too.
	expect(h.chat.waiting.map(item => item.job?.job)).toEqual([JOB]);
	expect(unread(h)).toEqual([]);

	// The machine reconnects.
	h.context.plannerNotAttached = undefined;
	Chat.resume(h.context);
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: when you are back");
	await next(h, 3);
	expect(h.prompts[2]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
});

test("archiving the document lets the line go: each sender is told why Chopin did not read their message, and nothing starts for it", async () => {
	let h = nonSteering();
	await busy(h);
	let first = member("@chopin one");
	let second = member("@chopin two");
	await Chat.send(h.context, speaking("bo"), first);
	await Chat.send(h.context, speaking("bo"), second);
	await Chat.letGoQueued(h.context, "archived");
	expect(h.chat.queue).toEqual([]);
	expect(entryOf(h, first.requestId).queued).toEqual({ rev: 2 });
	expect(unread(h)).toEqual([
		"chopin did not read @bo's message: this document was archived.",
	]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.prompts).toHaveLength(1);
	expect(await savedLine(h)).toEqual([]);
	expect(h.line.rows.size).toBe(0);
});

test("a sender who can no longer edit the document has their waiting message let go, saying why, and the next in line starts", async () => {
	let h = nonSteering();
	await busy(h);
	await Chat.send(h.context, speaking("bo"), member("@chopin from bo"));
	await Chat.send(h.context, speaking("cy"), member("@chopin from cy"));
	h.context.writes = async userId => userId !== "U_bo";
	await next(h, 2);
	expect(h.prompts[1]).toBe("@cy: from cy");
	expect(unread(h)).toEqual([
		"chopin did not read @bo's message: its sender can no longer edit this document.",
	]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a sender whose access cannot be read now keeps their message waiting, never let go, and it starts once their access can be read", async () => {
	let h = nonSteering();
	await busy(h);
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await Chat.send(h.context, speaking("bo"), member("@chopin from bo"));
	let readable = false;
	h.context.writes = async () => readable ? true : undefined;
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	// Nothing starts ahead of it, and nothing says it was not read.
	expect(h.prompts).toHaveLength(1);
	expect(h.chat.queue.map(item => item.handle)).toEqual(["bo"]);
	expect(unread(h)).toEqual([]);
	// It is asked about again later (here, at once).
	readable = true;
	Chat.resume(h.context);
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: from bo");
	await next(h, 3);
	expect(h.prompts[2]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
});

test("its sender can edit a waiting message in place, keeping its place, and its turn reads the new words", async () => {
	let h = nonSteering();
	await busy(h);
	let first = member("@chopin first ask");
	let second = member("@chopin second ask");
	await Chat.send(h.context, speaking("bo"), first);
	await Chat.send(h.context, speaking("cy"), second);
	let frames: Frame[] = [];
	await Chat.editQueued(
		h.context,
		speaking("bo", frames),
		edit(first.requestId, "@chopin first, sharper"),
	);
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:edit-queued", message: first.requestId }),
	]);
	expect(entryOf(h, first.requestId)).toMatchObject({
		text: "first, sharper",
		queued: { position: 1, edited: expect.any(Number) },
	});
	let shown = h.frames.findLast(frame =>
		frame.kind === "chat:message" && (frame.entry as Wire.Entry).id === first.requestId
	)!.entry as Wire.Entry;
	expect(shown.text).toBe("first, sharper");

	await next(h, 2);
	expect(h.prompts[1]).toBe("@bo: first, sharper");
	await next(h, 3);
	expect(h.prompts[2]).toBe("@cy: second ask");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("its sender can take a waiting message out: it leaves the transcript for everyone, the line moves up, and no turn starts for it", async () => {
	let h = nonSteering();
	await busy(h);
	let first = member("@chopin never mind");
	let second = member("@chopin this one");
	await Chat.send(h.context, speaking("bo"), first);
	await Chat.send(h.context, speaking("cy"), second);
	let frames: Frame[] = [];
	await Chat.editQueued(h.context, speaking("bo", frames), cancel(first.requestId));
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:cancel-queued", message: first.requestId }),
	]);
	expect(h.chat.entries.some(entry => entry.id === first.requestId)).toBe(false);
	expect(h.frames).toContainEqual(
		expect.objectContaining({ kind: "chat:removed", ids: [first.requestId] }),
	);
	expect(entryOf(h, second.requestId).queued?.position).toBe(1);
	await next(h, 2);
	expect(h.prompts[1]).toBe("@cy: this one");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.prompts).toHaveLength(2);
});

test("only the sender may change a waiting message, and only until its turn starts", async () => {
	let h = nonSteering();
	await busy(h);
	let ask = member("@chopin mine");
	await Chat.send(h.context, speaking("bo"), ask);
	let frames: Frame[] = [];
	await Chat.editQueued(h.context, speaking("cy", frames), edit(ask.requestId, "not yours"));
	await Chat.editQueued(h.context, speaking("cy", frames), cancel(ask.requestId));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "only the person who sent a message can change it",
		}),
		expect.objectContaining({
			kind: "session:error",
			message: "only the person who sent a message can change it",
		}),
	]);
	await next(h, 2);
	frames.length = 0;
	await Chat.editQueued(h.context, speaking("bo", frames), edit(ask.requestId, "too late"));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "this message is no longer waiting",
		}),
	]);
	expect(entryOf(h, ask.requestId).text).toBe("mine");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a person's message goes ahead of an orchestrated instruction already waiting, whichever was sent first", async () => {
	let h = nonSteering();
	await busy(h);
	let placed: Chat.Placed | undefined;
	await Chat.invoke(
		h.context,
		{ id: "U_cy", login: "cy" },
		"Add search.",
		undefined,
		undefined,
		undefined,
		undefined,
		{
			entryId: ulid(),
			orchestrated: {
				source: "doc:Whole app",
				from: "Whole app",
				interrupt: where => placed = where,
			},
		},
	);
	expect(placed).toEqual({ kind: "queued", behind: "ana" });
	await Chat.send(h.context, speaking("bo"), member("@chopin me first"));
	expect(h.chat.queue.map(item => item.handle)).toEqual(["bo", "cy"]);
	await next(h, 2);
	expect(h.prompts[1]).toBe("@bo: me first");
	await next(h, 3);
	expect(h.prompts[2]).toBe("@cy: Add search.");
	expect(h.chat.instructedFrom).toBe("doc:Whole app");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a message waiting in line is never stopped for an orchestrated instruction once its turn runs", async () => {
	let h = nonSteering();
	await busy(h);
	await Chat.send(h.context, speaking("bo"), member("@chopin my request"));
	await next(h, 2);
	let placed: Chat.Placed | undefined;
	await Chat.invoke(
		h.context,
		{ id: "U_cy", login: "cy" },
		"Add search.",
		undefined,
		undefined,
		undefined,
		undefined,
		{
			entryId: ulid(),
			orchestrated: {
				source: "doc:Whole app",
				from: "Whole app",
				interrupt: where => placed = where,
			},
		},
	);
	expect(placed).toEqual({ kind: "queued", behind: "bo" });
	expect(h.aborts()).toBe(0);
	await next(h, 3);
	expect(h.prompts[2]).toBe("@cy: Add search.");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

/**
 * A turn whose session opens only once `open()` is called and, stopped before then, ends without
 * one: whatever was given to it falls back without having been sent.
 */
function opening(h: ReturnType<typeof harness>) {
	let gate = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		let opened = await open(...args);
		if (!opened.ok) return opened;
		let { stream } = opened.value;
		return {
			ok: true,
			value: {
				...opened.value,
				async stream(...call: Parameters<typeof stream>) {
					await gate.promise;
					if (call[1]?.aborted) throw new Error("The turn was stopped.");
					return stream(...call);
				},
			},
		};
	};
	return { open: () => gate.resolve() };
}

/** Holds the first save `when` says is the one, until `release()`. */
function holdSave(h: ReturnType<typeof harness>, when: () => boolean) {
	let gate = Promise.withResolvers<void>();
	let held = false;
	let persist = h.context.persist;
	h.context.persist = async chat => {
		if (!held && when()) {
			held = true;
			await gate.promise;
		}
		return persist(chat);
	};
	return { held: () => held, release: () => gate.resolve() };
}

test("a message given to a turn whose machine has not answered keeps its place when that turn ends: one sent after it never starts first", async () => {
	let h = harness();
	await busy(h);
	await until(() => !!h.chat.steering);
	let answer = Promise.withResolvers<void>();
	let steer = h.chat.agent!.steer!;
	let first = true;
	// The first message reaches the machine, which answers late; the second is still on its way.
	h.chat.agent!.steer = async text => {
		if (!first) return steer(text);
		first = false;
		await answer.promise;
		return steer(text);
	};
	await Chat.send(h.context, speaking("bo"), member("@chopin one"));
	await Chat.send(h.context, speaking("bo"), member("@chopin two"));
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Chat.send(h.context, speaking("cy"), member("@chopin three"));
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(1);

	// The first was taken; the second's turn had ended, so it waits in line, ahead of the third.
	answer.resolve();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: two");
	await next(h, 3);
	expect(h.prompts[2]).toBe("@cy: three");
	await next(h, 4);
	expect(h.prompts[3]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
	expect(unread(h)).toEqual([]);
});

test("a message given to a turn that ends before it opens goes into line at once: nothing starts ahead of it while its place is saved", async () => {
	let h = harness();
	let turn = opening(h);
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	await until(() => !!h.chat.steering);
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	let given = member("@chopin one");
	await Chat.send(h.context, speaking("bo"), given);
	// Its place is saved with its row first, which is held.
	let row = Promise.withResolvers<void>();
	let rowHeld = false;
	let put = h.line.put;
	h.line.put = async value => {
		if (value.entryId === given.requestId && !rowHeld) {
			rowHeld = true;
			await row.promise;
		}
		return put(value);
	};
	let save = { held: () => rowHeld, release: () => row.resolve() };
	await Chat.abort(h.context, speaking("ana"));
	turn.open();
	await until(save.held);
	// Its place is still being saved: it is in line already, and the job waits behind it.
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toBe("@bo: one");
	save.release();
	await next(h, 2);
	expect(h.prompts[1]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
});

test("a message decided for the running turn goes into line behind those that fell into it while it was saved, and is not given to the turn that started after", async () => {
	let h = harness();
	let turn = opening(h);
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	await until(() => !!h.chat.steering);
	await Chat.send(h.context, speaking("bo"), member("@chopin one"));
	await Chat.send(h.context, speaking("cy"), member("@chopin two"));
	let late = member("@chopin three");
	let save = holdSave(h, () => h.chat.entries.some(entry => entry.id === late.requestId));
	let sending = Chat.send(h.context, speaking("bo"), late);
	await until(save.held);
	await Chat.abort(h.context, speaking("ana"));
	turn.open();
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toBe("@bo: one");
	save.release();
	await sending;
	await next(h, 2);
	expect(h.prompts[1]).toBe("@cy: two");
	await next(h, 3);
	expect(h.prompts[2]).toBe("@bo: three");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.steered).toEqual([]);
});

test("while a message is being saved into line, nothing waiting behind it starts as the running turn ends", async () => {
	let h = nonSteering();
	await busy(h);
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	let ask = member("@chopin mine first");
	let save = holdSave(h, () => h.chat.entries.some(entry => entry.id === ask.requestId));
	let sending = Chat.send(h.context, speaking("bo"), ask);
	await until(save.held);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(1);
	save.release();
	await sending;
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: mine first");
	await next(h, 3);
	expect(h.prompts[2]).toBe("job prompt");
	h.chat.jobOutput = "{}";
	h.emit("session.idle");
	await job;
	await until(() => !h.chat.busy);
});

test("a full line adds no more: the next message is refused with its own code and words, and saves nothing", async () => {
	let h = nonSteering();
	await busy(h);
	for (let index = 0; index < 50; index++) {
		await Chat.send(h.context, speaking("bo"), member(`@chopin point ${index}`));
	}
	expect(h.chat.queue).toHaveLength(50);
	let frames: Frame[] = [];
	await Chat.send(h.context, speaking("cy", frames), member("@chopin one more"));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			code: "queue-full",
			message:
				"50 messages are already waiting for chopin, so this one wasn't added. Send it again once it has answered some.",
		}),
	]);
	expect(h.chat.entries.some(entry => entry.text === "one more")).toBe(false);
	await Chat.letGoQueued(h.context, "deleted");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a Retry while messages wait in line says they are answered first, not that chopin is replying", async () => {
	let h = nonSteering();
	let ask = member("@chopin hello");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, speaking("bo"), member("@chopin mine"));
	// The line is held: its first sender's access can't be read just now.
	h.context.writes = async () => undefined;
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	expect(h.chat.queue).toHaveLength(1);
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), {
		kind: "chat:retry",
		rid: "again",
		ts: 0,
		message: ask.requestId,
	});
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "chopin has messages waiting to be answered first. Try again once they are.",
		}),
	]);
	await Chat.letGoQueued(h.context, "deleted");
});

/** A member's message as a stopped process left it saved. */
function savedMessage(id: string, queued?: Wire.Queued): Wire.Entry {
	return {
		id,
		author: { kind: "member", handle: "bo" },
		text: `message ${id}`,
		ts: 1,
		seq: Number(id.slice(1)),
		...(queued ? { queued } : {}),
	};
}

/** The row a waiting message of bo's keeps. */
function savedRow(entryId: string) {
	return {
		channelId: "room",
		thread: "",
		entryId,
		userId: "U_bo",
		handle: "bo",
		createdAt: new Date(0),
	};
}

test("after a stop, a message waits exactly when its row and its entry are there and its turn had not started: the place an entry shows is only what it shows", () => {
	let restored = Chat.restore(
		[
			// Given to a turn that ended; its row was saved, its place not yet.
			savedMessage("m1"),
			// Waiting, saved whole.
			savedMessage("m2", { rev: 1, position: 1 }),
			// Its turn's start was saved; its row had not gone yet.
			savedMessage("m3", { rev: 2, started: 5 }),
			// Let go: its row went first.
			savedMessage("m4", { rev: 1, position: 2 }),
		],
		false,
		[savedRow("m1"), savedRow("m2"), savedRow("m3")],
	);
	expect(restored.queue.map(item => item.entry)).toEqual(["m1", "m2"]);
	expect(restored.entries.map(entry => [entry.id, entry.queued?.position])).toEqual([
		["m1", 1],
		["m2", 2],
		["m3", undefined],
		["m4", undefined],
	]);
	expect(restored.staleRows?.map(value => value.entryId)).toEqual(["m3"]);
});
