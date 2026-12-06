/**
 * An instruction another document's orchestration sends interrupts and sends: a turn no person
 * asked for in this document, and no earlier instruction from the same document started, is
 * stopped, as Stop stops it, and the instruction starts next as its own turn, never given to the
 * turn mid-run. A person's own request is never cut short: the instruction waits right behind it.
 */
import { expect, test } from "bun:test";
import { ulid } from "@chopin/dialect";
import { chopinWords } from "@chopin/protocol/agent-failure";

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

const STOPPED = "@bo's instruction from Whole app stopped the turn.";
const RESTART = chopinWords(
	"A restart interrupted this reply, and it was not run again. Ask again if you still want it.",
);

/** Whether Chat says a message was not read. */
function unread(h: ReturnType<typeof harness>): boolean {
	return h.chat.entries.some(entry => /did not read/.test(entry.text));
}

function speaking(handle: string): Socket {
	return { data: { handle, principalId: `U_${handle}` }, send() {} } as unknown as Socket;
}

/**
 * Sends `text` as the orchestration of the document titled `from` does, from @bo, and says where
 * Chat placed it and, through `delivered`, whether it reached a turn.
 */
async function instruct(
	h: ReturnType<typeof harness>,
	text: string,
	from = "Whole app",
	delivered?: (outcome: Chat.Reached) => void,
) {
	let placed: Chat.Placed | undefined;
	let code = await Chat.invoke(
		h.context,
		{ id: "U_bo", login: "bo" },
		text,
		undefined,
		undefined,
		undefined,
		undefined,
		{
			entryId: ulid(),
			...(delivered ? { delivered } : {}),
			orchestrated: { source: `doc:${from}`, from, interrupt: where => placed = where },
		},
	);
	return { code, placed };
}

function next(placed: Chat.Placed | undefined): Promise<true | Chat.LetGo> {
	return (placed as Extract<Chat.Placed, { kind: "next" }>).started;
}

/** Keeps the running turn's session from closing until `release()`, so a stopped turn lingers. */
function holdClose(h: ReturnType<typeof harness>) {
	let closing = Promise.withResolvers<void>();
	let session = h.chat.agent!;
	let destroy = session.destroy.bind(session);
	session.destroy = async () => {
		await closing.promise;
		await destroy();
	};
	return { release: () => closing.resolve() };
}

function takesNoInput(h: ReturnType<typeof harness>): void {
	h.context.steers = undefined;
	h.context.config.harness = "copilot-sdk";
}

/**
 * Who set off a turn of Chopin's own here, as a Build or an edit would name them: a Copilot SDK turn
 * runs on their token.
 */
const ANAS = { payer: { userId: "U_ana", handle: "ana" } };

async function finish(h: ReturnType<typeof harness>): Promise<void> {
	h.emit("session.idle");
	await until(() => !h.chat.busy);
}

test("an idle Planner starts on an orchestrated instruction at once, read as written", async () => {
	let h = harness();
	let { code, placed } = await instruct(h, "Add rate limiting.");
	expect(code).toBeUndefined();
	expect(placed).toMatchObject({ kind: "next", interrupted: false });
	expect(await (placed as Extract<Chat.Placed, { kind: "next" }>).started).toBe(true);
	await until(() => h.prompts.length === 1);
	expect(h.prompts).toEqual(["@bo: Add rate limiting."]);
	expect(h.chat.entries.map(entry => [entry.author, entry.text])).toEqual([
		[{ kind: "member", handle: "bo" }, "Add rate limiting."],
	]);
	await finish(h);
});

