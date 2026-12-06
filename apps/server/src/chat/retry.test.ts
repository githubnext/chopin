/**
 * A failed reply is retried on the same message: Chat keeps one message, the failed attempt leaves
 * the transcript before anyone is told, and the agent is given the message once and nothing of
 * the attempt.
 */
import { expect, spyOn, test } from "bun:test";

import * as Chat from "./service";
import * as PlanService from "../plan/service";
import { openPlan } from "../testing/plan";
import { retryTarget } from "./retry";
import { harness, installJobCleanup, member, reopened, until } from "./job.test-fixtures";
import { PlannerDisconnectedError, PlannerLinkClosedError } from "../harness/remote/link";
import { HandedTurn } from "../harness/remote/handed-turns";
import { guard } from "./handover";

import type { Chat as Wire, Request } from "@chopin/protocol";
import type { PlannerTurnMessage } from "../harness/session";
import type { Socket } from "../wire";

installJobCleanup();

type Frame = { kind: string; [key: string]: unknown };

function speaking(handle: string, frames: Frame[] = []): Socket {
	return {
		data: { handle, principalId: `U_${handle}` },
		send: (raw: string) => frames.push(JSON.parse(raw) as Frame),
	} as unknown as Socket;
}

function retrying(message: string): Request<Wire.Retry> {
	return { kind: "chat:retry", rid: crypto.randomUUID(), ts: 0, message };
}

/** A harness whose turns record what their agent is given: instructions, prompt and message. */
function recording() {
	let h = harness();
	let given: Array<{ instructions: string; prompt: string; message?: PlannerTurnMessage }> = [];
	// Every reply passes the reply check.
	h.context.decide = (async () => ({ answers: { input: { type: "noul", noul: 0 } } })) as never;
	h.context.openPlannerSession = async (_binding, channel) => {
		let session = h.session();
		let instructions = typeof channel.instructions === "function"
			? channel.instructions()
			: channel.instructions;
		return {
			ok: true,
			value: {
				...session,
				stream: (prompt, signal, choice, files, message) => {
					given.push({ instructions, prompt, ...(message ? { message } : {}) });
					return session.stream(prompt, signal, choice, files, message);
				},
			},
		};
	};
	return { ...h, given };
}

/** Sends `text` as ana and fails its turn after a partial reply. */
async function failedTurn(h: ReturnType<typeof recording>, text: string, words: string) {
	let ask = member(`@chopin ${text}`);
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length > 0);
	let count = h.prompts.length;
	h.emit("assistant.message_delta", { messageId: `m${count}`, deltaContent: "Partial draft." });
	h.emit("assistant.message", { messageId: `m${count}` });
	await until(() => h.chat.entries.some(entry => entry.text === "Partial draft."));
	h.emit("session.error", { message: words });
	await until(() => !h.chat.busy);
	return ask;
}

test("Retry runs the same message's turn again: one message, the failed attempt gone, the agent given the message once", async () => {
	let h = recording();
	await Chat.send(h.context, speaking("bo"), { ...member("the room's earlier note"), to: "room" });
	let ask = await failedTurn(h, "hello there", "503 Service Unavailable");
	expect(h.chat.entries.map(entry => entry.author.kind)).toEqual([
		"member",
		"member",
		"agent",
		"system",
	]);
	let failed = h.chat.entries.map(entry => entry.id).slice(2);
	expect(h.given[0]!.message).toEqual({ id: ask.requestId });

	let frames: Frame[] = [];
	h.frames.length = 0;
	await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	expect(frames).toEqual([
		expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
	]);
	// Saved without the attempt, and the room told which entries went.
	expect(h.chat.entries.map(entry => entry.id).slice(1)).toEqual([ask.requestId]);
	expect(h.frames).toContainEqual(expect.objectContaining({ kind: "chat:removed", ids: failed }));
	expect(h.frames.filter(frame => frame.kind === "chat:message")).toEqual([]);

	await until(() => h.given.length === 2);
	let retried = h.given[1]!;
	expect(retried.message).toEqual({ id: ask.requestId, retry: true });
	let context = `${retried.instructions}\n${retried.prompt}`;
	// What the room said before is still the turn's context, once; only the attempt is gone.
	expect(context.split("the room's earlier note")).toHaveLength(2);
	expect(context.split("hello there")).toHaveLength(2);
	expect(context).not.toContain("Partial draft.");
	expect(context).not.toContain("503 Service Unavailable");

	h.emit("assistant.message_delta", { messageId: "m9", deltaContent: "Hello, ana." });
	h.emit("assistant.message", { messageId: "m9" });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	expect(h.chat.entries.map(entry => [entry.author.kind, entry.text])).toEqual([
		["member", "the room's earlier note"],
		["member", "hello there"],
		["agent", "Hello, ana."],
	]);
});

