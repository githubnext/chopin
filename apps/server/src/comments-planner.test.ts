/**
 * Sending a comment to the Planner.
 *
 * What matters: the note is durable and the room has it before any turn is
 * asked for; a turn that is running refuses before anything is saved (nothing is
 * held for the next one); the Planner may only speak in the thread its turn was
 * sent; and when it forgets to, its last word in Chat is posted there for it.
 */

import { afterEach, describe, expect, it } from "bun:test";

import { documentTools } from "./agent/tools";
import { authenticatedMemory } from "./chat/job-authenticated-memory.test-fixtures";
import { createRootChat } from "./chat/root";
import { OwnerRecheckFailed } from "./harness/turn-errors";
import * as Chat from "./chat/service";
import * as Comments from "./comments/service";
import { decideReplying } from "./conversation-plan/decisions.test-fixtures";
import * as Service from "./plan/service";
import * as room from "./plan/room";
import { openPlan } from "./testing/plan";
import { rooted } from "./testing/rooted";
import * as Wire from "./wire";
import { testLease } from "./storage/contract-support";

import type { Config } from "./config";
import type { Plan } from "./plan/service";
import type { Socket } from "./wire";

const SOURCE = `# Title

The renderer caches tiles for 60 seconds.

The second paragraph.
`;

const QUOTE = "caches tiles for 60 seconds";

type Sent = { kind: string; [key: string]: unknown };

let opens: Plan[] = [];
let cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) await cleanup();
	for (let plan of opens) await Service.close(plan);
	opens = [];
});

/** One turn the Planner was asked for, held open until the test lets it end. */
type Turn = {
	prompt: string;
	/** Ends the turn after the Planner says `parts`. */
	finish(parts?: unknown[]): void;
	/** Fails the turn as a model's error would. */
	fail(error: Error): void;
};

/**
 * A room whose Planner takes each turn on a session the test holds open. With `busy`, a turn is
 * already running, so a note sent to Chopin is refused.
 */
async function opened(options: { agent?: boolean; busy?: boolean } = {}) {
	let fixture = await openPlan(SOURCE);
	let { broadcasts, plan, server } = fixture;
	opens.push(plan);
	let turns: Turn[] = [];
	let context = await roomFor(fixture, turns, options);
	plan.chat.busy = options.busy ?? false;
	return {
		broadcasts: broadcasts as Sent[],
		context,
		fixture,
		plan,
		server,
		storage: fixture.storage,
		turns,
		/** Settles once `count` turns have reached the model. */
		async started(count = 1) {
			for (let deadline = Date.now() + 2_000; turns.length < count; await Bun.sleep(2)) {
				if (Date.now() > deadline) throw new Error("the turn did not reach the model");
			}
		},
	};
}

/** A Chat for `fixture`'s plan whose Planner takes each turn on a session the test holds open. */
async function roomFor(
	fixture: Awaited<ReturnType<typeof openPlan>>,
	turns: Turn[],
	options: { agent?: boolean } = {},
): Promise<Chat.Room> {
	let { plan } = fixture;
	let identity = await authenticatedMemory(fixture);
	cleanups.push(async () => {
		for (let turn of turns) turn.finish();
		await plan.chat.running?.catch(() => {});
		identity.revokeAll();
	});
	return {
		...identity.context,
		config: { agent: options.agent ?? true } as Config,
		openPlannerSession: async () => ({
			ok: true,
			value: {
				async stream(prompt: string, signal: AbortSignal) {
					let gate = Promise.withResolvers<unknown[]>();
					turns.push({
						prompt,
						finish: (parts = []) => gate.resolve(parts),
						fail: error => gate.reject(error),
					});
					signal.addEventListener("abort", () => gate.resolve([]), { once: true });
					return {
						fullStream: (async function*() {
							yield* await gate.promise;
							yield { type: "finish" };
						})(),
					} as never;
				},
				async destroy() {},
			},
		}),
	};
}

function member(handle: string) {
	let replies: Sent[] = [];
	let relayed: Sent[] = [];
	let socket = {
		data: { handle, client: `client-${handle}`, room: "test" },
		send(raw: string) {
			replies.push(JSON.parse(raw) as Sent);
		},
		publish(_topic: string, raw: string) {
			relayed.push(JSON.parse(raw) as Sent);
		},
	} as unknown as Socket;
	return { relayed, replies, socket };
}

let rid = 0;
function ask<T extends object>(payload: T) {
	return { ts: 0, rid: `r${++rid}`, ...payload } as T & { ts: number; rid: string };
}

async function start(
	context: Chat.Room,
	who: ReturnType<typeof member>,
	text = "Rephrase this.",
	to: "planner" | null = "planner",
) {
	await Comments.start(
		context.plan,
		context.server,
		"test",
		who.socket,
		ask({
			kind: "comment:start" as const,
			blocks: [1],
			quote: QUOTE,
			offset: 0,
			length: QUOTE.length,
			text,
			...(to ? { to } : {}),
		}),
		to ? context : undefined,
	);
	return who.replies.findLast(frame => frame.kind === "comment:start");
}

async function reply(
	context: Chat.Room,
	who: ReturnType<typeof member>,
	id: string,
	text: string,
	to: "planner" | null = "planner",
) {
	await Comments.respond(
		context.plan,
		who.socket,
		ask({ kind: "comment:reply" as const, id, text, ...(to ? { to } : {}) }),
		to ? context : undefined,
	);
	return who.replies.findLast(frame => frame.kind === "comment:reply");
}

/** The thread a successful `comment:start` reply carries. */
function idOf(answered: Sent | undefined): string {
	let thread = answered?.thread as { id: string } | undefined;
	if (!thread) throw new Error(`no thread was started: ${JSON.stringify(answered)}`);
	return thread.id;
}

function working(broadcasts: Sent[]) {
	return broadcasts.filter(frame => frame.kind === "comment:working");
}