for (let steers of [true, false]) {
	let harnessKind = steers ? "a harness that takes input mid-run" : "one that takes none";
	test(`on ${harnessKind}, a turn no person asked for is stopped as Stop stops it, keeps what it wrote, says what stopped it, and the instruction starts next, never steered`, async () => {
		let h = harness();
		if (!steers) takesNoInput(h);
		await Chat.instruct(h.context, "ana", "Tidy the plan.", "Chopin is tidying the plan.", ANAS);
		await until(() => h.prompts.length === 1);
		h.emit("assistant.message_delta", { messageId: "m1", deltaContent: "Half of it is tidy" });
		await until(() => h.chat.entries.some(entry => entry.text === "Half of it is tidy"));

		let { code, placed } = await instruct(h, "Add rate limiting.");
		expect(code).toBeUndefined();
		expect(placed).toMatchObject({ kind: "next", interrupted: true });
		expect(h.aborts()).toBe(1);
		expect(await (placed as Extract<Chat.Placed, { kind: "next" }>).started).toBe(true);
		await until(() => h.prompts.length === 2);
		expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
		expect(h.steered).toEqual([]);
		expect(h.chat.turn?.handle).toBe("bo");

		// The stopped turn's words stay, ended, and nothing calls the stop a failure.
		expect(h.chat.entries.map(entry => entry.text)).toEqual([
			"Chopin is tidying the plan.",
			"Half of it is tidy",
			"Add rate limiting.",
			STOPPED,
		]);
		expect(h.chat.entries.find(entry => entry.text === "Half of it is tidy")?.streaming)
			.toBeUndefined();
		expect(h.chat.entries.filter(entry => entry.turnFailure)).toEqual([]);
		await finish(h);
	});

	test(`on ${harnessKind}, a person's own message is never cut short: the instruction waits right behind it and starts as it ends`, async () => {
		let h = harness();
		if (!steers) takesNoInput(h);
		await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
		await until(() => h.prompts.length === 1);

		let { code, placed } = await instruct(h, "Add rate limiting.");
		expect(code).toBeUndefined();
		expect(placed).toEqual({ kind: "queued", behind: "ana" });
		await Bun.sleep(10);
		expect(h.aborts()).toBe(0);
		expect(h.steered).toEqual([]);
		expect(h.prompts).toHaveLength(1);
		expect(h.chat.entries.map(entry => entry.text)).toEqual([
			"plan the rollout",
			"Add rate limiting.",
		]);

		h.emit("session.idle");
		await until(() => h.prompts.length === 2);
		expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
		expect(h.chat.turn?.handle).toBe("bo");
		// It runs as the person's request, so it can work with documents for them.
		expect(h.chat.activeRequest).toMatchObject({ userId: "U_bo", handle: "bo" });
		await finish(h);
		expect(h.prompts).toHaveLength(2);
	});
}

test("a Build a person pressed is a request of theirs, which an instruction waits behind", async () => {
	let h = harness();
	await Chat.draftTasks(h.context, "ana", 1, "Prepare the tasks.", "@ana asked for tasks.");
	await until(() => h.prompts.length === 1);
	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toEqual({ kind: "queued", behind: "ana" });
	expect(h.aborts()).toBe(0);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
});

test("a person's message already waiting to start keeps its place, and the instruction starts after its turn", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	let stopping = holdClose(h);
	await Chat.abort(h.context, speaking("ana"));
	await Chat.send(h.context, speaking("cy"), member("@chopin keep it short"));

	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toEqual({ kind: "queued", behind: "cy" });

	stopping.release();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@cy: keep it short");
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toBe("@bo: Add rate limiting.");
	// Another document's instruction is not a person's own message: its row goes as its turn starts,
	// and nothing sends it back after a restart.
	expect(h.line.rows.size).toBe(0);
	await finish(h);
});

test("an instruction keeps its place to start next until the turn it stopped ends, a later one waits behind it, and an earlier instruction from another document is stopped like any no person asked for", async () => {
	let h = harness();
	let first = await instruct(h, "Draft the plan.", "Launch plan");
	await until(() => h.prompts.length === 1);
	expect(first.placed).toMatchObject({ kind: "next", interrupted: false });
	let stopping = holdClose(h);

	let second = await instruct(h, "Add rate limiting.");
	expect(second.placed).toMatchObject({ kind: "next", interrupted: true });
	expect(h.aborts()).toBe(1);
	let third = await instruct(h, "Add an audit log.", "Launch plan");
	expect(third.placed).toEqual({ kind: "queued" });

	let began = false;
	void next(second.placed).then(() => began = true);
	await Bun.sleep(20);
	expect(began).toBe(false);
	expect(h.prompts).toHaveLength(1);

	stopping.release();
	await until(() => h.prompts.length === 2);
	expect(began).toBe(true);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toBe("@bo: Add an audit log.");
	await finish(h);
	expect(h.chat.entries.filter(entry => entry.text === STOPPED)).toHaveLength(1);
});