test("what a fresh session's transcript gives is not given again by a Retry", () => {
	let h = recording();
	h.chat.backscroll = [{ entryId: "e3", handle: "bo", text: "said since" }];
	h.chat.givenBackscroll = {
		entryId: "e9",
		said: [
			{ entryId: "e1", handle: "bo", text: "in the transcript" },
			{ entryId: "e2", handle: "bo", text: "not in it" },
		],
	};
	h.chat.bootstrapEntries = new Set(["e1", "e3"]);
	Chat.consumeBootstrapBackscroll(h.chat);
	expect(h.chat.backscroll).toEqual([]);
	expect(h.chat.givenBackscroll.said.map(said => said.text)).toEqual(["not in it"]);
});

test("a Retry that fails again leaves one failure, the new one, after the same message", async () => {
	let h = recording();
	let ask = await failedTurn(h, "outline it", "503 (attempt 1)");
	await Chat.retry(h.context, speaking("ana"), retrying(ask.requestId));
	await until(() => h.given.length === 2);
	h.emit("assistant.message_delta", { messageId: "m2", deltaContent: "Partial draft." });
	h.emit("assistant.message", { messageId: "m2" });
	await until(() => h.chat.entries.some(entry => entry.text === "Partial draft."));
	h.emit("session.error", { message: "503 (attempt 2)" });
	await until(() => !h.chat.busy);
	expect(h.chat.entries.map(entry => [entry.author.kind, entry.text])).toEqual([
		["member", "outline it"],
		["agent", "Partial draft."],
		["system", "The AI provider was unavailable or overloaded."],
	]);
	expect(h.chat.entries[2]!.turnFailure).toMatchObject({ kind: "error", request: ask.requestId });
});

