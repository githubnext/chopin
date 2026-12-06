/**
 * A message, or its sender's Retry, accepted and saved as running, whose turn has not yet started
 * on the Planner, at exactly that instant: the server stops as a deploy stops it and starts again,
 * the server is killed and starts again, or the machine's connector drops. Whichever, it ends one
 * of two ways, never a third: its failure stands, refused "Chopin restarted since…" afterwards, or
 * it waits, or says "A restart interrupted this reply…", and its sender's Retry runs it once. At
 * most one turn runs for it, and Chat ends free, with nothing left marked running and no row left.
 */
import { afterEach, expect, test } from "bun:test";
import { refusal } from "@chopin/protocol/reasons";

import * as Chat from "./service";
import { harness, installJobCleanup, member, until } from "./job.test-fixtures";
import { queueRows } from "./job-harness.test-fixtures";
import { PlannerLinkClosedError } from "../harness/remote/link";

import type { Chat as Wire, Request } from "@chopin/protocol";
import type { Socket } from "../wire";

/** Each held start, let go on every exit, so a failed check never leaves a turn waiting on it. */
let held: Array<() => void> = [];
afterEach(() => {
	for (let release of held.splice(0)) release();
	Chat.holdStarts(false);
});
installJobCleanup();

type Frame = { kind: string; [key: string]: unknown };
type Harness = ReturnType<typeof recorded>;

function speaking(handle: string, frames: Frame[] = []): Socket {
	return {
		data: { handle, principalId: `U_${handle}` },
		send: (raw: string) => frames.push(JSON.parse(raw) as Frame),
	} as unknown as Socket;
}

function retrying(message: string): Request<Wire.Retry> {
	return { kind: "chat:retry", rid: crypto.randomUUID(), ts: 0, message };
}

/** A Chat whose saves keep a copy of its transcript as saved (`saved`), as storage would. */
function recorded(h = harness()) {
	let saved: Wire.Entry[] = [];
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	return Object.assign(h, { saved: () => saved });
}

/**
 * Holds the next turn's start on the Planner (`openPlannerSession`): `reached` once a turn asks for
 * it, after its message or Retry was accepted and saved as running, and `release` lets it go on:
 * opened as usual, or refused as a machine whose link closed refuses it (`gone`).
 */
function holdLaunch(h: Harness) {
	let open = h.context.openPlannerSession!;
	let reached = Promise.withResolvers<void>();
	let gate = Promise.withResolvers<boolean>();
	// Let go on every exit, refused as a closed link refuses it, unless the test lets it go first.
	held.push(() => gate.resolve(true));
	h.context.openPlannerSession = async (...args) => {
		h.context.openPlannerSession = open;
		reached.resolve();
		if (await gate.promise) {
			return {
				ok: false as const,
				error: { kind: "Unavailable" as const, cause: new PlannerLinkClosedError() },
			};
		}
		return await open(...args);
	};
	return { reached: reached.promise, release: (gone = false) => gate.resolve(gone) };
}

/** A reply to @ana's message that failed, its Retry offered to her. */
async function failedReply(h: Harness): Promise<string> {
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	h.emit("session.error", { message: "503 Service Unavailable" });
	await until(() => !h.chat.busy);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBe(ask.requestId);
	return ask.requestId;
}

/**
 * Accepts `what` (@ana's new message, or her Retry of a failed reply) up to the instant its turn
 * would start on the Planner, and holds it there. Answers the message's id, the turns that ran
 * before it, and the held start.
 */