test("instructions from one document run in the order sent: a later one never stops the turn an earlier one started", async () => {
	let h = harness();
	await instruct(h, "Draft the plan.");
	await until(() => h.prompts.length === 1);
	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toEqual({ kind: "queued" });
	await Bun.sleep(10);
	expect(h.aborts()).toBe(0);

	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
	expect(h.chat.entries.map(entry => entry.text)).not.toContain(STOPPED);
});

test("a later instruction never starts ahead of an earlier one waiting, though the turn ahead of them is stopped", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
	await until(() => h.prompts.length === 1);
	expect((await instruct(h, "Add rate limiting.", "Launch plan")).placed).toEqual({
		kind: "queued",
		behind: "ana",
	});
	let stopping = holdClose(h);
	await Chat.abort(h.context, speaking("ana"));

	expect((await instruct(h, "Add an audit log.")).placed).toEqual({ kind: "queued" });
	stopping.release();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toBe("@bo: Add an audit log.");
	await finish(h);
});

test("a person's message given to an orchestrated turn makes it theirs: another document's instruction waits behind it, and the message is not lost", async () => {
	let h = harness();
	await instruct(h, "Draft the plan.", "Launch plan");
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, socket(), member("@chopin also cover the rollback"));
	await until(() => h.steered.length === 1);
	expect(h.steered).toEqual(["@ana: also cover the rollback"]);

	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toEqual({ kind: "queued", behind: "ana" });
	await Bun.sleep(10);
	expect(h.aborts()).toBe(0);
	expect(h.chat.entries.map(entry => entry.text)).not.toContain(STOPPED);

	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
});

for (let steers of [true, false]) {
	test(
		`a person's message goes ahead of an instruction waiting to start next, on ${
			steers ? "a harness that takes input mid-run" : "one that takes none"
		}, and the instruction starts right after it`,
		async () => {
			let h = harness();
			if (!steers) takesNoInput(h);
			await Chat.instruct(h.context, "ana", "Tidy the plan.", "", ANAS);
			await until(() => h.prompts.length === 1);
			let stopping = holdClose(h);
			let { placed } = await instruct(h, "Add rate limiting.");
			expect(placed).toMatchObject({ kind: "next", interrupted: true });

			let frames: Array<{ kind: string }> = [];
			let sent = {
				data: { handle: "cy", principalId: "U_cy" },
				send: (raw: string) => frames.push(JSON.parse(raw)),
			} as unknown as Socket;
			await Chat.send(h.context, sent, member("@chopin keep it short"));
			expect(frames).toEqual([expect.objectContaining({ kind: "chat:send" })]);

			stopping.release();
			await until(() => h.prompts.length === 2);
			expect(h.prompts[1]).toBe("@cy: keep it short");
			expect(h.steered).toEqual([]);
			h.emit("session.idle");
			await until(() => h.prompts.length === 3);
			expect(h.prompts[2]).toBe("@bo: Add rate limiting.");
			expect(await next(placed)).toBe(true);
			await finish(h);
		},
	);
}

test("Chopin's own turns are stopped three times in a row at most; the next is let finish, with the instruction right after it", async () => {
	let h = harness();
	let started = async () => {
		let count = h.prompts.length;
		await until(() => h.prompts.length === count + 1);
	};
	let tidy = async () => {
		let turn = started();
		await Chat.instruct(h.context, "ana", "Tidy the plan.", "");
		await turn;
	};
	for (let round = 1; round <= 3; round++) {
		await tidy();
		let turn = started();
		let { placed } = await instruct(h, `Change ${round}.`, `Doc ${round}`);
		expect(placed).toMatchObject({ kind: "next", interrupted: true });
		await turn;
		await finish(h);
	}
	expect(h.aborts()).toBe(3);

	await tidy();
	let { placed } = await instruct(h, "Change 4.", "Doc 4");
	expect(placed).toMatchObject({ kind: "next", interrupted: false });
	await Bun.sleep(10);
	expect(h.aborts()).toBe(3);
	let turn = started();
	h.emit("session.idle");
	await turn;
	expect(h.prompts.at(-1)).toBe("@bo: Change 4.");
	await finish(h);

	// One that ran to its end lets the next be stopped again.
	await tidy();
	turn = started();
	expect((await instruct(h, "Change 5.", "Doc 5")).placed).toMatchObject({
		kind: "next",
		interrupted: true,
	});
	await turn;
	await finish(h);
	expect(h.aborts()).toBe(4);
});