for (
	let [how, cut] of [
		["kept for its client", () => new PlannerDisconnectedError()],
		["closed for good", () => new PlannerLinkClosedError()],
	] as const
) {
	test(`a reply cut off as its machine's link was ${how} is run again by its sender's Retry once the machine is back, exactly once, never while it is away`, async () => {
		let h = recording();
		let ask = member("@chopin draft it");
		await Chat.send(h.context, speaking("ana"), ask);
		await until(() => h.prompts.length > 0);
		h.emit("assistant.message_delta", { messageId: "m1", deltaContent: "Partial draft." });
		h.emit("assistant.message", { messageId: "m1" });
		await until(() => h.chat.entries.some(entry => entry.text === "Partial draft."));
		// The machine's connector restarts: the agent goes with it, and the turn with its connection.
		h.emitPart({ type: "error", error: cut() });
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		expect(h.chat.entries.at(-1)!.turnFailure).toEqual({ kind: "dropped", request: ask.requestId });
		let before = [...h.chat.entries];

		// While the machine is away, asking again can't run, and nothing changes.
		let away: Frame[] = [];
		h.context.plannerNotAttached = async () => ({
			reason: "reconnecting",
			message: "This session's machine is reconnecting, so this message wasn't sent.",
		});
		await Chat.retry(h.context, speaking("ana", away), retrying(ask.requestId));
		expect(away).toEqual([
			expect.objectContaining({ kind: "session:error", code: "planner-not-attached" }),
		]);
		expect(h.chat.entries).toEqual(before);
		expect(h.given).toHaveLength(1);

		// Once it is back, the same message runs again, and the cut-off attempt goes.
		let back: Frame[] = [];
		h.context.plannerNotAttached = async () => undefined;
		// The room finds the Planner's owner the machine holds, as a hosted room does.
		Object.assign(h.context.auth.storage.channels, {
			readAgent: async () => ({
				agent: { ownerSessionId: "session", generation: 1, summary: "", transcriptCursor: 0 },
			}),
		});
		await Chat.retry(h.context, speaking("ana", back), retrying(ask.requestId));
		expect(back).toEqual([
			expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
		]);
		await until(() => h.given.length === 2);
		expect(h.given[1]!.message).toEqual({ id: ask.requestId, retry: true });
		expect(h.chat.entries.map(entry => entry.text)).toEqual(["draft it"]);
		// Its turn ends, and nothing runs it again.
		h.emit("assistant.message_delta", { messageId: "m2", deltaContent: "Drafted." });
		h.emit("assistant.message", { messageId: "m2" });
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		await Bun.sleep(20);
		expect(h.given).toHaveLength(2);
		expect(h.chat.entries.map(entry => [entry.author.kind, entry.text])).toEqual([
			["member", "draft it"],
			["agent", "Drafted."],
		]);
	});
}

for (
	let [how, cut, words] of [
		[
			"closed for good",
			() => new PlannerLinkClosedError(),
			"This session's machine disconnected during this reply.",
		],
		[
			"kept for its client",
			() => new PlannerDisconnectedError(),
			"This session's machine disconnected during this reply. Its open questions are kept.",
		],
	] as const
) {
	test(`a reply nobody's message asked for, cut off as its machine's link was ${how}, says so without offering anyone a Retry`, async () => {
		let h = recording();
		void Chat.instruct(h.context, "ana", "Apply the comment.", "Comment accepted.");
		await until(() => h.prompts.length > 0);
		h.emitPart({ type: "error", error: cut() });
		h.emit("session.idle");
		await until(() => !h.chat.busy);
		let notice = h.chat.entries.at(-1)!;
		expect(notice.turnFailure).toEqual({ kind: "dropped" });
		expect(notice.text).toBe(words);
	});
}

test("a Retry whose machine goes again while its account is checked starts nothing, and the cut-off reply stays", async () => {
	let h = recording();
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length > 0);
	h.emit("assistant.message_delta", { messageId: "m1", deltaContent: "Partial draft." });
	h.emit("assistant.message", { messageId: "m1" });
	await until(() => h.chat.entries.some(entry => entry.text === "Partial draft."));
	h.emitPart({ type: "error", error: new PlannerDisconnectedError() });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	let before = [...h.chat.entries];

	// The Planner is attached as the Retry is asked, and its machine drops while the account is read.
	let attached = true;
	h.context.plannerNotAttached = async () =>
		attached ? undefined : {
			reason: "reconnecting",
			message: "This session's machine is reconnecting, so this message wasn't sent.",
		};
	h.context.aiAccount = async () => {
		attached = false;
		return undefined;
	};
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	expect(frames).toEqual([
		expect.objectContaining({ kind: "session:error", code: "planner-not-attached" }),
	]);
	expect(h.chat.entries).toEqual(before);
	expect(h.chat.busy).toBe(false);
	expect(h.given).toHaveLength(1);
});