describe("sending a new comment to the Planner", () => {
	it("saves the note, tells the room, then starts a turn about the thread", async () => {
		let { broadcasts, context, plan, started, storage, turns } = await opened();
		let ana = member("ana");

		let answered = await start(context, ana);

		expect(answered).toMatchObject({ ok: true, planner: "running" });
		let thread = answered?.thread as { id: string; notes: unknown[] };
		expect(thread.notes[0]).toMatchObject({
			author: "member",
			handle: "ana",
			to: "planner",
			text: "Rephrase this.",
		});
		expect(ana.relayed[0]).toMatchObject({ kind: "comment:opened" });

		// Durable before the turn is asked for.
		let saved = await storage.collaboration.load(plan.id, new Date());
		expect(JSON.stringify(saved?.sidecar)).toContain("Rephrase this.");

		await started();
		expect(turns[0]?.prompt).toContain("Rephrase this.");
		expect(turns[0]?.prompt).toContain(`thread ${thread.id}`);
		expect(turns[0]?.prompt).toStartWith("@ana:");
		expect(plan.chat.acting).toBe(thread.id);
		expect(plan.chat.waiting).toEqual([]);

		let notice = plan.chat.entries.at(-1);
		expect(notice).toMatchObject({
			author: { kind: "system" },
			text: `Comment on “${QUOTE}” sent to chopin`,
			comment: { thread: thread.id, excerpt: QUOTE, note: "Rephrase this." },
		});
		expect(working(broadcasts)).toEqual([
			expect.objectContaining({ id: thread.id, working: true }),
		]);
	});

	it("never reads a mention out of the text: only the destination addresses the Planner", async () => {
		let { context, plan } = await opened();
		let ana = member("ana");

		let answered = await start(context, ana, "@chopin rephrase this", null);

		expect(answered).toMatchObject({ ok: true });
		expect(answered).not.toHaveProperty("planner");
		expect((answered!.thread as { notes: Array<{ to?: string }> }).notes[0]?.to)
			.toBeUndefined();
		expect(plan.chat.waiting).toHaveLength(0);
	});

	it("refuses before saving anything while a turn runs, and holds nothing for the next one", async () => {
		let { context, plan } = await opened({ busy: true });
		let ana = member("ana");

		let answered = await start(context, ana);

		expect(answered).toMatchObject({
			ok: false,
			reason: "busy",
			message: "chopin is working on something else. Try again when it has finished.",
		});
		expect(plan.threads.size).toBe(0);
		expect(plan.chat.waiting).toHaveLength(0);
		expect(plan.chat.entries).toEqual([]);
	});

	it("runs a note it accepted even when Chopin starts a turn of its own while the note is saved", async () => {
		let { broadcasts, context, started, storage, turns } = await opened();
		let ana = member("ana");
		// While the note is being saved, Chopin starts a turn nobody asked for, as a background job or
		// a follow-up does.
		let commit = storage.collaboration.commit.bind(storage.collaboration);
		let first = true;
		storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				void Chat.instruct(context, "chopin", "Tidy the plan.", "", {});
			}
			return await commit(...args);
		}) as typeof commit;

		let answered = await start(context, ana);

		expect(answered).toMatchObject({ ok: true, planner: "running" });
		let thread = idOf(answered);
		// The note's turn runs, before or after Chopin's own; nothing told the room it couldn't reply.
		await started(1);
		turns[0]!.finish();
		await started(2);
		expect(turns.map(turn => turn.prompt).some(prompt => prompt.includes("Rephrase this.")))
			.toBe(true);
		expect(working(broadcasts)).not.toContainEqual(
			expect.objectContaining({ id: thread, working: false, reason: "failed" }),
		);
	});

	it("shows nobody a turn while the note is held for its turn", async () => {
		let { context, started, storage } = await opened();
		let ana = member("ana");
		let kris = member("kris");
		let commit = storage.collaboration.commit.bind(storage.collaboration);
		let first = true;
		storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				// Someone opens the document while the note is held for and saved.
				Chat.greet(context.plan.chat, kris.socket);
			}
			return await commit(...args);
		}) as typeof commit;

		expect(await start(context, ana)).toMatchObject({ ok: true, planner: "running" });

		let history = kris.replies.find(frame => frame.kind === "chat:history");
		expect(history).toMatchObject({ busy: false });
		expect(history).not.toHaveProperty("turn");
		await started();
	});

	it("starts no turn for a held note once the process begins stopping, and says it couldn't reply", async () => {
		let { broadcasts, context, storage, turns } = await opened();
		let ana = member("ana");
		let commit = storage.collaboration.commit.bind(storage.collaboration);
		let first = true;
		storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				Chat.holdStarts();
			}
			return await commit(...args);
		}) as typeof commit;
		try {
			let answered = await start(context, ana);
			let thread = idOf(answered);
			await Bun.sleep(20);
			expect(turns).toHaveLength(0);
			expect(working(broadcasts)).toContainEqual(
				expect.objectContaining({ id: thread, working: false, reason: "failed" }),
			);
			expect(context.plan.chat.busy).toBe(false);
		} finally {
			Chat.holdStarts(false);
		}
	});

	it("holds nothing once the note can't be saved: a turn asked meanwhile still starts", async () => {
		let { broadcasts, context, plan, started, storage, turns } = await opened();
		let ana = member("ana");
		let commit = storage.collaboration.commit.bind(storage.collaboration);
		let first = true;
		storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				// Asked while the note is held for: it waits behind it.
				void Chat.instruct(context, "chopin", "Tidy the plan.", "", {});
				throw new Error("storage is down");
			}
			return await commit(...args);
		}) as typeof commit;

		await expect(start(context, ana)).rejects.toThrow();

		await started(1);
		expect(turns[0]?.prompt).toContain("Tidy the plan.");
		expect(plan.chat.waiting).toEqual([]);
		// The Chat was said to be free once the hold let go, before the waiting turn took it.
		expect(broadcasts.filter(frame => frame.kind === "chat:state").map(frame => frame.busy))
			.toEqual([false, true]);
	});

	it("refuses before saving anything when no remote Planner is attached", async () => {
		let { broadcasts, context, plan } = await opened({ busy: false });
		context.plannerNotAttached = async () => ({
			reason: "no-machine",
			message: "Attach a Planner to this document first.",
		});
		let ana = member("ana");

		let answered = await start(context, ana);
		expect(answered).toMatchObject({
			ok: false,
			reason: "busy",
			code: "planner-not-attached",
			message: "Attach a Planner to this document first.",
		});
		expect(plan.threads.size).toBe(0);
		expect(working(broadcasts)).toHaveLength(0);

		let open = idOf(await start(context, ana, "Plain note.", null));
		let replied = await reply(context, ana, open, "Now you, Chopin.");
		expect(replied).toMatchObject({ ok: false, code: "planner-not-attached" });
		expect(plan.threads.get(open)?.notes).toHaveLength(1);
		expect(plan.chat.waiting).toHaveLength(0);

		// An ordinary comment is not the Planner's business, attached or not.
		expect(await reply(context, ana, open, "Just us.", null)).toMatchObject({ ok: true });
	});

	it("saves the note but says so when no Planner is running", async () => {
		let { broadcasts, context, plan } = await opened({ agent: false });
		let ana = member("ana");

		let answered = await start(context, ana);

		expect(answered).toMatchObject({ ok: true, planner: "off" });
		expect(plan.threads.size).toBe(1);
		expect(plan.chat.waiting).toHaveLength(0);
		expect(plan.chat.entries).toHaveLength(0);
		expect(working(broadcasts)).toEqual([
			expect.objectContaining({ working: false, reason: "off" }),
		]);
	});

	it("says the turn failed when no session could be opened for it", async () => {
		let { broadcasts, context } = await opened({ busy: false });
		context.openPlannerSession = async () => {
			throw new Error("no session could be opened");
		};
		let ana = member("ana");

		let answered = await start(context, ana);
		expect(answered).toMatchObject({ ok: true, planner: "running" });
		let id = idOf(answered);
		await context.chat.running;

		expect(working(broadcasts).at(-1)).toEqual(
			expect.objectContaining({ id, working: false, reason: "failed" }),
		);
		expect(context.plan.threads.get(id)?.notes).toHaveLength(1);
	});
});

