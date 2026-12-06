/**
 * A message sent to the Planner while a turn runs is never refused for it: it is posted at once and
 * given to that turn, which reads it at its next step, where the harness takes input mid-run;
 * otherwise it waits in line, saved with its place, and starts a turn of its own.
 */
import { expect, test } from "bun:test";
import { ulid } from "@chopin/dialect";

import * as Chat from "./service";
import { SteerUnsent } from "../harness/turn-errors";
import {
	harness,
	installJobCleanup,
	JOB,
	member,
	reopened,
	socket,
	until,
} from "./job.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { Socket } from "../wire";
import type { ReferenceService } from "./references";

installJobCleanup();

type Frame = { kind: string; [key: string]: unknown };

function speaking(handle: string, frames: Frame[] = []): Socket {
	return {
		data: { handle, principalId: `U_${handle}` },
		send: (raw: string) => frames.push(JSON.parse(raw) as Frame),
	} as unknown as Socket;
}

/** The entry a message is saved as, by its request id. */
function entryOf(h: ReturnType<typeof harness>, request: { requestId: string }): Wire.Entry {
	let found = h.chat.entries.find(entry => entry.id === request.requestId);
	if (!found) throw new Error("the message was not saved");
	return found;
}

test("a message sent while a turn runs is posted at once and given to that turn, not held", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin plan the rollout"));
	await until(() => h.prompts.length === 1);

	let frames: Frame[] = [];
	let second = member("@chopin also cover the rollback");
	await Chat.send(h.context, speaking("bo", frames), second);

	// Acknowledged and in the transcript before the Planner has read it.
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:send", id: second.requestId }),
	]);
	expect(h.chat.entries.map(entry => [entry.author, entry.text])).toEqual([
		[{ kind: "member", handle: "ana" }, "plan the rollout"],
		[{ kind: "member", handle: "bo" }, "also cover the rollback"],
	]);
	expect(h.chat.entries[1]).toHaveProperty("delivery");
	expect(h.chat.waiting).toEqual([]);
	let announced = h.frames.filter(frame => frame.kind === "chat:message");
	expect(announced.map(frame => (frame.entry as Wire.Entry).text)).toEqual([
		"plan the rollout",
		"also cover the rollback",
	]);
	expect((announced[1]!.entry as Wire.Entry).to).toBe("planner");
	expect(announced[1]!.entry).not.toHaveProperty("delivery");

	// Read at the turn's next step, as the person who sent it: the same turn, no new prompt.
	await until(() => h.steered.length === 1);
	expect(h.steered).toEqual(["@bo: also cover the rollback"]);
	expect(h.prompts).toHaveLength(1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.prompts).toHaveLength(1);
	expect(h.chat.turn).toBeUndefined();
});