test("only the sender may retry, only the latest failure, and nothing changes when it is refused", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = [...h.chat.entries];

	let theirs: Frame[] = [];
	await Chat.retry(h.context, speaking("bo"), retrying(ask.requestId));
	await Chat.retry(h.context, speaking("bo", theirs), retrying(ask.requestId));
	expect(theirs).toEqual([expect.objectContaining({ kind: "session:error" })]);
	expect(String(theirs[0]!.message)).toContain("only the person who sent the message");

	let unknown: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", unknown), retrying("nothing"));
	expect(unknown).toEqual([expect.objectContaining({ kind: "session:error" })]);
	expect(h.chat.entries).toEqual(before);
	expect(h.chat.busy).toBe(false);
	expect(h.given).toHaveLength(1);
});

test("a Retry that will be refused asks for no machine, so it neither ends a stalled document's stall nor starts a runner; the sender's does", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = [...h.chat.entries];
	let asked: Array<string | undefined> = [];
	h.context.plannerStarting = async by => void asked.push(by);

	let theirs: Frame[] = [];
	await Chat.retry(h.context, speaking("bo", theirs), retrying(ask.requestId));
	expect(theirs).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "only the person who sent the message can retry its reply",
		}),
	]);
	let unknown: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", unknown), retrying("nothing"));
	expect(unknown).toEqual([expect.objectContaining({ kind: "session:error" })]);
	expect(asked).toEqual([]);
	expect(h.chat.entries).toEqual(before);

	let own: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", own), retrying(ask.requestId));
	expect(asked).toEqual(["U_ana"]);
	expect(own).toEqual([expect.objectContaining({ kind: "chat:retry", message: ask.requestId })]);
});

test("a Retry of a reply that failed before a restart asks for no machine, as it is refused", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let next = await reopened(h);
	let asked: Array<string | undefined> = [];
	next.context.plannerStarting = async by => void asked.push(by);
	let frames: Frame[] = [];
	await Chat.retry(next.context, speaking("ana", frames), retrying(ask.requestId));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message:
				"Chopin restarted since this reply failed, so it can't be retried. Send the message again.",
		}),
	]);
	expect(asked).toEqual([]);
});

test("a sender's Retry is checked again once its machine was asked for: a reply that ran meanwhile leaves it nothing to run", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let held = Promise.withResolvers<void>();
	let asks = 0;
	h.context.plannerStarting = async () => {
		if (asks++ === 0) await held.promise;
	};
	let frames: Frame[] = [];
	let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	await until(() => asks === 1);
	// Another message to the Planner is answered while the Retry's machine is still being asked for.
	await Chat.send(h.context, speaking("ana"), member("@chopin start over"));
	await until(() => h.given.length === 2);
	h.emit("assistant.message_delta", { messageId: "m9", deltaContent: "Starting over." });
	h.emit("assistant.message", { messageId: "m9" });
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	held.resolve();
	await retried;
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message: "that reply did not fail, or another has run since",
		}),
	]);
	expect(h.given).toHaveLength(2);
});

test("only the account that sent the message may retry it, whatever login another account has now", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = [...h.chat.entries];
	// Another account that holds the sender's login now, as after a rename on GitHub.
	let other: Frame[] = [];
	await Chat.retry(
		h.context,
		{
			data: { handle: "ana", principalId: "U_someone_else" },
			send: (raw: string) => other.push(JSON.parse(raw) as Frame),
		} as unknown as Socket,
		retrying(ask.requestId),
	);
	expect(other).toEqual([expect.objectContaining({ kind: "session:error" })]);
	expect(String(other[0]!.message)).toContain("only the person who sent the message");
	expect(h.chat.entries).toEqual(before);
	expect(h.given).toHaveLength(1);
	// The account that sent it may, and the sender is never shown in Chat.
	let own: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", own), retrying(ask.requestId));
	expect(own).toEqual([expect.objectContaining({ kind: "chat:retry", message: ask.requestId })]);
	expect(JSON.stringify(h.chat.entries.map(Chat.publicEntry))).not.toContain("U_ana");
});