describe("one thread, one turn", () => {
	it("refuses a later note to Chopin while the turn for its thread runs, and keeps the thread as it was", async () => {
		let { context, plan, started } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();

		let answered = await reply(context, member("kris"), id, "And shorten it.");

		expect(answered).toMatchObject({
			ok: false,
			reason: "busy",
			message: "chopin is working on something else. Try again when it has finished.",
		});
		expect(plan.threads.get(id)?.notes).toHaveLength(1);
		expect(plan.chat.waiting).toEqual([]);
		// A plain note is still welcome: it is not asked of Chopin.
		expect(await reply(context, member("kris"), id, "Just us.", null)).toMatchObject({ ok: true });
		expect(Chat.admission(context)).toBe("busy");
	});

	it("takes a later note to Chopin once the turn for the thread has ended", async () => {
		let { context, plan, started, turns } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();
		turns[0]!.finish();
		await context.chat.running;

		let answered = await reply(context, ana, id, "One more thing.");

		expect(answered).toMatchObject({ ok: true, planner: "running" });
		await started(2);
		expect(turns[1]!.prompt).toContain("One more thing.");
		expect(plan.chat.acting).toBe(id);
	});

	it("stops working on a thread once it is resolved", async () => {
		let { broadcasts, context, plan, server, started } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();
		expect(Comments.working(plan, id)).toBe(true);

		await Comments.resolve(
			plan,
			server,
			"test",
			ana.socket,
			ask({
				kind: "comment:resolve" as const,
				id,
			}),
		);
		expect(Comments.working(plan, id)).toBe(false);
		expect(broadcasts).toContainEqual(expect.objectContaining({ kind: "comment:resolved", id }));
	});
});

/** What the Planner says in Chat, as stream parts. */
let said = (text: string) => [
	{ type: "text-start", id: "m" },
	{ type: "text-delta", id: "m", text },
	{ type: "text-end", id: "m" },
];

describe("how a turn ends on its thread", () => {
	async function ending() {
		let fixture = await opened();
		let ana = member("ana");
		let id = idOf(await start(fixture.context, ana));
		await fixture.started();
		return { ...fixture, ana, id, turn: fixture.turns[0]! };
	}

	it("posts the Planner's last word in Chat when it never replied in the thread", async () => {
		let { broadcasts, context, id, plan, storage, turn } = await ending();

		turn.finish(said("Shortened it to 30s."));
		await context.chat.running;

		let notes = plan.threads.get(id)!.notes;
		expect(notes.at(-1)).toMatchObject({ author: "planner", text: "Shortened it to 30s." });
		expect(broadcasts).toContainEqual(expect.objectContaining({ kind: "comment:said", id }));
		let saved = await storage.collaboration.load(plan.id, new Date());
		expect(JSON.stringify(saved?.sidecar)).toContain("Shortened it to 30s.");
		expect(working(broadcasts).at(-1)).toEqual(
			expect.objectContaining({ id, working: false }),
		);
		expect(working(broadcasts).at(-1)).not.toHaveProperty("reason");
	});

	it("does not repeat itself when the Planner already replied", async () => {
		let { context, id, plan, server, turn } = await ending();

		expect(await Comments.answer(plan, server, "test", id, "Done — 30s now.", plan.chat.acting))
			.toMatchObject({
				ok: true,
			});
		turn.finish(said("Shortened it."));
		await context.chat.running;

		let notes = plan.threads.get(id)!.notes;
		expect(notes.filter(note => note.author === "planner")).toHaveLength(1);
	});

	it("says why it stopped", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let stopped = await ending();
			await Chat.abort(stopped.context, stopped.ana.socket);
			await stopped.context.chat.running;
			expect(stopped.plan.threads.get(stopped.id)!.notes).toHaveLength(1);
			expect(working(stopped.broadcasts).at(-1)).toEqual(
				expect.objectContaining({ id: stopped.id, working: false, reason: "stopped" }),
			);

			let failed = await ending();
			failed.turn.fail(new Error("The model stopped answering."));
			await failed.context.chat.running;
			expect(failed.plan.threads.get(failed.id)!.notes).toHaveLength(1);
			expect(working(failed.broadcasts).at(-1)).toEqual(
				expect.objectContaining({ id: failed.id, working: false, reason: "failed" }),
			);
		} finally {
			console.error = quiet;
		}
	});
});