test("two people steer one turn, each message read once, in the order it was sent", async () => {
	let h = harness();
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, speaking("bo"), member("@chopin keep it short"));
	await Chat.send(h.context, speaking("cy"), member("@chopin and name an owner"));
	await until(() => h.steered.length === 2);
	expect(h.steered).toEqual(["@bo: keep it short", "@cy: and name an owner"]);
	expect(h.chat.entries.map(entry => entry.author.kind === "member" ? entry.author.handle : ""))
		.toEqual([
			"ana",
			"bo",
			"cy",
		]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("the same request sent again after its answer was lost is answered with its first answer, and given once", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	let steering = member("@chopin keep it short");
	await Chat.send(h.context, speaking("bo"), steering);
	let frames: Frame[] = [];
	await Chat.send(h.context, speaking("bo", frames), { ...steering, rid: "again" });
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:send", rid: "again", id: steering.requestId }),
	]);
	await until(() => h.steered.length === 1);
	await Bun.sleep(20);
	expect(h.steered).toHaveLength(1);
	expect(h.chat.entries.filter(entry => entry.id === steering.requestId)).toHaveLength(1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a message carries its references to the turn, which can read them", async () => {
	let h = harness();
	let reference = {
		id: ulid(),
		kind: "document",
		start: 0,
		end: 8,
		label: "#Release",
		href: "/documents/owner/repo/release",
		repositoryId: "repo",
		observedRevision: 1,
		channelId: crypto.randomUUID(),
		observedSourceHash: `sha256:${"0".repeat(64)}`,
	} as Wire.DocumentReference;
	h.context.references = {
		resolve: async (input: { text: string }) =>
			input.text.includes("#release")
				? { text: "#Release", references: [reference] }
				: { text: input.text },
	} as unknown as ReferenceService;
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.send(h.context, speaking("bo"), {
		...member("@chopin check #release"),
		references: [{ kind: "document", channelId: reference.channelId, start: 0, end: 8 }],
	});
	await until(() => h.steered.length === 1);
	expect(h.steered[0]).toContain("@bo: ");
	expect(h.steered[0]).toContain(reference.id);
	expect(h.chat.referenceCache.has(reference.id)).toBe(true);
	expect(h.chat.entries.at(-1)?.references).toEqual([reference]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a message sent before the turn's first model call is given to it once that call is made", async () => {
	let h = harness();
	let opening = Promise.withResolvers<void>();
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
					await opening.promise;
					return stream(...call);
				},
			},
		};
	};
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.chat.steering !== undefined);
	await Chat.send(h.context, speaking("bo"), member("@chopin keep it short"));
	expect(h.chat.entries).toHaveLength(2);
	await Bun.sleep(30);
	expect(h.steered).toEqual([]);
	opening.resolve();
	await until(() => h.steered.length === 1);
	expect(h.steered).toEqual(["@bo: keep it short"]);
	expect(h.prompts).toHaveLength(1);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a harness that takes no input mid-run keeps the message in line, saved and acknowledged at once, and starts its own turn when the running one ends", async () => {
	let h = harness();
	h.context.steers = undefined;
	let saved = 0;
	let persist = h.context.persist;
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	h.context.persist = async chat => {
		saved++;
		await persist(chat);
	};
	let frames: Frame[] = [];
	let ask = member("@chopin also this");
	await Chat.send(h.context, speaking("bo", frames), ask);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	expect(saved).toBe(1);
	expect(entryOf(h, ask).queued).toEqual({ rev: 1, position: 1 });
	let shown = h.frames.filter(frame =>
		frame.kind === "chat:message" && (frame.entry as Wire.Entry).id === ask.requestId
	);
	expect((shown.at(-1)!.entry as Wire.Entry).queued).toEqual({ rev: 1, position: 1 });
	// What its turn needs is the server's alone.
	expect(shown.at(-1)!.entry).not.toHaveProperty("waits");
	expect(h.steered).toEqual([]);
	expect(h.prompts).toHaveLength(1);

	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: also this");
	// Its turn is bo's own request, and the entry says when it started.
	expect(h.chat.turn?.handle).toBe("bo");
	expect(h.chat.activeRequest).toMatchObject({ entryId: ask.requestId, userId: "U_bo" });
	expect(entryOf(h, ask).queued).toEqual({ rev: 2, started: expect.any(Number) });
	expect(entryOf(h, ask)).not.toHaveProperty("waits");
	expect(h.chat.queue).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.prompts).toHaveLength(2);
	expect(
		h.chat.entries.some(entry => entry.author.kind === "system" && /did not read/.test(entry.text)),
	).toBe(false);
});

test("a process that is stopping keeps no new message for a turn that cannot take it, and answers nothing, so its browser sends it to the next process", async () => {
	let h = harness();
	h.context.steers = undefined;
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	let frames: Frame[] = [];
	Chat.holdStarts();
	try {
		await Chat.send(h.context, speaking("bo", frames), member("@chopin while draining"));
	} finally {
		Chat.holdStarts(false);
	}
	expect(frames).toEqual([]);
	expect(h.chat.entries.map(entry => entry.text)).toEqual(["draft it"]);
	expect(h.chat.queue).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.prompts).toHaveLength(1);
});

test("a background job's turn takes no message: the person's own turn starts in its place", async () => {
	let h = harness();
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await until(() => h.prompts.length === 1);
	let frames: Frame[] = [];
	let ask = member("@chopin also this");
	await Chat.send(h.context, speaking("bo", frames), ask);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	expect(await job).toMatchObject({ status: "preempted" });
	await until(() => h.prompts.length === 2);
	// Nothing was given to the job's session: the message began a turn of its own.
	expect(h.steered).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a machine that is away refuses the message, even mid-turn, with the connection's own words, and holds nothing", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	h.context.plannerNotAttached = async () => ({
		reason: "no-machine",
		message: "@mona's machine is offline, so it can't reply now.",
	});
	let frames: Frame[] = [];
	await Chat.send(h.context, speaking("bo", frames), member("@chopin also this"));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "@mona's machine is offline, so it can't reply now.",
			code: "planner-not-attached",
		}),
	]);
	expect(h.chat.entries.map(entry => entry.text)).toEqual(["draft it"]);
	expect(h.chat.waiting).toEqual([]);
	expect(h.steered).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