test("a reply that failed before a restart can't be retried after it, as nothing kept says which account sent it, and says to send it again", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let next = await reopened(h);
	let before = [...next.chat.entries];
	let frames: Frame[] = [];
	await Chat.retry(next.context, speaking("ana", frames), retrying(ask.requestId));
	expect(frames).toEqual([
		expect.objectContaining({
			kind: "session:error",
			message:
				"Chopin restarted since this reply failed, so it can't be retried. Send the message again.",
		}),
	]);
	expect(next.chat.entries).toEqual(before);
	expect(next.chat.busy).toBe(false);
});

test("the account that sent a message may retry it after it changes its login", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let renamed: Frame[] = [];
	await Chat.retry(
		h.context,
		{
			data: { handle: "ana-renamed", principalId: "U_ana" },
			send: (raw: string) => renamed.push(JSON.parse(raw) as Frame),
		} as unknown as Socket,
		retrying(ask.requestId),
	);
	expect(renamed).toEqual([
		expect.objectContaining({ kind: "chat:retry", message: ask.requestId }),
	]);
});

test("the account whose turn the process before handed over may retry it once this process had to end it", async () => {
	let h = harness();
	let entry: Wire.Entry = {
		id: "message",
		text: "@chopin draft it",
		ts: 0,
		author: { kind: "member", handle: "ana" },
		to: "planner",
	};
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
				entries: [],
				guard: guard([entry], []),
				request: { entryId: entry.id, userId: "U_ana" },
			},
		},
	});
	Object.assign(h.chat, Chat.restore([entry], false, [], "", { handed }));
	let done = Chat.adopt(h.context);
	handed.end("unnamed");
	await done;
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: entry.id });
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(entry.id));
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: entry.id })]);
});

test("a Retry whose machine goes while its row is saved takes nothing out, starts nothing, and says why", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = h.chat.entries.map(entry => entry.id);
	let attached = true;
	h.context.plannerNotAttached = async () =>
		attached ? undefined : {
			reason: "offline",
			message: "This session's machine is offline, so this message wasn't sent.",
		};
	let held = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let put = h.line.put.bind(h.line);
	h.line.put = async (...args) => {
		held.resolve();
		await release.promise;
		await put(...args);
	};
	let frames: Frame[] = [];
	let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	await held.promise;
	attached = false;
	release.resolve();
	await retried;
	expect(frames).toEqual([
		expect.objectContaining({ kind: "session:error", code: "planner-not-attached" }),
	]);
	expect(h.chat.entries.map(entry => entry.id)).toEqual(before);
	expect(h.chat.busy).toBe(false);
	expect(h.given).toHaveLength(1);
});

test("a message that waited in line, its own reply failed, is retried by the account that sent it", async () => {
	let h = recording();
	// Its harness takes no message mid-run, as a remote client without `steer-turn`.
	h.context.steers = () => false;
	await Chat.send(h.context, speaking("bo"), member("@chopin first"));
	await until(() => h.given.length === 1);
	// Sent while that reply runs, it waits in line.
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.chat.queue.length === 1);
	h.emit("assistant.message_delta", { messageId: "m1", deltaContent: "First done." });
	h.emit("assistant.message", { messageId: "m1" });
	h.emit("session.idle");
	// Its own turn starts from the line, and fails.
	await until(() => h.given.length === 2);
	h.emit("session.error", { message: "503" });
	await until(() => !h.chat.busy && h.chat.entries.at(-1)?.turnFailure !== undefined);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: ask.requestId });
	let frames: Frame[] = [];
	await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:retry", message: ask.requestId })]);
});