async function accepted(
	h: Harness,
	what: "message" | "retry",
	options: { rowless?: boolean } = {},
) {
	let message = what === "retry" ? await failedReply(h) : undefined;
	let before = h.prompts.length;
	let launch = holdLaunch(h);
	let frames: Frame[] = [];
	if (message === undefined) {
		let ask = member("@chopin write the plan");
		message = ask.requestId;
		await Chat.send(h.context, speaking("ana", frames), ask);
	} else {
		await Chat.retry(h.context, speaking("ana", frames), retrying(message));
	}
	await Promise.race([
		launch.reached,
		Bun.sleep(2_000).then(() => {
			throw new Error(`the ${what}'s turn never asked to start on the Planner`);
		}),
	]);
	// Accepted, and saved as running with its row, but not yet started on the Planner.
	expect(frames).toEqual([
		expect.objectContaining({ kind: what === "retry" ? "chat:retry" : "chat:send" }),
	]);
	expect(h.prompts).toHaveLength(before);
	expect(h.saved().find(entry => entry.id === message)).toHaveProperty("turnRunning");
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual(
		options.rowless ? [] : [message],
	);
	return { message, before, launch };
}

/**
 * The next process: what was saved, and the line's rows, with nothing of this process's memory,
 * opened and its line started as `resumeLine` starts it.
 */
async function nextProcess(h: Harness) {
	let line = queueRows();
	for (let row of h.line.rows.values()) await line.put(undefined, structuredClone(row));
	let next = recorded(harness(true, line));
	let restored = Chat.restore(structuredClone(h.saved()), false, await line.list("room"));
	Object.assign(next.chat, {
		entries: restored.entries,
		queue: restored.queue,
		...(restored.staleRows ? { staleRows: restored.staleRows } : {}),
		...(restored.senders ? { senders: restored.senders } : {}),
	});
	Chat.resume(next.context);
	return next;
}

/** A turn's reply, then its end, on `h`'s Planner. */
async function answer(h: Harness): Promise<void> {
	h.emit("assistant.message_delta", {
		messageId: `reply-${h.prompts.length}`,
		deltaContent: "Done.",
	});
	h.emit("session.idle");
	await until(() => !h.chat.busy);
}

/**
 * What every case ends with, once whatever runs has run: one of C-33's two outcomes for `message`,
 * at most one turn for it, Chat free, nothing marked running and no row left. Answers which: it
 * waited and ran once by itself (`waited`), its sender's Retry ran it once (`retried`), or its
 * failure stands, the Retry refused as from before a restart (`stands`).
 */
async function endsOneOfTwoWays(
	h: Harness,
	message: string,
	turnsBefore: number,
): Promise<"waited" | "retried" | "stands"> {
	let failed = () => h.chat.entries.at(-1)?.turnFailure?.request === message;
	// Until its turn starts again, or it stands failed, with nothing busy or waiting.
	await until(() =>
		h.prompts.length > turnsBefore || (failed() && !h.chat.busy && h.chat.queue.length === 0)
	);
	let frames: Frame[] = [];
	let outcome: "waited" | "retried" | "stands";
	if (h.prompts.length > turnsBefore) {
		// It waited, and ran once by itself.
		outcome = "waited";
	} else {
		// It says why it stopped; its sender's Retry runs it once, or is refused as from before a
		// restart.
		await Chat.retry(h.context, speaking("ana", frames), retrying(message));
		let reply = frames.at(-1);
		if (reply?.kind === "chat:retry") {
			await until(() => h.prompts.length > turnsBefore);
			outcome = "retried";
		} else {
			expect(reply).toMatchObject({
				kind: "session:error",
				message:
					"Chopin restarted since this reply failed, so it can't be retried. Send the message again.",
			});
			outcome = "stands";
		}
	}
	if (outcome !== "stands") await answer(h);
	// Settled: nothing runs, starts or waits that could start it again.
	await until(() => !h.chat.busy && !h.chat.starting && h.chat.queue.length === 0);
	expect(h.prompts).toHaveLength(turnsBefore + (outcome === "stands" ? 0 : 1));
	// Nothing is left running or waiting, as this process has it and as the next would find it.
	let running = (entries: readonly Wire.Entry[]) => entries.some(entry => "turnRunning" in entry);
	let waiting = (entries: readonly Wire.Entry[]) =>
		entries.some(entry => entry.queued?.position !== undefined);
	expect(running(h.chat.entries)).toBe(false);
	expect(waiting(h.chat.entries)).toBe(false);
	// As this process last saved it, where it saved anything: a failure that stands, refused, saves
	// nothing, and the next process reads it again as this one did.
	if (h.saved().length) {
		expect(running(h.saved())).toBe(false);
		expect(waiting(h.saved())).toBe(false);
		expect(h.saved().at(-1)?.id).toBe(h.chat.entries.at(-1)?.id);
	}
	expect(h.line.rows.size).toBe(0);
	return outcome;
}