/**
 * A turn that was stopped but has not ended yet: its session's close is held until `release()`,
 * so the Chat stays busy with no session to give a message to.
 */
async function stoppedTurn(h: ReturnType<typeof harness>) {
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	let closing = Promise.withResolvers<void>();
	let session = h.chat.agent!;
	let destroy = session.destroy.bind(session);
	session.destroy = async () => {
		await closing.promise;
		await destroy();
	};
	await Chat.abort(h.context, speaking("ana"));
	await until(() => h.chat.busy && h.chat.steering === undefined);
	return { release: () => closing.resolve() };
}

test("messages sent while a stopped turn winds down wait in line and each starts its own turn, in the order sent", async () => {
	let h = harness();
	let stopped = await stoppedTurn(h);

	let frames: Frame[] = [];
	let first = member("@chopin keep it short");
	let second = member("@chopin and name an owner");
	await Chat.send(h.context, speaking("bo", frames), first);
	await Chat.send(h.context, speaking("cy", frames), second);
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:send", id: first.requestId }),
		expect.objectContaining({ kind: "chat:send", id: second.requestId }),
	]);
	expect(entryOf(h, first).queued?.position).toBe(1);
	expect(entryOf(h, second).queued?.position).toBe(2);
	expect(h.prompts).toHaveLength(1);

	stopped.release();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: keep it short");
	expect(h.chat.turn?.handle).toBe("bo");
	// The one behind moved up, and is told so.
	expect(entryOf(h, second).queued?.position).toBe(1);
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toBe("@cy: and name an owner");
	expect(h.chat.turn?.handle).toBe("cy");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.steered).toEqual([]);
	expect(
		h.chat.entries.some(entry => entry.author.kind === "system" && /did not read/.test(entry.text)),
	).toBe(false);
});

test("a harness that takes no input mid-run starts a turn for each message sent while a stopped turn winds down, never refusing the second", async () => {
	let h = harness();
	h.context.steers = undefined;
	let stopped = await stoppedTurn(h);

	let frames: Frame[] = [];
	let first = member("@chopin keep it short");
	let second = member("@chopin and name an owner");
	await Chat.send(h.context, speaking("bo", frames), first);
	await Chat.send(h.context, speaking("cy", frames), second);
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:send", id: first.requestId }),
		expect.objectContaining({ kind: "chat:send", id: second.requestId }),
	]);

	stopped.release();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: keep it short");
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toBe("@cy: and name an owner");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.steered).toEqual([]);
});

test("messages waiting in line when the process stops are kept with the transcript, unread by nobody, and the next process starts them in order", async () => {
	let h = harness();
	let stopped = await stoppedTurn(h);
	let first = member("@chopin keep it short");
	let second = member("@chopin and name an owner");
	await Chat.send(h.context, speaking("bo"), first);
	await Chat.send(h.context, speaking("cy"), second);

	let frames: Frame[] = [];
	Chat.holdStarts();
	try {
		await Chat.send(h.context, speaking("di", frames), member("@chopin during shutdown"));
		expect(frames).toEqual([]);
		stopped.release();
		await until(() => !h.chat.busy);
		await Chat.settled(h.chat);
	} finally {
		Chat.holdStarts(false);
	}
	expect(h.prompts).toHaveLength(1);
	expect(h.chat.entries.map(entry => entry.text)).not.toContain("during shutdown");
	expect(h.chat.entries.some(entry => /did not read/.test(entry.text))).toBe(false);

	// The next process opens the transcript as it was saved, line and all, and starts it.
	let next = await reopened(h);
	expect(next.chat.queue.map(item => [item.handle, item.entry])).toEqual([
		["bo", first.requestId],
		["cy", second.requestId],
	]);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toBe("@bo: keep it short");
	next.emit("session.idle");
	await until(() => next.prompts.length === 2);
	expect(next.prompts[1]).toBe("@cy: and name an owner");
	next.emit("session.idle");
	await until(() => !next.chat.busy);
	expect(next.chat.queue).toEqual([]);
});