for (let what of ["the Planner check fails", "this process starts to stop"] as const) {
	test(`a Retry whose ${what} while its row is saved takes nothing out, starts nothing, and leaves Chat free`, async () => {
		let h = recording();
		let ask = await failedTurn(h, "draft it", "503");
		let before = h.chat.entries.map(entry => entry.id);
		let held = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let put = h.line.put.bind(h.line);
		h.line.put = async (...args) => {
			held.resolve();
			await release.promise;
			await put(...args);
		};
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			let frames: Frame[] = [];
			let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
			await held.promise;
			if (what === "the Planner check fails") {
				h.context.plannerNotAttached = async () => {
					throw new Error("the attachments could not be read");
				};
			} else Chat.holdStarts();
			release.resolve();
			await retried;
			// A process that stops says nothing: the browser may ask the next one.
			expect(frames).toEqual(
				what === "the Planner check fails"
					? [expect.objectContaining({ kind: "session:error" })]
					: [],
			);
			expect(h.chat.entries.map(entry => entry.id)).toEqual(before);
			expect(h.chat.busy).toBe(false);
			expect(h.given).toHaveLength(1);
		} finally {
			Chat.holdStarts(false);
			logged.mockRestore();
		}
	});
}

test("a turn that runs into no Planner as it starts, its machine's link gone, ends as dropped, as one its link closed under does", async () => {
	let h = harness();
	// What the remote harness answers once its machine's link is gone (`attachedTarget`), as when a
	// Retry is let in just before its machine goes.
	h.context.openPlannerSession = async () => ({
		ok: false,
		error: {
			kind: "Unavailable",
			cause: new PlannerLinkClosedError("No machine is connected to this document."),
		},
	});
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.chat.entries.at(-1)?.turnFailure !== undefined);
	expect(h.chat.entries.at(-1)?.turnFailure).toEqual({ kind: "dropped", request: ask.requestId });
});

test("a Retry whose process starts to stop as the transcript is saved starts no turn there, and the next process picks its message up", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let held = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let persist = h.context.persist;
	let first = true;
	h.context.persist = async (...args) => {
		if (first) {
			first = false;
			held.resolve();
			await release.promise;
		}
		await persist(...args);
	};
	let frames: Frame[] = [];
	try {
		let retried = Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		await held.promise;
		Chat.holdStarts();
		release.resolve();
		await retried;
		// Nothing is said, and nothing starts here.
		expect(frames).toEqual([]);
		expect(h.chat.busy).toBe(false);
		expect(h.given).toHaveLength(1);
	} finally {
		Chat.holdStarts(false);
	}
	// The next process finds the message as one cut off as it ran.
	let next = await reopened(h);
	expect(next.chat.entries.map(entry => entry.text)).toContain("draft it");
	expect(
		next.chat.queue.map(item => item.entry).concat(
			next.chat.entries.flatMap(entry => entry.turnFailure?.request ?? []),
		),
	).toContain(ask.requestId);
});

test("a failed reply is told to be its sender's to retry on that account's own browsers alone, as it fails and as a browser arrives, never naming the account", async () => {
	let h = recording();
	let told: Array<[string, Wire.Yours]> = [];
	h.context.tellAccount = (principalId, frame) => told.push([principalId, frame]);
	let ask = await failedTurn(h, "draft it", "503");
	expect(told).toEqual([[
		"U_ana",
		expect.objectContaining({ kind: "chat:yours", requests: [ask.requestId] }),
	]]);
	let arrived = (principalId: string) => {
		let frames: Frame[] = [];
		Chat.greet(h.chat, {
			data: { handle: "ana", principalId },
			send: (raw: string) => frames.push(JSON.parse(raw) as Frame),
		} as unknown as Socket);
		return frames.find(frame => frame.kind === "chat:history")!;
	};
	expect(arrived("U_ana")).toMatchObject({ yours: [ask.requestId] });
	// Another account, under the same login, is told none, and no browser is told an account.
	expect(arrived("U_someone_else")).toMatchObject({ yours: [] });
	expect(JSON.stringify(arrived("U_someone_else"))).not.toContain("U_ana");
});