for (let what of ["message", "retry"] as const) {
	let named = what === "retry" ? "a Retry" : "a message";

	test(`${named} accepted, at the instant before its turn starts, as the server stops gracefully and starts again, waits and runs once in the next process`, async () => {
		let h = recorded();
		let { message, before, launch } = await accepted(h, what);
		// The server stops as a deploy stops it: nothing new starts, and the turn under way is cut.
		Chat.holdStarts();
		Chat.interrupt(h.chat, Chat.RESTART_INTERRUPTED);
		launch.release();
		await Chat.settled(h.chat);
		await until(() => !h.chat.busy);
		// Nothing of it ran on the Planner in the process that stopped.
		expect(h.prompts).toHaveLength(before);
		Chat.holdStarts(false);
		let next = await nextProcess(h);
		expect(await endsOneOfTwoWays(next, message, 0)).toBe("waited");
	});

	test(`${named} accepted, at the instant before its turn starts, as the server is killed and starts again, waits and runs once in the next process`, async () => {
		let h = recorded();
		let { message, launch } = await accepted(h, what);
		// Killed: nothing of its own runs; the next process opens what it last saved.
		let next = await nextProcess(h);
		expect(await endsOneOfTwoWays(next, message, 0)).toBe("waited");
		// The killed process's own turn never reaches its Planner.
		launch.release(true);
	});

	test(`${named} accepted, at the instant before its turn starts, as the machine's connector drops, ends dropped, and its sender's Retry runs it once the machine is back`, async () => {
		let h = recorded();
		let { message, before, launch } = await accepted(h, what);
		h.context.plannerNotAttached = async () => refusal("offline");
		launch.release(true);
		await until(() => !h.chat.busy);
		expect(h.prompts).toHaveLength(before);
		expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "dropped", request: message });
		// While the machine is away its sender's Retry is refused, and nothing changes: its
		// transcript, what is saved, and the line's rows.
		let unchanged = {
			entries: structuredClone(h.chat.entries),
			saved: structuredClone(h.saved()),
			rows: structuredClone([...h.line.rows.values()]),
		};
		let frames: Frame[] = [];
		await Chat.retry(h.context, speaking("ana", frames), retrying(message));
		expect(frames).toEqual([
			expect.objectContaining({
				kind: "session:error",
				code: "planner-not-attached",
				reason: "offline",
			}),
		]);
		expect({
			entries: h.chat.entries,
			saved: h.saved(),
			rows: [...h.line.rows.values()],
		}).toEqual(unchanged);
		// The machine comes back.
		h.context.plannerNotAttached = undefined;
		expect(await endsOneOfTwoWays(h, message, before)).toBe("retried");
	});
}

test("a message whose running row can't be kept, killed at the instant before its turn starts, isn't left unanswered with nothing to say so", async () => {
	let h = recorded();
	// The line's store refuses the message's row, each time it is asked.
	let put = h.line.put;
	h.line.put = async () => {
		throw new Error("the row can't be written now");
	};
	let { message } = await accepted(h, "message", { rowless: true });
	// Killed there: the next process opens what was last saved.
	h.line.put = put;
	let next = await nextProcess(h);
	expect(next.chat.entries.at(-1)).toMatchObject({
		text: Chat.RESTART_INTERRUPTED,
		turnFailure: { request: message },
	});
	expect(await endsOneOfTwoWays(next, message, 0)).toBe("stands");
});