describe("a note whose turn failed after Chopin accepted it", () => {
	async function failedOnce() {
		let fixture = await opened();
		let ana = member("ana");
		let id = idOf(await start(fixture.context, ana));
		await fixture.started();
		fixture.turns[0]!.fail(new Error("The model stopped answering."));
		await fixture.context.chat.running;
		return { ...fixture, ana, id };
	}

	it("is kept on the thread as failed, so whoever opens it later sees it and can retry", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let { id, plan, storage } = await failedOnce();

			expect(await storedThread(storage, plan, id)).toMatchObject({ failed: true });
			let kris = member("kris");
			Comments.greet(plan, kris.socket);
			expect(syncedThread(kris, id)).toMatchObject({ failed: true });
		} finally {
			console.error = quiet;
		}
	});

	it("stays failed, with Retry, when the retry fails too, and the retry adds no note", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let { ana, context, id, plan, started, storage, turns } = await failedOnce();

			expect(await retry(context, ana, id)).toMatchObject({ ok: true, planner: "running" });
			await started(2);
			expect(turns[1]!.prompt).toContain("Rephrase this.");
			turns[1]!.fail(new Error("Still not answering."));
			await context.chat.running;

			expect(plan.threads.get(id)!.notes).toHaveLength(1);
			expect(await storedThread(storage, plan, id)).toMatchObject({ failed: true });
			let lee = member("lee");
			Comments.greet(plan, lee.socket);
			expect(syncedThread(lee, id)).toMatchObject({ failed: true });
		} finally {
			console.error = quiet;
		}
	});

	it("is no longer failed once a retry is answered", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let { ana, context, id, plan, started, storage, turns } = await failedOnce();

			await retry(context, ana, id);
			await started(2);
			turns[1]!.finish(said("Shortened it to 30s."));
			await context.chat.running;

			expect(await storedThread(storage, plan, id)).not.toHaveProperty("failed");
			let kris = member("kris");
			Comments.greet(plan, kris.socket);
			expect(syncedThread(kris, id)).not.toHaveProperty("failed");
		} finally {
			console.error = quiet;
		}
	});

	it("is no longer failed once a new note to Chopin on the thread is accepted", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let { context, id, plan, started, storage } = await failedOnce();
			let kris = member("kris");

			expect(await reply(context, kris, id, "Try a shorter one.", "planner")).toMatchObject({
				ok: true,
				planner: "running",
			});
			await started(2);

			expect(await storedThread(storage, plan, id)).not.toHaveProperty("failed");
		} finally {
			console.error = quiet;
		}
	});

	it("is kept as failed when its Chat closes before its turn could start", async () => {
		let { broadcasts, context, plan, storage, turns } = await opened();
		let ana = member("ana");
		let commit = storage.collaboration.commit.bind(storage.collaboration);
		let first = true;
		storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				void Chat.close(context.plan.chat);
			}
			return await commit(...args);
		}) as typeof commit;

		let id = idOf(await start(context, ana));
		await Bun.sleep(20);

		expect(turns).toHaveLength(0);
		expect(await storedThread(storage, plan, id)).toMatchObject({ failed: true });
		expect(working(broadcasts)).toContainEqual(
			expect.objectContaining({ id, working: false, reason: "failed" }),
		);
	});

	it("refuses a retry, and stays failed, when no Planner runs on this server", async () => {
		let quiet = console.error;
		console.error = () => {};
		try {
			let { ana, context, id, plan, storage, turns } = await failedOnce();
			let off = { ...context, config: { ...context.config, agent: false } };

			expect(await retry(off, ana, id)).toMatchObject({ ok: false, reason: "invalid" });

			expect(turns).toHaveLength(1);
			expect(plan.threads.get(id)).toMatchObject({ failed: true });
			expect(await storedThread(storage, plan, id)).toMatchObject({ failed: true });
		} finally {
			console.error = quiet;
		}
	});

	it("refuses a retry of a thread whose turn did not fail", async () => {
		let { context, started } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();

		expect(await retry(context, ana, id)).toMatchObject({ ok: false, reason: "invalid" });
	});
});