test("a Retry whose running row can't be saved takes nothing out and starts nothing, so a process that stops leaves the failed reply to retry", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = h.chat.entries.map(entry => entry.id);
	h.line.put = async () => {
		throw new Error("the line can't be written");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let frames: Frame[] = [];
		await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		expect(frames).toEqual([
			expect.objectContaining({ kind: "session:error", message: "could not retry the reply" }),
		]);
		expect(h.chat.entries.map(entry => entry.id)).toEqual(before);
		expect(h.chat.busy).toBe(false);
		expect(h.given).toHaveLength(1);
	} finally {
		logged.mockRestore();
	}
});

test("who sent a failed reply's message is kept as this process closes its document's room and opens it again, as an idle one is", async () => {
	let { plan, backend, server, channel } = await openPlan();
	let ask: Wire.Entry = {
		id: crypto.randomUUID(),
		author: { kind: "member", handle: "ana" },
		text: "draft it",
		ts: 1,
		to: "planner",
	};
	plan.chat.entries = [
		ask,
		{
			id: crypto.randomUUID(),
			author: { kind: "system" },
			text: "503",
			ts: 2,
			turnFailure: { kind: "error", request: ask.id },
		},
	];
	// Its turn started in this process, so it knows who sent it.
	plan.chat.senders!.set(ask.id, "U_ana");
	await PlanService.persist(plan);
	await PlanService.close(plan);
	let opened = await PlanService.open(channel.id, backend, server);
	try {
		let ana = { data: { handle: "ana", principalId: "U_ana" } } as unknown as Socket;
		let other = { data: { handle: "ana", principalId: "U_someone_else" } } as unknown as Socket;
		expect(Chat.yoursOf(opened.chat, ana)).toEqual([ask.id]);
		expect(Chat.yoursOf(opened.chat, other)).toEqual([]);
	} finally {
		await PlanService.close(opened);
	}
});

test("a sender already watching a turn the process before handed over is told it is theirs to retry when it ends here", async () => {
	let h = harness();
	let entry: Wire.Entry = {
		id: "message",
		text: "@chopin draft it",
		ts: 0,
		author: { kind: "member", handle: "ana" },
		to: "planner",
	};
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
				entries: [],
				guard: guard([entry], []),
				request: { entryId: entry.id, userId: "U_ana" },
			},
		},
	});
	Object.assign(h.chat, Chat.restore([entry], false, [], "", { handed }));
	let told: Array<[string, Wire.Yours]> = [];
	h.context.tellAccount = (principalId, frame) => told.push([principalId, frame]);
	let done = Chat.adopt(h.context);
	handed.end("unnamed");
	await done;
	expect(told).toEqual([[
		"U_ana",
		expect.objectContaining({ kind: "chat:yours", requests: [entry.id] }),
	]]);
});

test("after a restart, who may retry is the sender of the failed reply's own message, read from that message's row, never another's waiting in line", () => {
	let row = (entryId: string, userId: string, handle: string, at: number) => ({
		channelId: "room",
		thread: "",
		entryId,
		userId,
		handle,
		createdAt: new Date(at),
	});
	let chat = Chat.restore(
		[
			{
				id: "waiting",
				author: { kind: "member", handle: "bo" },
				text: "@chopin and this",
				ts: 1,
				to: "planner",
				queued: { rev: 1, position: 1 },
			},
			{
				id: "asked",
				author: { kind: "member", handle: "ana" },
				text: "@chopin draft it",
				ts: 2,
				to: "planner",
			},
			{
				id: "notice",
				author: { kind: "system" },
				text: Chat.RESTART_INTERRUPTED,
				ts: 3,
				turnFailure: { kind: "error", request: "asked" },
			},
		],
		false,
		// bo's row was written first, as his message waited in line before ana's Retry kept hers.
		[row("waiting", "U_bo", "bo", 1_000), row("asked", "U_ana", "ana", 2_000)],
	);
	expect(Chat.yoursOf(chat, speaking("ana"))).toEqual(["asked"]);
	expect(Chat.yoursOf(chat, speaking("bo"))).toEqual([]);
});