test("a turn handing over Decision answers a person saved is theirs, which an instruction waits behind", async () => {
	let h = harness();
	let requester = { userId: "U_ana", handle: "ana", stands: () => true };
	await Chat.instruct(h.context, "chopin", "Act on the saved answer.", '@ana answered "Split?"', {
		notice: ulid(),
		requester,
		answered: "ana",
	});
	await until(() => h.prompts.length === 1);
	expect((await instruct(h, "Add rate limiting.")).placed).toEqual({
		kind: "queued",
		behind: "ana",
	});
	await Bun.sleep(10);
	expect(h.aborts()).toBe(0);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
});

test("an automatic follow-up an MCP caller asked for is not a person's own request: an instruction stops it", async () => {
	let h = harness();
	expect(
		await Chat.invoke(
			h.context,
			{ id: "U_ana", login: "ana" },
			"Update the document from the run.",
			undefined,
			undefined,
			undefined,
			"Automatic follow-up requested by @ana.",
		),
	).toBeUndefined();
	await until(() => h.prompts.length === 1);
	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toMatchObject({ kind: "next", interrupted: true });
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
});

test("an instruction sent while an automatic follow-up's notice is still being saved stops that turn once it runs", async () => {
	let h = harness();
	let saving = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async chat => {
		await saving.promise;
		await persist(chat);
	};
	let followUp = Chat.invoke(
		h.context,
		{ id: "U_ana", login: "ana" },
		"Update the document from the run.",
		undefined,
		undefined,
		undefined,
		"Automatic follow-up requested by @ana.",
	);
	await until(() => h.chat.busy);
	let instructing = instruct(h, "Add rate limiting.");
	saving.resolve();
	expect(await followUp).toBeUndefined();
	expect((await instructing).placed).toMatchObject({ kind: "next", interrupted: true });
	await until(() => h.prompts.includes("@bo: Add rate limiting."));
	// The follow-up was stopped as it ran, and the instruction's turn came next.
	expect(h.prompts.at(-1)).toBe("@bo: Add rate limiting.");
	expect(h.prompts.filter(prompt => prompt.includes("Update the document"))).toHaveLength(
		h.aborts(),
	);
	expect(h.chat.entries.map(entry => entry.text)).toEqual([
		"Automatic follow-up requested by @ana.",
		"Add rate limiting.",
		STOPPED,
	]);
	await finish(h);
});

test("an instruction whose entry was saved as the process began stopping stops nothing and is kept in line for the next process, never said unread", async () => {
	let h = harness();
	await Chat.instruct(h.context, "ana", "Tidy the plan.", "");
	await until(() => h.prompts.length === 1);
	let saving = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async chat => {
		await saving.promise;
		await persist(chat);
	};
	let instructing = instruct(h, "Add rate limiting.");
	await until(() => h.chat.entries.some(entry => entry.text === "Add rate limiting."));
	Chat.holdStarts();
	try {
		saving.resolve();
		let { code, placed } = await instructing;
		expect(code).toBeUndefined();
		expect(placed).toEqual({ kind: "restarting" });
		expect(h.aborts()).toBe(0);
		await finish(h);
		expect(unread(h)).toBe(false);
		expect(await savedLine(h)).toEqual(["Add rate limiting."]);
	} finally {
		Chat.holdStarts(false);
	}
});

test("closing the Chat keeps an instruction waiting behind a person in line with the transcript, for the Chat that opens it next", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
	await until(() => h.prompts.length === 1);
	let heard: Chat.Reached[] = [];
	let { placed } = await instruct(
		h,
		"Add rate limiting.",
		"Whole app",
		outcome => heard.push(outcome),
	);
	expect(placed).toEqual({ kind: "queued", behind: "ana" });
	// Waiting in line, saved, is as good as reaching a turn.
	expect(heard).toEqual(["reached"]);
	await Chat.close(h.chat);
	expect(heard).toEqual(["reached"]);
	expect(unread(h)).toBe(false);
	expect(await savedLine(h)).toEqual(["Add rate limiting."]);
	expect(h.prompts).toHaveLength(1);
});