describe("a note to Chopin that a writer's stop kept from its turn", () => {
	afterEach(() => Chat.holdStarts(false));

	/**
	 * A note accepted as its process begins stopping: the stop refuses its turn before anything of
	 * it is sent.
	 */
	async function cutOff() {
		let fixture = await opened();
		let ana = member("ana");
		fixture.context.person = { userId: "U_test", handle: "ana" };
		let commit = fixture.storage.collaboration.commit.bind(fixture.storage.collaboration);
		let first = true;
		fixture.storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				Chat.holdStarts();
			}
			return await commit(...args);
		}) as typeof commit;
		let id = idOf(await start(fixture.context, ana));
		await Bun.sleep(20);
		return { ...fixture, ana, id };
	}

	/**
	 * A process that is gone as far as storage goes: its writes are refused, which it no longer
	 * reports, and it saves nothing on its own any more.
	 */
	function retire(plan: Plan) {
		(plan.persistence as { fatal: (error: unknown) => void }).fatal = () => {};
		plan.persistence.closing = true;
		if (plan.timer) clearTimeout(plan.timer);
		clearInterval(plan.attention);
		if (plan.persistence.checkpointTimer) clearTimeout(plan.persistence.checkpointTimer);
		plan.persistence.checkpointTimer = undefined;
		let at = opens.indexOf(plan);
		if (at >= 0) opens.splice(at, 1);
	}

	/**
	 * The next writer: the stopping process's close commits what it holds, the lease moves on, and
	 * the document opens again from storage. `abandon` leaves the old process as a crash would.
	 */
	async function nextWriter(
		before: { fixture: Awaited<ReturnType<typeof openPlan>>; plan: Plan },
		options: { abandon?: boolean } = {},
	) {
		if (options.abandon) retire(before.plan);
		else {
			opens.splice(opens.indexOf(before.plan), 1);
			await Service.close(before.plan);
		}
		Chat.holdStarts(false);
		let { fixture } = before;
		let stale = fixture.backend.lease();
		await fixture.storage.leases.release(stale).catch(() => {});
		let lease = await fixture.storage.leases.acquire("writer", crypto.randomUUID(), 60_000);
		if (!lease) throw new Error("could not take the lease");
		let backend = { ...fixture.backend, lease: () => lease! };
		let plan = await Service.open(fixture.channel.id, backend, fixture.server);
		opens.push(plan);
		let turns: Turn[] = [];
		let next = { ...fixture, backend, lease, plan };
		let context = await roomFor(next, turns);
		let access = {
			writes: true as boolean | undefined,
			/** Runs while the sender's write access is read, as anything else may meanwhile. */
			meanwhile: () => {},
		};
		/** The context the next writer opens for the note's sender. */
		// The sender's sign-in, as the next process restores it from storage.
		let open = (mark: Comments.Resend): Chat.Room => ({
			...context,
			person: { userId: mark.userId, handle: mark.handle },
			writes: async () => {
				await Bun.sleep(0);
				access.meanwhile();
				return access.writes;
			},
			signedIn: async () => "live" as const,
		});
		return {
			access,
			context,
			fixture: next,
			open,
			plan,
			storage: fixture.storage,
			turns,
			async started(count = 1) {
				for (let deadline = Date.now() + 2_000; turns.length < count; await Bun.sleep(2)) {
					if (Date.now() > deadline) throw new Error("the turn did not reach the model");
				}
			},
		};
	}

	it("is kept to send again, not failed, and offers no Retry", async () => {
		let { ana, broadcasts, context, id, plan, storage, turns } = await cutOff();

		expect(turns).toHaveLength(0);
		let stored = await storedThread(storage, plan, id);
		expect(stored).toMatchObject({ resend: { state: "pending", userId: "U_test", handle: "ana" } });
		expect(stored).not.toHaveProperty("failed");
		expect(working(broadcasts)).not.toContainEqual(
			expect.objectContaining({ id, reason: "failed" }),
		);
		expect(await retry(context, ana, id)).toMatchObject({ ok: false, reason: "invalid" });
	});

	it("is sent once by the next writer, in its own words, and then forgotten", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		let asked = sent(next.plan);

		await Comments.resume(next.plan, next.open);
		await next.started();
		expect(next.turns[0]!.prompt).toContain("Rephrase this.");
		next.turns[0]!.finish();
		await next.plan.chat.running;

		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).not.toHaveProperty("resend");
		expect(stored).not.toHaveProperty("failed");
		await Comments.resume(next.plan, next.open);
		await Bun.sleep(20);
		expect(next.turns).toHaveLength(1);
		expect(sent(next.plan)).toBe(asked + 1);
	});

	it("is recorded as taken on the thread as it is now, when the document moved while its sender was checked", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		// An edit rebases every thread meanwhile, which replaces each record with a moved copy.
		next.access.meanwhile = () => Comments.rebase(next.plan);

		await Comments.resume(next.plan, next.open);
		await next.started();

		expect(next.plan.threads.get(before.id)?.resend).toMatchObject({ state: "picked" });
		expect(await storedThread(next.storage, next.plan, before.id)).toMatchObject({
			resend: { state: "picked" },
		});
	});

	it("is forgotten once its turn is answered, when the document moved while the answer was saved", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		await Comments.resume(next.plan, next.open);
		await next.started();
		let commit = next.storage.collaboration.commit.bind(next.storage.collaboration);
		let first = true;
		next.storage.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				Comments.rebase(next.plan);
			}
			return await commit(...args);
		}) as typeof commit;

		next.turns[0]!.finish(said("Shortened it."));
		await next.plan.chat.running;
		await Bun.sleep(20);

		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).not.toHaveProperty("resend");
		expect(stored).not.toHaveProperty("failed");
	});

	it("fails, with Retry, when the writer that took it ended before its turn did", async () => {
		let before = await cutOff();
		let taker = await nextWriter(before);
		await Comments.resume(taker.plan, taker.open);
		await taker.started();

		// The writer that took it dies with its turn running; the one after finds it taken.
		let after = await nextWriter({ fixture: taker.fixture, plan: taker.plan }, { abandon: true });
		let asked = sent(after.plan);
		await Comments.resume(after.plan, after.open);
		await Bun.sleep(20);

		expect(after.turns).toHaveLength(0);
		expect(sent(after.plan)).toBe(asked);
		let stored = await storedThread(after.storage, after.plan, before.id);
		expect(stored).toMatchObject({ failed: true });
		expect(stored).not.toHaveProperty("resend");

		// The turn the old writer still had ends: what it would save is refused, so the thread stays
		// failed.
		let quiet = console.error;
		console.error = () => {};
		try {
			taker.turns[0]!.finish();
			await taker.plan.chat.running;
		} finally {
			console.error = quiet;
		}
		expect(await storedThread(after.storage, after.plan, before.id)).toMatchObject({
			failed: true,
		});
	});

	it("is not taken by a writer whose lease has moved on", async () => {
		let before = await cutOff();
		Chat.holdStarts(false);
		await before.storage.leases.release(before.fixture.backend.lease());
		await before.storage.leases.acquire("writer", crypto.randomUUID(), 60_000);
		retire(before.plan);
		let quiet = console.error;
		console.error = () => {};
		try {
			let open = (mark: Comments.Resend): Chat.Room => ({
				...before.context,
				person: { userId: mark.userId, handle: mark.handle },
				writes: async () => true,
				signedIn: async () => "live" as const,
			});
			let asked = sent(before.plan);
			await Comments.resume(before.plan, open).catch(() => {});
			await Bun.sleep(20);
			expect(sent(before.plan)).toBe(asked);
		} finally {
			console.error = quiet;
		}

		expect(before.turns).toHaveLength(0);
		expect(before.plan.threads.get(before.id)?.resend).toMatchObject({ state: "pending" });
		expect(await storedThread(before.storage, before.plan, before.id)).toMatchObject({
			resend: { state: "pending" },
		});
	});

	it("fails, with Retry, when its sender can no longer write to the repository", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		next.access.writes = false;
		let asked = sent(next.plan);

		await Comments.resume(next.plan, next.open);
		await Bun.sleep(20);

		expect(next.turns).toHaveLength(0);
		expect(sent(next.plan)).toBe(asked);
		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).toMatchObject({ failed: true });
		expect(stored).not.toHaveProperty("resend");
	});

	it("waits while whether its sender may write can't be read yet", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		next.access.writes = undefined;
		let asked = sent(next.plan);

		await Comments.resume(next.plan, next.open);
		await Bun.sleep(20);

		expect(next.turns).toHaveLength(0);
		expect(sent(next.plan)).toBe(asked);
		expect(await storedThread(next.storage, next.plan, before.id)).toMatchObject({
			resend: { state: "pending" },
		});
	});

	it("is kept to send again when its session couldn't be opened because the process began stopping", async () => {
		let fixture = await opened();
		let ana = member("ana");
		fixture.context.person = { userId: "U_test", handle: "ana" };
		// The stop begins as the turn's session opens, and the owner's check fails with it.
		fixture.context.openPlannerSession = async () => {
			Chat.holdStarts();
			return { ok: false, error: { kind: "Unavailable", cause: new OwnerRecheckFailed() } };
		};
		let quiet = console.error;
		console.error = () => {};
		try {
			let id = idOf(await start(fixture.context, ana));
			await fixture.plan.chat.running;
			await Bun.sleep(20);

			let stored = await storedThread(fixture.storage, fixture.plan, id);
			expect(stored).toMatchObject({ resend: { state: "pending" } });
			expect(stored).not.toHaveProperty("failed");
		} finally {
			console.error = quiet;
		}
	});

	it("fails, with Retry, when its sender loses access while it waits behind another turn", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		// Another turn runs, so the kept note waits behind it.
		void Chat.instruct(next.context, "chopin", "Tidy the plan.", "", {});
		await next.started();
		await Comments.resume(next.plan, next.open);
		expect(next.plan.threads.get(before.id)?.resend).toMatchObject({ state: "picked" });

		next.access.writes = false;
		next.turns[0]!.finish();
		for (
			let deadline = Date.now() + 2_000;
			next.plan.chat.busy && next.turns.length < 2;
			await Bun.sleep(2)
		) {
			if (Date.now() > deadline) throw new Error("the Chat did not settle");
		}
		await Bun.sleep(20);

		expect(next.turns).toHaveLength(1);
		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).toMatchObject({ failed: true });
		expect(stored).not.toHaveProperty("resend");
	});

	it("does not start, and fails with Retry, when the process begins stopping as it is handed the Chat", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		let waits = () => next.plan.chat.waiting.some(item => item.thread === before.id);
		// The stop begins during the save that hands the Chat to the kept note, once it has left the
		// line of waiting turns.
		let persist = next.context.persist;
		let stopping = false;
		next.context.persist = async (...args: Parameters<typeof persist>) => {
			if (taken && !waits() && !stopping) {
				stopping = true;
				Chat.holdStarts();
			}
			return await persist(...args);
		};
		let taken = false;
		void Chat.instruct(next.context, "chopin", "Tidy the plan.", "", {});
		await next.started();
		await Comments.resume(next.plan, next.open);
		expect(waits()).toBe(true);
		taken = true;

		next.turns[0]!.finish();
		for (
			let deadline = Date.now() + 2_000;
			(!stopping || next.plan.chat.busy) && next.turns.length < 2;
			await Bun.sleep(2)
		) {
			if (Date.now() > deadline) throw new Error("the Chat did not settle");
		}
		await Bun.sleep(20);
		expect(next.turns).toHaveLength(1);

		await Chat.close(next.plan.chat);
		await Bun.sleep(20);
		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).toMatchObject({ failed: true });
		expect(stored).not.toHaveProperty("resend");
	});

	it("fails, with Retry, when the writer that took it stops before its turn could start", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		// Another turn runs, so the kept note waits behind it.
		void Chat.instruct(next.context, "chopin", "Tidy the plan.", "", {});
		await next.started();

		await Comments.resume(next.plan, next.open);
		expect(await storedThread(next.storage, next.plan, before.id)).toMatchObject({
			resend: { state: "picked" },
		});
		Chat.holdStarts();
		await Chat.close(next.plan.chat);
		await Bun.sleep(20);

		expect(next.turns).toHaveLength(1);
		let stored = await storedThread(next.storage, next.plan, before.id);
		expect(stored).toMatchObject({ failed: true });
		expect(stored).not.toHaveProperty("resend");
	});

	it("is forgotten once a new note to Chopin on its thread is accepted, which is the one sent", async () => {
		let before = await cutOff();
		let next = await nextWriter(before);
		let kris = member("kris");

		expect(await reply(next.context, kris, before.id, "Shorter still.")).toMatchObject({
			ok: true,
			planner: "running",
		});
		await next.started();
		expect(await storedThread(next.storage, next.plan, before.id)).not.toHaveProperty("resend");
		next.turns[0]!.finish();
		await next.plan.chat.running;
		await Comments.resume(next.plan, next.open);
		await Bun.sleep(20);
		expect(next.turns).toHaveLength(1);
	});
});