test("a Retry whose transcript can't be saved puts the failed reply back as it was, and starts nothing", async () => {
	let h = recording();
	let ask = await failedTurn(h, "draft it", "503");
	let before = h.chat.entries.map(entry => entry.id);
	h.context.persist = async () => {
		throw new Error("the transcript can't be written");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let frames: Frame[] = [];
		await Chat.retry(h.context, speaking("ana", frames), retrying(ask.requestId));
		expect(frames).toEqual([
			expect.objectContaining({ kind: "session:error", message: "could not retry the reply" }),
		]);
		expect(h.chat.entries.map(entry => entry.id)).toEqual(before);
		expect(h.chat.busy).toBe(false);
		expect(h.given).toHaveLength(1);
	} finally {
		logged.mockRestore();
	}
});

test("a reply that fails on its own as the process starts to stop keeps no row, so the next process offers no Retry for it", async () => {
	let h = recording();
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length > 0);
	// Not a cut: the model fails while the process holds starts, as it begins to stop.
	Chat.holdStarts();
	try {
		h.emit("session.error", { message: "503 Service Unavailable" });
		await until(() => !h.chat.busy);
		await h.chat.running;
	} finally {
		Chat.holdStarts(false);
	}
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBe(ask.requestId);
	expect((await h.line.list("room")).map(row => row.entryId)).toEqual([]);
	let next = await reopened(h);
	expect(Chat.yoursOf(next.chat, speaking("ana"))).toEqual([]);
});

test("who sent each message is kept for the 5,000 documents used last: one used again is kept, and the one used longest ago goes", () => {
	let ids = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());
	let kept = crypto.randomUUID();
	Chat.sendersOf(kept).set("message", "U_ana");
	for (let id of ids(4_999)) Chat.sendersOf(id);
	// Used again: it is the newest now.
	Chat.sendersOf(kept);
	for (let id of ids(4_999)) Chat.sendersOf(id);
	expect(Chat.sendersOf(kept).get("message")).toBe("U_ana");
	for (let id of ids(5_000)) Chat.sendersOf(id);
	expect(Chat.sendersOf(kept).get("message")).toBeUndefined();
});

test("the failed attempt is what the agent wrote between the message and its failure; what members said stays", () => {
	let ask: Wire.Entry = {
		id: "ask",
		author: { kind: "member", handle: "Ana" },
		text: "plan it",
		ts: 1,
		to: "planner",
	};
	let entries: Wire.Entry[] = [
		{ id: "earlier", author: { kind: "agent" }, text: "Earlier reply.", ts: 0 },
		ask,
		{ id: "partial", author: { kind: "agent" }, text: "Partial.", ts: 2 },
		{ id: "room", author: { kind: "member", handle: "bo" }, text: "fyi", ts: 2 },
		{ id: "tools", author: { kind: "agent" }, text: "", ts: 2, tools: [] },
		{
			id: "failure",
			author: { kind: "system" },
			text: "503",
			ts: 3,
			turnFailure: { kind: "error", request: "ask" },
		},
		{ id: "after", author: { kind: "member", handle: "bo" }, text: "oh no", ts: 4 },
	];
	expect(retryTarget(entries, "ask")).toMatchObject({
		request: { id: "ask" },
		removed: ["partial", "tools", "failure"],
	});
	// A later Planner turn, or a failure asking again cannot help, has nothing to retry.
	expect(retryTarget([...entries, { ...ask, id: "next" }], "ask")).toHaveProperty("refusal");
	expect(
		retryTarget(
			entries.map(entry =>
				entry.id === "failure"
					? { ...entry, turnFailure: { kind: "refused", request: "ask" } }
					: entry
			),
			"ask",
		),
	).toHaveProperty("refusal");
	// A message that was not to the Planner, or a failure that names another message.
	expect(retryTarget(entries, "room")).toHaveProperty("refusal");
	expect(retryTarget(entries, "earlier")).toHaveProperty("refusal");
});