test("a message sent while one of Chopin's own turns is being handed the Chat starts the person's turn first, and the other runs after it", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	await Chat.instruct(
		h.context,
		"chopin",
		"Follow up on the decision.",
		"A decision was answered.",
	);
	expect(h.chat.waiting).toHaveLength(1);
	let handing = Promise.withResolvers<void>();
	let persist = h.context.persist;
	let held = false;
	h.context.persist = async chat => {
		if (!held && h.chat.starting) {
			held = true;
			await handing.promise;
		}
		await persist(chat);
	};
	h.emit("session.idle");
	await until(() => held);

	let frames: Frame[] = [];
	let ask = member("@chopin also this");
	await Chat.send(h.context, speaking("bo", frames), ask);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	handing.resolve();
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toBe("@bo: also this");
	h.emit("session.idle");
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toContain("Follow up on the decision.");
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

for (
	let [why, fails] of [
		[
			"the turn says it cannot take it",
			() => Promise.reject(new Error("The model is between steps.")),
		],
		[
			"its machine does not answer in time",
			() => Promise.reject(new Error("The machine did not answer a message sent to its turn.")),
		],
	] as const
) {
	test(`a message given to the running turn when ${why} is said maybe unread, and is never given or started again`, async () => {
		let h = harness();
		await Chat.send(h.context, socket(), member("@chopin draft it"));
		await until(() => h.prompts.length === 1);
		h.context.chat.agent!.steer = fails;
		let ask = member("@chopin keep it short");
		await Chat.send(h.context, speaking("bo"), ask);
		await until(() => entryOf(h, ask).unconfirmed === true);
		let shown = h.frames.findLast(frame =>
			frame.kind === "chat:message" && (frame.entry as Wire.Entry).id === ask.requestId
		)!.entry as Wire.Entry;
		expect(shown.unconfirmed).toBe(true);
		expect(h.chat.queue).toEqual([]);
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		await Bun.sleep(10);
		expect(h.prompts).toHaveLength(1);
		expect(h.chat.entries.some(entry => /did not read/.test(entry.text))).toBe(false);
	});
}

test("a message the machine says never reached its turn, which had ended, runs as a turn of its own and is not said maybe unread", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	// The turn ended on the machine just before the message reached it: the machine refused it unread.
	h.context.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	let ask = member("@chopin keep it short");
	await Chat.send(h.context, speaking("bo"), ask);
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toContain("keep it short");
	expect(entryOf(h, ask).unconfirmed).toBeUndefined();
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(2);
});

test("a message the machine refused unread is not run for a sender who can no longer edit the document, and Chat says it was not read", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	h.context.chat.agent!.steer = async () => {
		// The machine's answer is slow: the turn ends meanwhile, and the sender loses write access.
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		h.context.writes = async () => false;
		throw new SteerUnsent("The turn has ended.");
	};
	let ask = member("@chopin keep it short");
	await Chat.send(h.context, speaking("bo"), ask);
	await until(() => h.chat.entries.some(entry => /did not read @bo's message/.test(entry.text)));
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(1);
	expect(entryOf(h, ask).unconfirmed).toBeUndefined();
});

test("an idle Chat starts a turn for the message, as it always did, and nothing is steered", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin draft it"));
	await until(() => h.prompts.length === 1);
	expect(h.prompts).toEqual(["@ana: draft it"]);
	expect(h.steered).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("an invoke_planner call while the process is stopping and idle waits in line for the next process, and an automatic follow-up behind it is refused as busy, as on any process", async () => {
	let h = harness();
	Chat.holdStarts();
	try {
		expect(await Chat.invoke(h.context, { id: "U_ana", login: "ana" }, "Review the plan")).toBe(
			undefined,
		);
		expect(
			await Chat.invoke(
				h.context,
				{ id: "U_ana", login: "ana" },
				"follow up",
				undefined,
				undefined,
				undefined,
				"Automatic follow-up requested by @ana.",
			),
		).toBe("planner-busy");
	} finally {
		Chat.holdStarts(false);
	}
	expect(h.chat.entries.map(entry => entry.text)).toEqual(["Review the plan"]);
	expect(h.chat.queue.map(item => item.text)).toEqual(["Review the plan"]);
	expect(h.prompts).toEqual([]);
});

test("an automatic follow-up that any process would start now is answered planner-restarting by a stopping one, which starts and posts nothing", async () => {
	let h = harness();
	Chat.holdStarts();
	try {
		expect(
			await Chat.invoke(
				h.context,
				{ id: "U_ana", login: "ana" },
				"follow up",
				undefined,
				undefined,
				undefined,
				"Automatic follow-up requested by @ana.",
			),
		).toBe("planner-restarting");
	} finally {
		Chat.holdStarts(false);
	}
	expect(h.chat.entries).toEqual([]);
	expect(h.prompts).toEqual([]);
	expect(h.chat.busy).toBe(false);
});