/** How many times a plan's Chat says a comment was sent to Chopin: once per turn asked for. */
function sent(plan: Plan): number {
	return plan.chat.entries.filter(entry => JSON.stringify(entry).includes("Comment on")).length;
}

/** A thread as storage keeps it beside the plan. */
async function storedThread(
	storage: Awaited<ReturnType<typeof opened>>["storage"],
	plan: Plan,
	id: string,
) {
	let saved = await storage.collaboration.load(plan.id, new Date());
	return (saved?.sidecar as { threads?: Array<{ id: string }> } | undefined)?.threads
		?.find(thread => thread.id === id);
}

/** A thread as a client that joins is sent it. */
function syncedThread(who: ReturnType<typeof member>, id: string) {
	let sync = who.replies.find(frame => frame.kind === "comment:sync") as
		| { threads: Array<{ id: string }> }
		| undefined;
	return sync?.threads.find(thread => thread.id === id);
}

async function retry(context: Chat.Room, who: ReturnType<typeof member>, id: string) {
	await Comments.retry(
		context.plan,
		who.socket,
		ask({ kind: "comment:retry" as const, id }),
		context,
	);
	return who.replies.findLast(frame => frame.kind === "comment:retry");
}

describe("the Planner's reply", () => {
	it("is refused for any thread but the one its turn was sent", async () => {
		let { context, plan, server, started } = await opened();
		let ana = member("ana");
		let sent = idOf(await start(context, ana));
		await started();
		let other = idOf(await start(context, ana, "Plain note.", null));

		expect(await Comments.answer(plan, server, "test", other, "Hello", plan.chat.acting))
			.toMatchObject({
				ok: false,
				reason: "not-asked",
			});
		expect(plan.threads.get(other)!.notes).toHaveLength(1);
		expect(await Comments.answer(plan, server, "test", sent, "Hello", plan.chat.acting))
			.toMatchObject({ ok: true });
	});

	it("is refused once the thread is resolved", async () => {
		let { context, plan, server, started } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();
		await Comments.resolve(
			plan,
			server,
			"test",
			ana.socket,
			ask({
				kind: "comment:resolve" as const,
				id,
			}),
		);

		expect(await Comments.answer(plan, server, "test", id, "Done", plan.chat.acting)).toMatchObject(
			{
				ok: false,
				reason: "resolved",
			},
		);
	});

	it("tells nobody, and keeps nothing, when it cannot be saved", async () => {
		let { broadcasts, context, plan, server, started } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();
		broadcasts.length = 0;

		let original = plan.persistence.storage.collaboration.commit;
		let fatal = plan.persistence.fatal;
		plan.persistence.fatal = () => {};
		plan.persistence.storage.collaboration.commit = () => Promise.reject(new Error("disk full"));
		let quiet = console.error;
		console.error = () => {};
		let outcome: unknown;
		try {
			outcome = await Comments.answer(plan, server, "test", id, "Done", plan.chat.acting).catch(
				err => err,
			);
		} finally {
			console.error = quiet;
			plan.persistence.storage.collaboration.commit = original;
			plan.persistence.fatal = fatal;
		}
		await Service.persist(plan);

		expect(outcome).toBeInstanceOf(Error);
		expect(broadcasts.filter(frame => frame.kind === "comment:said")).toEqual([]);
		expect(plan.threads.get(id)!.notes).toHaveLength(1);
	});
});