test("a message whose running row can't be kept as it is sent has it written as its turn starts, once the store takes it again", async () => {
	let h = recorded();
	// The line's store refuses the message's row once, as it is sent, then takes it again.
	let put = h.line.put.bind(h.line);
	let puts = 0;
	h.line.put = async (...args) => {
		if (++puts === 1) throw new Error("the row can't be written now");
		return await put(...args);
	};
	let ask = member("@chopin draft it");
	await Chat.send(h.context, speaking("ana"), ask);
	await until(() => h.prompts.length === 1);
	expect(puts).toBe(2);
	expect([...h.line.rows.values()].map(row => row.entryId)).toEqual([ask.requestId]);
});

test("a person's MCP instruction whose running row can't be kept, killed at the instant before its turn starts, isn't left unanswered with nothing to say so", async () => {
	let h = recorded();
	let put = h.line.put;
	h.line.put = async () => {
		throw new Error("the row can't be written now");
	};
	let launch = holdLaunch(h);
	expect(await Chat.invoke(h.context, { id: "U_ana", login: "ana" }, "@chopin write the plan"))
		.toBeUndefined();
	await launch.reached;
	let message = h.chat.entries.at(-1)!.id;
	expect(h.saved().find(entry => entry.id === message)).toHaveProperty("turnRunning");
	h.line.put = put;
	let next = await nextProcess(h);
	// The next process says its reply was cut off; an MCP caller asks again, as Retry is the page's.
	expect(next.chat.entries.at(-1)).toMatchObject({
		text: Chat.RESTART_INTERRUPTED,
		turnFailure: { request: message },
	});
	await until(() => !next.chat.busy && next.chat.queue.length === 0);
	expect(next.prompts).toEqual([]);
	expect(next.chat.entries.some(entry => "turnRunning" in entry)).toBe(false);
	expect(next.line.rows.size).toBe(0);
});

test("a message given to a turn that ends before it could take it, which then starts a turn of its own whose row can't be kept, killed before that turn starts, isn't left unanswered with nothing to say so", async () => {
	let h = recorded();
	// The first turn's first model call waits, so a message sent meanwhile is given to it then.
	let calling = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		h.context.openPlannerSession = open;
		let opened = await open(...args);
		if (!opened.ok) return opened;
		let { stream } = opened.value;
		return {
			ok: true,
			value: {
				...opened.value,
				async stream(..._call: Parameters<typeof stream>) {
					await calling.promise;
					throw new Error("503 Service Unavailable");
				},
			},
		};
	};
	await Chat.send(h.context, speaking("ana"), member("@chopin draft it"));
	await until(() => h.chat.steering !== undefined);
	let ask = member("@chopin keep it short");
	let frames: Frame[] = [];
	await Chat.send(h.context, speaking("ana", frames), ask);
	expect(frames).toEqual([expect.objectContaining({ kind: "chat:send", id: ask.requestId })]);
	expect(h.chat.queue).toEqual([]);
	// Its own turn's row can't be kept; the first turn fails before its first model call, so the
	// message starts a turn of its own, held at its start. (It goes through the line here, which marks
	// it as it starts; `markRunning`'s own start, for a Chat already free, isn't reached by a test.)
	let put = h.line.put;
	h.line.put = async () => {
		throw new Error("the row can't be written now");
	};
	let launch = holdLaunch(h);
	calling.resolve();
	await launch.reached;
	expect([...h.line.rows.values()].map(row => row.entryId)).not.toContain(ask.requestId);
	expect(h.saved().find(entry => entry.id === ask.requestId)).toHaveProperty("turnRunning");
	h.line.put = put;
	let next = await nextProcess(h);
	expect(await endsOneOfTwoWays(next, ask.requestId, 0)).toBe("stands");
});