test("a Chat whose turn could not be saved keeps the instruction waiting behind it as it was last saved, and says nothing of it", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
	await until(() => h.prompts.length === 1);
	let heard: Chat.Reached[] = [];
	await instruct(h, "Add rate limiting.", "Whole app", outcome => heard.push(outcome));
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		throw new Error("storage is down");
	};
	h.emit("session.idle");
	await until(() => h.chat.closed);
	expect(heard).toEqual(["reached"]);
	expect(unread(h)).toBe(false);
	// What was saved still says ana's turn runs, as its end couldn't be saved: her message, which
	// only read, waits ahead of the instruction again.
	expect(
		Chat.restore(saved, false, await h.line.list("room")).queue.map(item => item.text),
	).toEqual(["plan the rollout", "Add rate limiting."]);
	expect(h.prompts).toHaveLength(1);
});

test("a background job gives way to the instruction, as to a person's message", async () => {
	let h = harness();
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await until(() => h.prompts.length === 1);
	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toMatchObject({ kind: "next", interrupted: false });
	expect<unknown>(await job).toEqual({
		status: "preempted",
		reason: "A person asked the Planner.",
	});
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	expect(h.chat.entries.map(entry => entry.text)).not.toContain(STOPPED);
	await finish(h);
});

test("an instruction waiting behind a person is kept in line when the process stops before it starts, and the next process starts it as written", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
	await until(() => h.prompts.length === 1);
	let { placed } = await instruct(h, "Add rate limiting.");
	expect(placed).toEqual({ kind: "queued", behind: "ana" });
	Chat.holdStarts();
	try {
		await finish(h);
		expect(unread(h)).toBe(false);
		expect(h.prompts).toHaveLength(1);
	} finally {
		Chat.holdStarts(false);
	}
	let next = await reopened(h);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toBe("@bo: Add rate limiting.");
	expect(next.chat.activeRequest).toMatchObject({ userId: "U_bo" });
	await finish(next);
});

test("an instruction queued behind the same document's earlier instruction survives a restart that cuts that turn off: nothing says it was not read, and the next process starts it", async () => {
	let h = harness();
	let first = await instruct(h, "Build the catalog.");
	await until(() => h.prompts.length === 1);
	expect(await next(first.placed)).toBe(true);
	let second = await instruct(h, "Now add search.");
	expect(second.placed).toEqual({ kind: "queued" });
	Chat.holdStarts();
	try {
		// The process hands over: the turn still running is cut off, as a deploy does.
		Chat.interrupt(h.chat, RESTART);
		await until(() => !h.chat.busy);
		await Chat.settled(h.chat);
		expect(h.prompts).toHaveLength(1);
		expect(unread(h)).toBe(false);
		expect(await savedLine(h)).toEqual(["Now add search."]);
	} finally {
		Chat.holdStarts(false);
	}
	let after = await reopened(h);
	Chat.resume(after.context);
	await until(() => after.prompts.length === 1);
	expect(after.prompts[0]).toBe("@bo: Now add search.");
	await finish(after);
	expect(unread(after)).toBe(false);
});

test("a process that is stopping keeps an instruction to a busy Planner in line, stopping nothing, and the next process starts it", async () => {
	let h = harness();
	await Chat.instruct(h.context, "ana", "Tidy the plan.", "");
	await until(() => h.prompts.length === 1);
	let heard: Chat.Reached[] = [];
	Chat.holdStarts();
	try {
		let { code, placed } = await instruct(
			h,
			"Add rate limiting.",
			"Whole app",
			outcome => heard.push(outcome),
		);
		expect(code).toBeUndefined();
		expect(placed).toEqual({ kind: "restarting" });
		expect(heard).toEqual(["reached"]);
		expect(h.aborts()).toBe(0);
		expect(await savedLine(h)).toEqual(["Add rate limiting."]);
		await finish(h);
		expect(h.prompts).toHaveLength(1);
		expect(unread(h)).toBe(false);
	} finally {
		Chat.holdStarts(false);
	}
	Chat.resume(h.context);
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: Add rate limiting.");
	await finish(h);
});

test("a process that is stopping keeps an instruction to an idle Planner in line, and the next process starts it", async () => {
	let h = harness();
	Chat.holdStarts();
	try {
		let { code, placed } = await instruct(h, "Add rate limiting.");
		expect(code).toBeUndefined();
		expect(placed).toEqual({ kind: "restarting" });
		expect(await savedLine(h)).toEqual(["Add rate limiting."]);
		expect(h.prompts).toEqual([]);
	} finally {
		Chat.holdStarts(false);
	}
	Chat.resume(h.context);
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toBe("@bo: Add rate limiting.");
	await finish(h);
});