describe("what a thread looks like to someone joining", () => {
	it("says the Planner is working while its turn runs, and only then", async () => {
		let { context, plan, started, turns } = await opened();
		let ana = member("ana");
		let id = idOf(await start(context, ana));
		await started();

		let joiner = member("kris");
		Comments.greet(plan, joiner.socket);
		let sync = joiner.replies.find(frame => frame.kind === "comment:sync");
		expect(sync?.threads).toEqual([expect.objectContaining({ id, working: true })]);

		turns[0]!.finish();
		await context.chat.running;
		Comments.greet(plan, joiner.socket);
		let later = joiner.replies.findLast(frame => frame.kind === "comment:sync");
		expect((later!.threads as Array<object>)[0]).not.toHaveProperty("working");
	});

	it("keeps a resolved thread that changed the plan, and drops one that did not", async () => {
		let { context, plan, server } = await opened();
		let ana = member("ana");
		let changed = idOf(await start(context, ana));
		Comments.attribute(plan, changed, [1]);
		await Comments.resolve(
			plan,
			server,
			"test",
			ana.socket,
			ask({
				kind: "comment:resolve" as const,
				id: changed,
			}),
		);

		let joiner = member("kris");
		Comments.greet(plan, joiner.socket);
		let sync = joiner.replies.find(frame => frame.kind === "comment:sync");
		expect(sync?.threads).toEqual([expect.objectContaining({ id: changed, status: "resolved" })]);
		expect(Comments.anchors(plan)).toEqual([
			expect.objectContaining({
				thread: changed,
				result: expect.objectContaining({ pending: false }),
			}),
		]);
	});

	it("gathers what each turn on an open thread anchored", async () => {
		let { context, plan } = await opened();
		let id = idOf(await start(context, member("ana")));
		let digests = room.digests(plan.document);

		expect(Comments.relate(plan, id, [{ index: 1, digest: digests[1]! }])).toBeUndefined();
		expect(Comments.relate(plan, id, [{ index: 2, digest: digests[2]! }])).toBeUndefined();
		expect(Comments.relate(plan, id, [{ index: 2, digest: digests[2]! }])).toBeUndefined();

		expect(plan.threads.get(id)?.result?.anchors).toHaveLength(2);
	});

	it("reads notes saved before notes named their author as a member's", () => {
		let record = Comments.normalize({
			id: "t",
			status: "open",
			passage: {} as never,
			notes: [{ id: "n", handle: "ana", text: "Old.", ts: 1 } as never],
		});
		expect(record.notes[0]).toEqual({
			id: "n",
			author: "member",
			handle: "ana",
			text: "Old.",
			ts: 1,
		});
	});
});

// -- a comment inside a child document -----------------------------------------

/** A root and its child sharing one store, wired as `main.ts` wires them. */
async function rootAndChild() {
	let fixture = await rooted({ root: SOURCE, child: SOURCE });
	cleanups.push(fixture.close);
	let { root, child, turns, repository } = fixture;
	root.context.decide = decideReplying({ input: { type: "noul", noul: 0 } });
	let committedAtBroadcast: string[] = [];
	fixture.listen((topic, frame) => {
		if (topic === Wire.topic(child.channel.id) && frame.kind === "comment:said") {
			committedAtBroadcast.push(JSON.stringify(child.plan.persistence.committedSidecar));
		}
	});
	let holds = { opened: 0, released: 0 };
	child.context.root = createRootChat({
		rootId: root.channel.id,
		childId: child.channel.id,
		repositoryId: repository.id,
		channels: fixture.storage.channels,
		open: async () => {
			holds.opened++;
			return {
				context: root.context,
				release: () => {
					holds.released++;
				},
			};
		},
		live: () => root.plan.chat,
	});
	let owner = { signal: new AbortController().signal, revalidate: async () => true };
	let replyAs = async (thread: string, text: string) =>
		JSON.parse(
			String(
				await documentTools.reply_comment.execute!({ thread, text } as never, {
					context: { room: Chat.documentRoom(root.context), owner, repository },
					toolCallId: "call",
					messages: [],
				} as never),
			),
		);
	let ana = member("ana");
	/** Sends a comment in the child to Chopin; the thread id, or the refusal. */
	let sendToChopin = async (text: string) => {
		let answered = await start(child.context, ana, text);
		if (!answered?.ok) return answered as Sent;
		await turns.started();
		return idOf(answered);
	};
	return {
		root: { prompts: turns.prompts, plan: root.plan, channel: root.channel },
		rootChat: root.plan.chat,
		child: {
			channel: child.channel,
			plan: child.plan,
			root: child.context.root,
			committedAtBroadcast,
			sendToChopin,
		},
		events: fixture.events,
		holds,
		turns,
		user: fixture.user,
		rootContext: root.context,
		childContext: child.context,
		async startChildComment(text: string, _options: { to: "planner" }) {
			return sendToChopin(text) as Promise<string>;
		},
		replyFromRootTurn: replyAs,
		async replyWithWrongTarget(
			which: "root-thread-while-child-acting" | "child-thread-while-root-acting",
		) {
			let rootThread = idOf(await start(root.context, member("kris"), "Root note.", null));
			let childThread = idOf(await start(child.context, member("kris"), "Child note.", null));
			if (which === "root-thread-while-child-acting") {
				root.plan.chat.acting = childThread;
				root.plan.chat.actingChannel = child.channel.id;
				return replyAs(rootThread, "Wrong place.");
			}
			root.plan.chat.acting = rootThread;
			root.plan.chat.actingChannel = undefined;
			return replyAs(childThread, "Wrong place.");
		},
		async busyRoot() {
			root.plan.chat.busy = true;
		},
		async endRootTurnWithChatOnly(text: string) {
			await turns.finish([
				{ type: "text-start", id: "m" },
				{ type: "text-delta", id: "m", text },
				{ type: "text-end", id: "m" },
				{ type: "finish" },
			]);
			await root.plan.chat.running;
		},
	};
}

describe("a comment sent to Chopin inside a child document", () => {
	it("runs on the root's Chat with the child as focus", async () => {
		let { root, child, rootChat, startChildComment } = await rootAndChild();
		let thread = await startChildComment("@ana: tighten this", { to: "planner" });

		// Notice in the root's transcript, linking back to the child thread.
		let notice = rootChat.entries.find(entry => entry.comment?.thread === thread);
		expect(notice?.comment?.channelId).toBe(child.channel.id);
		// The child's own Chat never gains an entry or a turn.
		expect(child.plan.chat.entries).toHaveLength(0);
		expect(child.plan.chat.busy).toBe(false);
		// The root turn names the child and knows which thread it acts on.
		expect(root.prompts.at(-1)).toContain(`child id ${child.channel.id}`);
		expect(root.prompts.at(-1)).toContain("`edit_child`");
		expect(rootChat.acting).toBe(thread);
		expect(rootChat.actingChannel).toBe(child.channel.id);
	});

	it("tells the child room the root's Planner is working on the thread", async () => {
		let { child, events, startChildComment } = await rootAndChild();
		let thread = await startChildComment("tighten this", { to: "planner" });
		expect(events).toContainEqual({
			topic: Wire.topic(child.channel.id),
			frame: expect.objectContaining({ kind: "comment:working", id: thread, working: true }),
		});
		let joiner = member("kris");
		Comments.greet(child.plan, joiner.socket, child.root);
		expect(joiner.replies.find(frame => frame.kind === "comment:sync")?.threads).toEqual([
			expect.objectContaining({ id: thread, working: true }),
		]);
	});

	it("reply_comment from the root turn answers the child's thread, persisted before broadcast", async () => {
		let { child, replyFromRootTurn } = await rootAndChild();
		let thread = await child.sendToChopin("tighten this") as string;
		let reply = await replyFromRootTurn(thread, "Done in the child.");
		expect(reply).toMatchObject({ ok: true });
		let record = child.plan.threads.get(thread)!;
		expect(record.notes.at(-1)).toMatchObject({ author: "planner", text: "Done in the child." });
		expect(child.committedAtBroadcast.at(-1)).toContain("Done in the child.");
	});

	it("reply_comment refuses a root thread while the turn acts on a child thread, and the reverse", async () => {
		let { replyWithWrongTarget } = await rootAndChild();
		expect(await replyWithWrongTarget("root-thread-while-child-acting")).toMatchObject({
			ok: false,
			reason: "not-asked",
		});
		expect(await replyWithWrongTarget("child-thread-while-root-acting")).toMatchObject({
			ok: false,
			reason: "not-asked",
		});
	});

	it("runs a child's note it accepted even when the root starts a turn of its own while the note is saved", async () => {
		let { child, childContext, rootContext, turns } = await rootAndChild();
		let store = child.plan.persistence.storage;
		let commit = store.collaboration.commit.bind(store.collaboration);
		let first = true;
		store.collaboration.commit = (async (...args: Parameters<typeof commit>) => {
			if (first) {
				first = false;
				void Chat.instruct(rootContext, "chopin", "Tidy the root plan.", "", {});
			}
			return await commit(...args);
		}) as typeof commit;

		let answered = await start(childContext, member("ana"), "tighten this");

		expect(answered).toMatchObject({ ok: true, planner: "running" });
		await turns.started(1);
		await turns.finish();
		await turns.started(2);
		expect(turns.prompts.some(prompt => prompt.includes("tighten this"))).toBe(true);
	});

	it("a busy root refuses the child comment before saving it", async () => {
		let { child, busyRoot } = await rootAndChild();
		await busyRoot();
		let refused = await child.sendToChopin("tighten this");
		expect(refused).toMatchObject({ ok: false, reason: "busy" });
		expect(child.plan.threads.size).toBe(0);
	});

	it("the backstop posts the root turn's last Chat word into the child thread", async () => {
		let { child, endRootTurnWithChatOnly } = await rootAndChild();
		let thread = await child.sendToChopin("tighten this") as string;
		await endRootTurnWithChatOnly("Answered in Chat only.");
		expect(child.plan.threads.get(thread)!.notes.at(-1)).toMatchObject({
			author: "planner",
			text: "Answered in Chat only.",
		});
	});

	it("keeps the root and child rooms held until the child's turn has itself ended", async () => {
		let { child, childContext, events, holds, rootChat, turns } = await rootAndChild();
		let answered = await start(childContext, member("ana"), "tighten this");
		expect(answered).toMatchObject({ ok: true, planner: "running" });
		let thread = idOf(answered);
		await turns.started();
		// Admission released its hold; the running turn's is still held.
		expect(holds).toEqual({ opened: 2, released: 1 });
		expect(rootChat.acting).toBe(thread);

		await turns.finish();
		await rootChat.running;
		expect(holds.released).toBe(2);
		expect(events.findLast(event => event.frame.kind === "comment:working")).toEqual({
			topic: Wire.topic(child.channel.id),
			frame: expect.objectContaining({ id: thread, working: false }),
		});
	});

	it("releases the rooms and says the turn stopped when the root closes mid-turn", async () => {
		let { child, events, holds, rootChat, startChildComment, turns } = await rootAndChild();
		let thread = await startChildComment("tighten this", { to: "planner" });
		expect(rootChat.acting).toBe(thread);
		expect(holds).toEqual({ opened: 2, released: 1 });

		let closing = Chat.close(rootChat);
		await turns.finish();
		await closing;
		await Bun.sleep(0);

		expect(holds.released).toBe(2);
		expect(events.findLast(event => event.frame.kind === "comment:working")).toEqual({
			topic: Wire.topic(child.channel.id),
			frame: expect.objectContaining({ id: thread, working: false, reason: "stopped" }),
		});
	});

	it("refuses a later note in the child while its thread's turn runs, and holds nothing more", async () => {
		let { child, childContext, holds, rootChat, turns } = await rootAndChild();
		let thread = idOf(await start(childContext, member("ana"), "tighten this"));
		await turns.started();
		expect(holds).toEqual({ opened: 2, released: 1 });
		let refused = await reply(childContext, member("kris"), thread, "And shorten it.");
		expect(refused).toMatchObject({ ok: false, reason: "busy" });
		// Admission opened the root again and let it go; nothing waits for the turn to end.
		expect(holds).toEqual({ opened: 3, released: 2 });
		expect(rootChat.waiting).toEqual([]);
		expect(child.plan.threads.get(thread)?.notes).toHaveLength(1);
		await turns.finish();
		await rootChat.running;
	});

	it("says the turn failed when the root cannot take it after the note is saved", async () => {
		let { child, childContext, events } = await rootAndChild();
		let root = child.root!;
		childContext.root = {
			...root,
			instruct: async () => {
				throw new Error("the root document is unavailable");
			},
		};
		let quiet = console.error;
		console.error = () => {};
		let answered = await start(childContext, member("ana"), "tighten this").finally(() => {
			console.error = quiet;
		});
		let thread = idOf(answered);
		expect(child.plan.threads.get(thread)?.notes).toHaveLength(1);
		expect(events.findLast(event => event.frame.kind === "comment:working")).toEqual({
			topic: Wire.topic(child.channel.id),
			frame: expect.objectContaining({ id: thread, working: false, reason: "failed" }),
		});
	});

	it("refuses the note when the child no longer belongs to the root", async () => {
		let { child } = await rootAndChild();
		await child.plan.persistence.storage.channels.archive({
			id: child.channel.id,
			now: new Date(),
			lease: await testLease(child.plan.persistence.storage),
		});
		let quiet = console.error;
		console.error = () => {};
		let refused = await child.sendToChopin("tighten this").finally(() => {
			console.error = quiet;
		});
		expect(refused).toMatchObject({ ok: false });
		expect(child.plan.threads.size).toBe(0);
	});
});

describe("a comment sent to Chopin while its machine is away", () => {
	it("is refused before it is saved, with the connection's own words, and nothing is held", async () => {
		let { broadcasts, context, plan } = await opened({ busy: false });
		context.plannerNotAttached = async () => ({
			reason: "no-machine",
			message: "No machine is connected.",
		});
		let ana = member("ana");
		let answered = await start(context, ana, "Rephrase this.");
		expect(answered).toMatchObject({
			ok: false,
			code: "planner-not-attached",
			message: "No machine is connected.",
		});
		expect(plan.threads.size).toBe(0);
		expect(plan.chat.waiting).toEqual([]);
		expect(plan.chat.entries).toEqual([]);
		expect(working(broadcasts)).toHaveLength(0);
	});
});
