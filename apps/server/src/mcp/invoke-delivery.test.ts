/**
 * A keyed `invoke_planner` call records its start, and answers success, only once the instruction
 * reached a turn (its own turn started, or the person's turn running took it) or waits in line for
 * one, saved there. A hand-off a turn ending or a Stop leaves untaken waits in line; one a closing
 * Chat leaves untaken is refused, and a retry delivers it.
 */
import { describe, expect, spyOn, test } from "bun:test";

import * as Chat from "../chat/service";
import {
	harness,
	installJobCleanup,
	JOB,
	member,
	reopened,
	savedLine,
	socket,
	until,
} from "../chat/job.test-fixtures";
import { SteerUnsent } from "../harness/turn-errors";
import { MemoryMcpInvocationStore } from "../storage/memory/mcp-invocations";
import { IdempotentInvocations, invocationFingerprint, refusalOf, UNCONFIRMED } from "./invoke";

import type { Chat as Wire } from "@chopin/protocol";
import type { Lease } from "../storage/model";

installJobCleanup();

const BO = { id: "U_bo", login: "bo" };
const RESULT = { document: { id: "room", title: "Room", url: "https://chopin.test/room" } };
const UNAVAILABLE = { kind: "refused", code: "planner-unavailable" } as const;

/** `invoke_planner` under one idempotency key, delivered to the harness's Chat as `invokeRouted` does. */
function keyed(h: ReturnType<typeof harness>, instruction: string) {
	let store = new MemoryMcpInvocationStore({ channelExists: () => true, assertLease() {} });
	let scope = { userId: BO.id, channelId: "room", key: "hand-off" };
	let process = () => new IdempotentInvocations(store, () => ({}) as Lease, () => new Date());
	let invocations = process();
	return {
		invoke: () =>
			invocations.run(scope, invocationFingerprint({ instruction }, "room"), RESULT, async key => {
				let delivery = await key.reconcile(id => h.chat.entries.some(entry => entry.id === id));
				if (delivery === "idempotency-conflict") return { kind: "refused", code: delivery };
				let code = await Chat.invoke(
					h.context,
					BO,
					instruction,
					undefined,
					undefined,
					undefined,
					undefined,
					delivery,
				);
				return code ? { kind: "refused", code: refusalOf(code) } : { kind: "invoked", ...RESULT };
			}),
		/** A new process over the same storage and Chat, holding none of the calls' memory. */
		restart: () => {
			invocations = process();
		},
		/** Delivers to `next`, the Chat a new process opened, from now on. */
		reopen: (next: ReturnType<typeof harness>) => {
			h = next;
		},
		record: () => store.get(scope),
		posted: () => h.chat.entries.filter(entry => entry.text === instruction),
	};
}

test("an instruction that waits in line behind a job is answered and recorded at once, a stopping process keeps it, and the next process starts it without a retry posting it again", async () => {
	let h = harness();
	let instruction = "Do not lose this instruction.";
	let call = keyed(h, instruction);
	let job = Chat.job(h.context, JOB, "background job", "session");
	await until(() => h.prompts.length === 1);
	// The job's own write is under way, so it gives way only once that is done.
	let write = Promise.withResolvers<void>();
	h.chat.jobWriting = write.promise;
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	Chat.holdStarts();
	try {
		write.resolve();
		await job;
		await until(() => !h.chat.busy);
		await h.chat.running;
	} finally {
		Chat.holdStarts(false);
	}
	expect(h.prompts).toHaveLength(1);
	expect(h.chat.entries.some(entry => /did not read/.test(entry.text))).toBe(false);

	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	Chat.resume(h.context);
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction that reaches a stopping process whose Chat is idle waits in line, answered and recorded at once, and the next process starts it without a retry posting it again", async () => {
	let h = harness();
	let instruction = "Keep this for the next process.";
	let call = keyed(h, instruction);
	Chat.holdStarts();
	try {
		expect(await call.invoke()).toMatchObject({ kind: "invoked" });
		expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
		expect(await savedLine(h)).toEqual([instruction]);
		expect(h.prompts).toHaveLength(0);
	} finally {
		Chat.holdStarts(false);
	}

	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	Chat.resume(h.context);
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction that reaches a stopping process while a turn runs is not given to that turn: it waits in line, and the next process starts it", async () => {
	let h = harness();
	let instruction = "Hold this for a turn of its own.";
	let call = keyed(h, instruction);
	let prompts: string[] = [];
	let steered: string[] = [];
	let gate = Promise.withResolvers<void>();
	let session = {
		activeTools: ["read_plan"],
		async stream(prompt: string) {
			prompts.push(prompt);
			return {
				fullStream: (async function*() {
					yield* await gate.promise.then(() => []);
				})(),
			};
		},
		async steer(text: string) {
			steered.push(text);
		},
		async destroy() {
			gate.resolve();
		},
	};
	h.context.openPlannerSession = async () => ({ ok: true, value: session }) as never;
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => prompts.length === 1);
	Chat.holdStarts();
	try {
		expect(await call.invoke()).toMatchObject({ kind: "invoked" });
		expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
		expect(await savedLine(h)).toContain(instruction);
		gate.resolve();
		await until(() => !h.chat.busy);
		await h.chat.running;
		expect(prompts).toHaveLength(1);
	} finally {
		Chat.holdStarts(false);
	}
	expect(steered).toEqual([]);
	Chat.resume(h.context);
	await until(() => prompts.length === 2);
	expect(prompts[1]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction a stopping process can't save in line keeps nothing: its entry is saved only after its row", async () => {
	let h = harness();
	let instruction = "Save my row first.";
	let call = keyed(h, instruction);
	// What each save of the transcript held: an entry saved before its row would wait for a turn
	// no process starts, while a retry finds it posted and answers it was delivered.
	let saved: string[] = [];
	h.context.persist = async () => void saved.push(...h.chat.entries.map(entry => entry.text));
	h.line.put = async () => {
		throw new Error("storage unavailable");
	};
	Chat.holdStarts();
	try {
		await expect(call.invoke()).rejects.toThrow("storage unavailable");
	} finally {
		Chat.holdStarts(false);
	}
	expect(saved).not.toContain(instruction);
	expect(call.posted()).toHaveLength(0);
	expect(await savedLine(h)).toEqual([]);
});

test("an instruction whose running turn ends while it is saved, with a job taking the Chat, waits in line, and the job gives way to it", async () => {
	let h = harness();
	let instruction = "Read my instruction.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	let job = Chat.job(h.context, JOB, "background job", "session");
	let saving = Promise.withResolvers<void>();
	let resume = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async chat => {
		h.context.persist = persist;
		saving.resolve();
		await resume.promise;
		return persist(chat);
	};
	let first = call.invoke();
	await saving.promise;
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.chat.backgroundTurn).toBeDefined();
	resume.resolve();
	expect(await first).toMatchObject({ kind: "invoked" });
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(h.steered).toEqual([]);
	expect(await job).toMatchObject({ status: "preempted" });
	await until(() => h.prompts.length === 3);
	expect(h.prompts[2]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction is not given to a turn being stopped: it waits in line and starts its own once that turn ends", async () => {
	let h = harness();
	let instruction = "Read me before you stop.";
	let call = keyed(h, instruction);
	// A turn that ends only when let go, as one stopped on a remote machine can take a while to.
	let prompts: string[] = [];
	let steered: string[] = [];
	let gates: Array<PromiseWithResolvers<void>> = [];
	let session = {
		activeTools: ["read_plan"],
		async stream(prompt: string) {
			prompts.push(prompt);
			let gate = Promise.withResolvers<void>();
			gates.push(gate);
			return {
				fullStream: (async function*() {
					yield* await gate.promise.then(() => []);
				})(),
			};
		},
		async steer(text: string) {
			steered.push(text);
		},
		async destroy() {
			for (let gate of gates) gate.resolve();
		},
	};
	h.context.openPlannerSession = async () => ({ ok: true, value: session }) as never;
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => prompts.length === 1);
	let saving = Promise.withResolvers<void>();
	let resume = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async chat => {
		h.context.persist = persist;
		saving.resolve();
		await resume.promise;
		return persist(chat);
	};
	let first = call.invoke();
	await saving.promise;
	h.chat.turnController!.abort();
	resume.resolve();
	expect(await first).toMatchObject({ kind: "invoked" });
	expect(steered).toEqual([]);
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);

	gates[0]!.resolve();
	await until(() => prompts.length === 2);
	expect(prompts[1]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	for (let gate of gates) gate.resolve();
	await h.chat.running;
});

test("an instruction given to the person's turn running is recorded once that turn takes it", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(h.steered).toHaveLength(1);
	expect(h.steered[0]).toContain(instruction);
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(h.steered).toHaveLength(1);
	expect(h.prompts).toHaveLength(1);
});

/** What Chat says of @bo's instruction whose place in line couldn't be saved. */
const LINE_UNSAVED =
	"chopin did not read @bo's message: its place in line couldn't be saved. Send it again.";

test("an instruction the running turn's machine refuses unread, whose place in line can't be saved, is refused and not recorded, and a retry with its key delivers it, posting nothing more", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	// The running turn's machine refuses what it is given, unread: its turn had ended there.
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	let put = h.line.put.bind(h.line);
	h.line.put = async () => {
		throw new Error("the row can't be written now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call.invoke()).toEqual(UNAVAILABLE);
	} finally {
		logged.mockRestore();
		h.line.put = put;
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	expect(h.chat.queue).toEqual([]);
	expect(h.chat.entries.filter(entry => entry.text === LINE_UNSAVED)).toHaveLength(1);
	// Its row can be saved now: a retry with its key delivers it, as one never delivered, and it
	// waits in line for a turn of its own.
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction meant for the running turn that goes in line behind a message the turn couldn't take, whose place there can't be saved, hears it wasn't read, and its caller's hold is let go", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	// The running turn's machine answers @ana's next message only once let go: unread.
	let answered = Promise.withResolvers<void>();
	h.chat.agent!.steer = async () => {
		await answered.promise;
		throw new SteerUnsent("The turn has ended.");
	};
	await Chat.send(h.context, socket(), member("@chopin keep it short"));
	// @bo's instruction, for the running turn, is being saved meanwhile.
	let persist = h.context.persist;
	let saving = Promise.withResolvers<void>();
	let saved = Promise.withResolvers<void>();
	h.context.persist = async () => {
		h.context.persist = persist;
		saving.resolve();
		await saved.promise;
	};
	let entryId = crypto.randomUUID();
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		if (row.entryId === entryId) throw new Error("the row can't be written now");
		return await put(lease, row);
	};
	let told: string[] = [];
	let settled = 0;
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = Chat.invoke(
			h.context,
			BO,
			"Also check the appendix.",
			undefined,
			undefined,
			() => settled++,
			undefined,
			{ entryId, delivered: outcome => told.push(outcome) },
		);
		await saving.promise;
		// @ana's message falls into line, so the instruction goes in line behind it once saved.
		answered.resolve();
		await until(() => h.chat.queue.length === 1);
		saved.resolve();
		expect(await invoking).toBeUndefined();
		await until(() => told.length === 1);
	} finally {
		answered.resolve();
		saved.resolve();
		logged.mockRestore();
	}
	expect(told).toEqual(["unread"]);
	expect(settled).toBe(1);
	expect(h.chat.queue.map(item => item.text)).toEqual(["keep it short"]);
	expect(h.chat.entries.filter(entry => entry.text === LINE_UNSAVED)).toHaveLength(1);
});

/**
 * A person's turn running whose machine answers @ana's next message only once `answer` lets it, and
 * then unread, as a turn that had ended there; that message sent.
 */
async function steeredUnread(h: ReturnType<typeof harness>) {
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	let answered = Promise.withResolvers<void>();
	h.chat.agent!.steer = async () => {
		await answered.promise;
		throw new SteerUnsent("The turn has ended.");
	};
	await Chat.send(h.context, socket(), member("@chopin keep it short"));
	return { answer: () => answered.resolve() };
}

/** Holds the next save of `h`'s transcript until `release`, once `saving` says it was asked for. */
function holdSave(h: ReturnType<typeof harness>) {
	let persist = h.context.persist;
	let saving = Promise.withResolvers<void>();
	let saved = Promise.withResolvers<void>();
	h.context.persist = async () => {
		h.context.persist = persist;
		saving.resolve();
		await saved.promise;
	};
	return { saving: saving.promise, release: () => saved.resolve() };
}

for (let key of [false, true]) {
	test(`an instruction meant for the running turn that goes in line behind a message the turn couldn't take, ${key ? "under an idempotency key" : "with no key"}, waits there with its row`, async () => {
		let h = harness();
		let instruction = "Also check the appendix.";
		let call = keyed(h, instruction);
		let { answer } = await steeredUnread(h);
		// The instruction, for the running turn, is being saved meanwhile.
		let save = holdSave(h);
		let invoking = key
			? call.invoke()
			: Chat.invoke(h.context, BO, instruction).then(code =>
				code ? { kind: "refused", code } : { kind: "invoked" }
			);
		try {
			await save.saving;
			// @ana's message falls into line, so the instruction goes in line behind it once saved.
			answer();
			await until(() => h.chat.queue.length === 1);
			save.release();
			expect(await invoking).toMatchObject({ kind: "invoked" });
		} finally {
			answer();
			save.release();
		}
		await until(() => h.chat.queue.length === 2);
		expect(h.chat.queue.map(item => item.text)).toEqual(["keep it short", instruction]);
		let posted = call.posted()[0]!;
		expect(posted.queued?.position).toBe(2);
		expect((await h.line.list("room")).map(row => row.entryId)).toContain(posted.id);
	});
}

test("an instruction in line whose document is archived while its row is being saved, which then saves, is refused: it wasn't read", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Its row in line is being saved, and saves only once the document is being archived.
	let saving = Promise.withResolvers<void>();
	let written = Promise.withResolvers<void>();
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		if (call.posted().some(entry => entry.id === row.entryId)) {
			saving.resolve();
			await written.promise;
		}
		return await put(lease, row);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = call.invoke();
		await saving.promise;
		expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
		let archiving = Chat.letGoQueued(h.context, "archived");
		await until(() => h.chat.queue.length === 0);
		written.resolve();
		expect(await invoking).toEqual(UNAVAILABLE);
		await archiving;
	} finally {
		written.resolve();
		logged.mockRestore();
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	expect(h.prompts).toHaveLength(1);
	expect(await h.line.list("room")).not.toContainEqual(
		expect.objectContaining({ entryId: call.posted()[0]!.id }),
	);
});

test("an instruction whose row in line is saved but whose place in the transcript isn't is refused, said unread with the next save, and a retry with its key delivers it again", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	// What was last saved, as storage would keep it.
	let saved: Wire.Entry[] = [];
	let failNext = false;
	h.context.persist = async () => {
		if (failNext) {
			failNext = false;
			throw new Error("the transcript can't be written now");
		}
		saved = structuredClone(h.chat.entries);
	};
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Its row in line saves; the save of its place in the transcript that follows fails.
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		await put(lease, row);
		if (call.posted().some(entry => entry.id === row.entryId)) failNext = true;
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call.invoke()).toEqual(UNAVAILABLE);
	} finally {
		logged.mockRestore();
		h.line.put = put;
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	expect(h.chat.queue).toEqual([]);
	// Its row, saved, is let go with it.
	let id = call.posted()[0]!.id;
	await until(() => ![...h.line.rows.values()].some(row => row.entryId === id));
	// The next save says so, and a process that opens what was saved finds nothing waiting.
	expect(saved.filter(entry => entry.text === LINE_UNSAVED)).toHaveLength(1);
	// (It sends back the turn that was running, as a process that stopped under it would.)
	let waiting = async () =>
		Chat.restore(structuredClone(saved), false, await h.line.list("room")).queue.map(item =>
			item.text
		);
	expect(await waiting()).toEqual(["first turn"]);
	// A retry with its key delivers it again, and it waits in line, saved there.
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	expect(await waiting()).toEqual(["first turn", instruction]);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction whose turn the line started while its place there was being saved, which then failed, is recorded as reached, and nothing says it wasn't read", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Its place in line is being saved, and fails only once its turn has started.
	let saving = Promise.withResolvers<void>();
	let failing = Promise.withResolvers<void>();
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		if (!call.posted().some(entry => entry.id === row.entryId)) return await put(lease, row);
		saving.resolve();
		await failing.promise;
		throw new Error("the row can't be written now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = call.invoke();
		await saving.promise;
		expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
		// The running turn ends: the line starts the instruction.
		h.emit("session.idle");
		await until(() => h.prompts.length === 2);
		failing.resolve();
		expect(await invoking).toMatchObject({ kind: "invoked" });
	} finally {
		failing.resolve();
		logged.mockRestore();
	}
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(h.prompts[1]).toContain(instruction);
	expect(h.chat.entries.some(entry => entry.text === LINE_UNSAVED)).toBe(false);
});

test("an instruction whose turn the line started while its place there was being saved, both of which then fail, is refused: it wasn't read", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Its place in line is being saved, and fails only once its turn's start is being saved too.
	let saving = Promise.withResolvers<void>();
	let failing = Promise.withResolvers<void>();
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		if (!call.posted().some(entry => entry.id === row.entryId)) return await put(lease, row);
		saving.resolve();
		await failing.promise;
		throw new Error("the row can't be written now");
	};
	let starting = Promise.withResolvers<void>();
	let startSaved = Promise.withResolvers<void>();
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = call.invoke();
		await saving.promise;
		// The running turn ends: the line starts the instruction, and its start's save is held, then
		// fails.
		let persist = h.context.persist;
		h.context.persist = async (...args) => {
			if (call.posted()[0]?.queued?.started === undefined) return await persist(...args);
			h.context.persist = persist;
			starting.resolve();
			await startSaved.promise;
			throw new Error("the transcript can't be written now");
		};
		h.emit("session.idle");
		await starting.promise;
		failing.resolve();
		expect(
			await Promise.race([invoking.then(() => "answered"), Bun.sleep(20).then(() => "waiting")]),
		)
			.toBe("waiting");
		startSaved.resolve();
		expect(await invoking).toEqual(UNAVAILABLE);
	} finally {
		failing.resolve();
		startSaved.resolve();
		logged.mockRestore();
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	expect(h.prompts).toHaveLength(1);
});

test("an instruction whose turn started from the line, its start not recorded, is not run again by a retry with its key in the next process", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	// The running turn takes nothing mid-run: the instruction waits in line, and its start can't be
	// recorded.
	h.context.steers = () => false;
	let complete = spyOn(MemoryMcpInvocationStore.prototype, "complete").mockImplementationOnce(
		() => Promise.reject(new Error("the record can't be written now")),
	);
	try {
		await expect(call.invoke()).rejects.toThrow("the record can't be written now");
	} finally {
		complete.mockRestore();
	}
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	// The running turn ends, and the line starts it.
	h.emit("session.idle");
	await until(() => h.prompts.length === 2);
	expect(h.prompts[1]).toContain(instruction);
	// A retry with its key, in the next process, records it and runs nothing more.
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect((await call.record())?.invokedAt).toBeInstanceOf(Date);
	expect(h.chat.queue).toEqual([]);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
	await Bun.sleep(10);
	expect(h.prompts).toHaveLength(2);
	expect(h.steered).toEqual([]);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction the running turn's machine refuses unread as its document is being archived is refused: it wasn't read", async () => {
	let h = harness();
	let call = keyed(h, "Also check the appendix.");
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	let answered = Promise.withResolvers<void>();
	h.chat.agent!.steer = async () => {
		await answered.promise;
		throw new SteerUnsent("The turn has ended.");
	};
	try {
		let invoking = call.invoke();
		await until(() => (h.chat.deliveries?.size ?? 0) === 1);
		await Chat.letGoQueued(h.context, "archived");
		answered.resolve();
		expect(await invoking).toEqual(UNAVAILABLE);
	} finally {
		answered.resolve();
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	expect(h.chat.queue).toEqual([]);
});

test("an instruction whose turn the line started while its place there was being saved, whose start is saved as its Chat closes, is let go by that turn's end, not waited on", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Its place in line is being saved, and fails.
	let saving = Promise.withResolvers<void>();
	let failing = Promise.withResolvers<void>();
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		if (!call.posted().some(entry => entry.id === row.entryId)) return await put(lease, row);
		saving.resolve();
		await failing.promise;
		throw new Error("the row can't be written now");
	};
	let starting = Promise.withResolvers<void>();
	let startSaved = Promise.withResolvers<void>();
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = call.invoke();
		await saving.promise;
		// The running turn ends: the line starts the instruction, and its start's save is held.
		let persist = h.context.persist;
		h.context.persist = async (...args) => {
			if (call.posted()[0]?.queued?.started === undefined) return await persist(...args);
			h.context.persist = persist;
			starting.resolve();
			await startSaved.promise;
			return await persist(...args);
		};
		h.emit("session.idle");
		await starting.promise;
		// The Chat closes; then the start is saved, and the place in line fails.
		let closing = Chat.close(h.chat);
		await until(() => h.chat.closed);
		startSaved.resolve();
		failing.resolve();
		expect(await invoking).toEqual(UNAVAILABLE);
		// What gave the instruction to the line ends, and the close isn't held up by it.
		expect(
			await Promise.race([h.chat.giving.then(() => "ended"), Bun.sleep(300).then(() => "held")]),
		).toBe("ended");
		await closing;
	} finally {
		failing.resolve();
		startSaved.resolve();
		logged.mockRestore();
	}
	expect(h.prompts).toHaveLength(1);
	// The process that opens what the close left finds it let go, said once, with nothing waiting or
	// running for it; a retry with its key there delivers it, once, without posting it again.
	let next = await reopened(h);
	expect(next.chat.entries.filter(entry => entry.text === LINE_UNSAVED)).toHaveLength(1);
	expect(next.chat.entries.at(-1)?.turnFailure).toBeUndefined();
	expect(next.chat.queue).toEqual([]);
	call.reopen(next);
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	await until(() => next.prompts.length === 1);
	expect(next.prompts[0]).toContain(instruction);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction whose place in line isn't saved, and whose notice saying so isn't either, after another save kept its place, is told it may have been read, and its row stays for the next process to run it once", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	// What was last saved, as storage would keep it.
	let saved: Wire.Entry[] = [];
	let persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	h.context.persist = persist;
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// Once its row is saved, another change's save lands with its place, then its own save of that
	// place fails, and so does the save of the notice that follows.
	let put = h.line.put.bind(h.line);
	h.line.put = async (lease, row) => {
		await put(lease, row);
		if (!call.posted().some(entry => entry.id === row.entryId)) return;
		let fails = 0;
		h.context.persist = async () => {
			if (fails++ === 0) await persist();
			if (fails === 2) h.context.persist = persist;
			throw new Error("the transcript can't be written now");
		};
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call.invoke()).toEqual({ ...UNAVAILABLE, message: UNCONFIRMED });
	} finally {
		logged.mockRestore();
		h.line.put = put;
	}
	// Its row stays: what was saved has it waiting.
	let id = call.posted()[0]!.id;
	await Bun.sleep(10);
	expect([...h.line.rows.values()].map(row => row.entryId)).toContain(id);
	// Killed then: the next process runs it once, after the turn the process before cut off.
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	next.emit("session.idle");
	await until(() => next.prompts.length === 2);
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toHaveLength(1);
	// A retry with its key there sends nothing again.
	call.reopen(next);
	call.restart();
	expect(await call.invoke()).toEqual({ ...UNAVAILABLE, message: UNCONFIRMED });
	expect(call.posted()).toHaveLength(1);
});

test("an instruction whose place in line is being saved as its Chat closes is told how that went once it is, and the Chat opened next runs it once", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// What was last saved, as storage would keep it; the save of its place in line is held.
	let saved = structuredClone(h.chat.entries);
	let saving = Promise.withResolvers<void>();
	let hold = Promise.withResolvers<void>();
	let held = false;
	h.context.persist = async () => {
		if (!held && call.posted()[0]?.queued?.position !== undefined) {
			held = true;
			saving.resolve();
			await hold.promise;
		}
		saved = structuredClone(h.chat.entries);
	};
	try {
		let invoking = call.invoke();
		await saving.promise;
		// The Chat closes while that save is under way, which then lands.
		let closing = Chat.close(h.chat);
		await until(() => h.chat.closed);
		hold.resolve();
		await closing;
		// Saved there as the close went on: it reached a turn of its own, in the Chat opened next.
		expect(await invoking).toMatchObject({ kind: "invoked" });
	} finally {
		hold.resolve();
	}
	// The Chat opened next has it waiting, saved, and runs it once; a retry with its key sends nothing
	// again.
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	Chat.resume(next.context);
	await until(() => next.prompts.some(prompt => prompt.includes(instruction)));
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toHaveLength(1);
	call.reopen(next);
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	await Bun.sleep(10);
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toHaveLength(1);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction given to a turn whose session is still opening as its Chat closes, its caller told it wasn't read, isn't kept for the Chat opened next, and a retry with its key there runs it once", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		// The document's last save comes after the close.
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	expect((await call.record())?.invokedAt).toBeUndefined();
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	expect(next.chat.queue.map(item => item.text)).not.toContain(instruction);
	Chat.resume(next.context);
	await Bun.sleep(10);
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toEqual([]);
	// Chat says it may not have been read, as nothing read it.
	let id = call.posted()[0]!.id;
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);
	// Its caller asks again, with its key, and it runs once there; Chat no longer says it may not have
	// been read.
	call.reopen(next);
	call.restart();
	await until(() => !next.chat.busy);
	let before = next.frames.length;
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	await until(() => next.prompts.some(prompt => prompt.includes(instruction)));
	await Bun.sleep(10);
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toHaveLength(1);
	expect(call.posted()).toHaveLength(1);
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBeUndefined();
	// Everyone in the room is told so, as its turn's start is saved.
	let shown = next.frames
		.slice(before)
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === id);
	expect(shown.at(-1)).toBeDefined();
	expect(shown.at(-1)?.unconfirmed).toBeUndefined();
});

test("an instruction said maybe unread, whose caller's retry can't be put in line, is still said maybe unread", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);
	// A turn of someone else's runs there, which takes nothing mid-run, so the retry goes in line,
	// where its row can't be written.
	next.context.steers = () => false;
	await Chat.send(next.context, socket(), member("@chopin another turn"));
	await until(() => next.prompts.length === 1);
	let put = next.line.put.bind(next.line);
	next.line.put = async (lease, row) => {
		if (row.entryId === id) throw new Error("the row can't be written now");
		return await put(lease, row);
	};
	call.restart();
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(call.invoke()).rejects.toThrow("the row can't be written now");
	} finally {
		logged.mockRestore();
		next.line.put = put;
	}
	expect(next.chat.queue).toEqual([]);
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);
	let shown = next.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === id);
	expect(shown.every(entry => entry.unconfirmed === true)).toBe(true);
});

test("an instruction said maybe unread, whose caller's retry is given to a turn that hasn't taken it yet, is still marked as maybe unread in any save made meanwhile", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	let stored = structuredClone(next.chat.entries);
	next.context.persist = async () => {
		stored = structuredClone(next.chat.entries);
	};
	// A turn runs there, and its machine takes the retried instruction only once let go.
	await Chat.send(next.context, socket(), member("@chopin another turn"));
	await until(() => next.prompts.length === 1);
	let steering = Promise.withResolvers<void>();
	let answered = Promise.withResolvers<void>();
	next.chat.agent!.steer = async () => {
		steering.resolve();
		await answered.promise;
	};
	call.restart();
	let invoking = call.invoke();
	try {
		await steering.promise;
		// Another change saves meanwhile; the process is killed before anything more.
		await next.context.persist();
		let restored = Chat.restore(structuredClone(stored), false, await next.line.list("room"));
		expect(restored.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);
	} finally {
		answered.resolve();
	}
	expect(await invoking).toMatchObject({ kind: "invoked" });
});

test("an instruction its caller retried, stored waiting with its row while still marked as given and said maybe unread, waits after a restart and is no longer said so", () => {
	let entry = {
		id: "retried",
		author: { kind: "member", handle: "bo" },
		text: "Also check the appendix.",
		ts: 0,
		turnGiven: true,
		unconfirmed: true,
		queued: { rev: 2, position: 1 },
	} as Wire.Entry;
	let row = {
		channelId: "room",
		thread: "",
		entryId: "retried",
		userId: BO.id,
		handle: BO.login,
		invoked: true,
		createdAt: new Date(),
	};
	let restored = Chat.restore([entry], false, [row]);
	expect(restored.queue.map(item => item.entry)).toEqual(["retried"]);
	expect(restored.entries[0]?.unconfirmed).toBeUndefined();
	expect(restored.entries[0]).not.toHaveProperty("turnGiven");
});

test("an instruction said maybe unread, retried, whose turn's machine says it took it only after that turn ended, is no longer said maybe unread after a restart", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	let stored = structuredClone(next.chat.entries);
	next.context.persist = async () => {
		stored = structuredClone(next.chat.entries);
	};
	await Chat.send(next.context, socket(), member("@chopin a new turn"));
	await until(() => next.prompts.length === 1);
	// The turn's machine says it took the retried instruction only once that turn has ended.
	let steering = Promise.withResolvers<void>();
	let accepted = Promise.withResolvers<void>();
	next.chat.agent!.steer = async () => {
		steering.resolve();
		await accepted.promise;
	};
	call.restart();
	let invoking = call.invoke();
	try {
		await steering.promise;
		next.emit("session.idle");
		await until(() => !next.chat.busy);
	} finally {
		accepted.resolve();
	}
	expect(await invoking).toMatchObject({ kind: "invoked" });
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBeUndefined();
	// Everyone in the room is told so.
	let shown = next.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === id);
	expect(shown.at(-1)).toBeDefined();
	expect(shown.at(-1)?.unconfirmed).toBeUndefined();
	// Killed then, with nothing else saved since: what was saved says so too.
	let again = Chat.restore(structuredClone(stored), false, await next.line.list("room"));
	expect(again.entries.find(entry => entry.id === id)?.unconfirmed).toBeUndefined();
});

test("an instruction waiting in line, its start not recorded, is still waiting after a retry with its key, once", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.context.steers = () => false;
	let complete = spyOn(MemoryMcpInvocationStore.prototype, "complete").mockImplementationOnce(
		() => Promise.reject(new Error("the record can't be written now")),
	);
	try {
		await expect(call.invoke()).rejects.toThrow("the record can't be written now");
	} finally {
		complete.mockRestore();
	}
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	// A retry with its key, in the next process, while it still waits: it isn't put in line again.
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(h.chat.queue.map(item => item.text)).toEqual([instruction]);
	expect(call.posted()).toHaveLength(1);
});

test("an instruction said maybe unread, whose retry under its key is put in line, stored waiting with its row by another save before its own, waits after a restart and isn't said maybe unread", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	// A turn of someone else's runs there that takes nothing mid-run, so the retry goes in line.
	next.context.steers = () => false;
	await Chat.send(next.context, socket(), member("@chopin another turn"));
	await until(() => next.prompts.length === 1);
	let stored = structuredClone(next.chat.entries);
	next.context.persist = async () => {
		stored = structuredClone(next.chat.entries);
	};
	// Another change saves while its row is written; the process is killed once the row is saved,
	// before its own save of its place.
	let put = next.line.put.bind(next.line);
	let restoredThen: ReturnType<typeof Chat.restore> | undefined;
	next.line.put = async (lease, row) => {
		if (row.entryId === id) await next.context.persist();
		await put(lease, row);
		if (row.entryId === id) {
			restoredThen = Chat.restore(structuredClone(stored), false, await next.line.list("room"));
		}
	};
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(restoredThen?.queue.map(item => item.entry)).toContain(id);
	expect(restoredThen?.entries.find(entry => entry.id === id)?.unconfirmed).toBeUndefined();
});

test("an instruction said maybe unread, whose retry under its key falls into line as the turn it was given to had ended, isn't said maybe unread once its place there is saved", async () => {
	let h = harness();
	let instruction = "Read this when you can.";
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	// A turn runs there whose machine refuses the retried instruction unread: it goes in line.
	await Chat.send(next.context, socket(), member("@chopin another turn"));
	await until(() => next.prompts.length === 1);
	next.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	call.restart();
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(next.chat.queue.map(item => item.entry)).toEqual([id]);
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBeUndefined();
	let shown = next.frames
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === id);
	expect(shown.at(-1)?.unconfirmed).toBeUndefined();
});

test("an instruction whose place in line is still being saved when its closing Chat stops waiting for it is told it may have been read", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	// The save of its place in line is held past the close's wait.
	let saving = Promise.withResolvers<void>();
	let hold = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async (...args) => {
		if (call.posted()[0]?.queued?.position !== undefined) {
			h.context.persist = persist;
			saving.resolve();
			await hold.promise;
		}
		return await persist(...args);
	};
	try {
		let invoking = call.invoke();
		await saving.promise;
		await Chat.close(h.chat);
		expect(await invoking).toEqual({ ...UNAVAILABLE, message: UNCONFIRMED });
	} finally {
		hold.resolve();
	}
});

test("an instruction in line whose start is saved as its Chat closes lets its caller's hold go, its turn never beginning there", async () => {
	let h = harness();
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	// The running turn takes nothing mid-run: the instruction waits in line.
	h.context.steers = () => false;
	let entryId = crypto.randomUUID();
	let settled = 0;
	expect(
		await Chat.invoke(
			h.context,
			BO,
			"Also check the appendix.",
			undefined,
			undefined,
			() => settled++,
			undefined,
			{ entryId },
		),
	).toBeUndefined();
	expect(h.chat.queue.map(item => item.entry)).toEqual([entryId]);
	// The running turn ends; the line starts the instruction, and its start's save is held.
	let starting = Promise.withResolvers<void>();
	let startSaved = Promise.withResolvers<void>();
	let persist = h.context.persist;
	h.context.persist = async (...args) => {
		let entry = h.chat.entries.find(value => value.id === entryId);
		if (entry?.queued?.started === undefined) return await persist(...args);
		h.context.persist = persist;
		starting.resolve();
		await startSaved.promise;
		return await persist(...args);
	};
	let beforeClose = 0;
	try {
		h.emit("session.idle");
		await starting.promise;
		beforeClose = h.frames.length;
		let closing = Chat.close(h.chat);
		await until(() => h.chat.closed);
		startSaved.resolve();
		await closing;
	} finally {
		startSaved.resolve();
	}
	await Bun.sleep(10);
	expect(settled).toBe(1);
	expect(h.prompts).toHaveLength(1);
	expect(
		h.frames
			.slice(beforeClose)
			.filter(frame => frame.kind === "chat:message" && (frame.entry as Wire.Entry).id === entryId),
	).toEqual([]);
});

/**
 * An instruction its caller was told, as its Chat closed, that no turn read it, then said maybe unread
 * in the Chat opened next (`next`), whose saves `stored` keeps; its caller (`call`) now asks there.
 */
async function saidMaybeUnread(instruction: string) {
	let h = harness();
	let call = keyed(h, instruction);
	let opening = Promise.withResolvers<void>();
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (...args) => {
		await opening.promise;
		return open(...args);
	};
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	try {
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await until(() => h.chat.deliveries?.size === 1);
		let closing = Chat.close(h.chat);
		expect(await first).toEqual(UNAVAILABLE);
		opening.resolve();
		await closing;
		await h.context.persist();
	} finally {
		opening.resolve();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	let id = call.posted()[0]!.id;
	call.reopen(next);
	call.restart();
	let store = { saved: structuredClone(next.chat.entries) };
	next.context.persist = async () => {
		store.saved = structuredClone(next.chat.entries);
	};
	return { next, call, id, store };
}

for (let how of ["its settlement can't be saved", "that turn didn't get to its end"] as const) {
	test(`an instruction retried under its key, whose turn's machine says it took it only after that turn ended, where ${how}, is told it may have been read`, async () => {
		let { next, call, id, store } = await saidMaybeUnread("Read this when you can.");
		await Chat.send(next.context, socket(), member("@chopin a new turn"));
		await until(() => next.prompts.length === 1);
		let steering = Promise.withResolvers<void>();
		let accepted = Promise.withResolvers<void>();
		next.chat.agent!.steer = async () => {
			steering.resolve();
			await accepted.promise;
		};
		let logged = spyOn(console, "error").mockImplementation(() => {});
		let invoking = call.invoke();
		try {
			await steering.promise;
			if (how === "that turn didn't get to its end") {
				next.emit("session.error", { message: "503 Service Unavailable" });
			} else next.emit("session.idle");
			await until(() => !next.chat.busy);
			if (how === "its settlement can't be saved") {
				next.context.persist = async () => {
					throw new Error("the transcript can't be written now");
				};
			}
		} finally {
			accepted.resolve();
		}
		try {
			expect(await invoking).toEqual({ ...UNAVAILABLE, message: UNCONFIRMED });
		} finally {
			logged.mockRestore();
		}
		// What was last saved says it may not have been read, as its caller was told.
		let again = Chat.restore(structuredClone(store.saved), false, await next.line.list("room"));
		expect(again.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);
	});
}

test("an instruction said maybe unread, whose retried turn can't save that it is running, isn't announced as confirmed to the room", async () => {
	let { next, call, id } = await saidMaybeUnread("Read this when you can.");
	await until(() => !next.chat.busy);
	let before = next.frames.length;
	let persist = next.context.persist;
	let failed = false;
	next.context.persist = async () => {
		if (!failed) {
			failed = true;
			throw new Error("the transcript can't be written now");
		}
		return await persist();
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call.invoke()).toMatchObject({ kind: "invoked" });
		await until(() => next.prompts.some(prompt => prompt.includes("Read this when you can.")));
	} finally {
		logged.mockRestore();
	}
	let shown = next.frames
		.slice(before)
		.filter(frame => frame.kind === "chat:message")
		.map(frame => frame.entry as Wire.Entry)
		.filter(entry => entry.id === id);
	expect(shown).toEqual([]);
});

test("an instruction retried into line whose place in the transcript can't be saved restores maybe-unread only when it was said so before", async () => {
	// Previously said maybe unread: row saves, transcript save throws -> maybe-unread is restored.
	let { next, call, id } = await saidMaybeUnread("Read this when you can.");
	next.context.steers = () => false;
	await Chat.send(next.context, socket(), member("@chopin another turn"));
	await until(() => next.prompts.length === 1);
	next.context.persist = async () => {
		throw new Error("the transcript can't be written now");
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(call.invoke()).rejects.toThrow("the transcript can't be written now");
	} finally {
		logged.mockRestore();
	}
	expect(next.chat.entries.find(entry => entry.id === id)?.unconfirmed).toBe(true);

	// Previously let go unread (never said maybe unread): row saves, transcript save throws -> still not marked maybe unread.
	let h = harness();
	let instruction = "Also check the appendix.";
	let freshCall = keyed(h, instruction);
	await Chat.send(h.context, socket(), member("@chopin first turn"));
	await until(() => h.prompts.length === 1);
	h.chat.agent!.steer = () => Promise.reject(new SteerUnsent("The turn has ended."));
	let put = h.line.put.bind(h.line);
	h.line.put = async () => {
		throw new Error("the row can't be written now");
	};
	let logged2 = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await freshCall.invoke()).toEqual(UNAVAILABLE);
	} finally {
		logged2.mockRestore();
		h.line.put = put;
	}
	let freshId = freshCall.posted()[0]!.id;
	expect(h.chat.entries.find(entry => entry.id === freshId)?.unconfirmed).toBeUndefined();
	h.context.steers = () => false;
	h.context.persist = async () => {
		throw new Error("the transcript can't be written now");
	};
	let logged3 = spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(freshCall.invoke()).rejects.toThrow("the transcript can't be written now");
	} finally {
		logged3.mockRestore();
	}
	expect(h.chat.entries.find(entry => entry.id === freshId)?.unconfirmed).toBeUndefined();
});

test("an instruction meant for the running turn that goes in line behind a message the turn couldn't take, as a turn persistence failure closes its Chat while its place there is saved, is told once saved and runs once next", async () => {
	let h = harness();
	let instruction = "Also check the appendix.";
	let call = keyed(h, instruction);
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		saved = structuredClone(h.chat.entries);
	};
	let { answer } = await steeredUnread(h);
	// First hold invoke's initial entry save until @ana's message falls into line ahead of it.
	let entrySaving = Promise.withResolvers<void>();
	let entrySaved = Promise.withResolvers<void>();
	let placeSaving = Promise.withResolvers<void>();
	let placeSaved = Promise.withResolvers<void>();
	let stage = 0;
	h.context.persist = async () => {
		if (stage === 0 && call.posted().length === 1 && call.posted()[0]?.queued === undefined) {
			stage = 1;
			entrySaving.resolve();
			await entrySaved.promise;
			saved = structuredClone(h.chat.entries);
			return;
		}
		if (stage === 1 && call.posted()[0]?.queued?.position !== undefined) {
			stage = 2;
			placeSaving.resolve();
			await placeSaved.promise;
			saved = structuredClone(h.chat.entries);
			return;
		}
		if (stage === 2) {
			stage = 3;
			throw new Error("the turn end can't be written now");
		}
		saved = structuredClone(h.chat.entries);
	};
	let logged = spyOn(console, "error").mockImplementation(() => {});
	try {
		let invoking = call.invoke();
		await entrySaving.promise;
		answer();
		await until(() => h.chat.queue.length === 1);
		entrySaved.resolve();
		await placeSaving.promise;
		// The running turn ends and its persistence fails, closing the Chat while lineUpSaved is saving
		// the instruction's place in line; the caller stays pending until the place save lands.
		h.emit("session.idle");
		await until(() => h.chat.closed);
		expect(
			await Promise.race([invoking.then(() => "answered"), Bun.sleep(20).then(() => "waiting")]),
		).toBe("waiting");
		placeSaved.resolve();
		expect(await invoking).toMatchObject({ kind: "invoked" });
	} finally {
		answer();
		entrySaved.resolve();
		placeSaved.resolve();
		logged.mockRestore();
	}
	let next = await reopened({ ...h, chat: { ...h.chat, entries: saved } } as typeof h);
	Chat.resume(next.context);
	await until(() => next.prompts.length === 1);
	next.emit("session.idle");
	await until(() => next.prompts.some(prompt => prompt.includes(instruction)));
	next.emit("session.idle");
	await until(() => !next.chat.busy);
	await Bun.sleep(10);
	expect(next.chat.queue).toEqual([]);
	expect(next.prompts.filter(prompt => prompt.includes(instruction))).toHaveLength(1);
});

/**
 * Asserts the call waits on a hand-off the Chat holds, then that `shutdown` tells it its instruction
 * reached no turn, leaving nothing in the Chat still waiting.
 */
async function toldOnShutdown(
	h: ReturnType<typeof harness>,
	first: Promise<unknown>,
	shutdown: () => Promise<void>,
	answer: unknown = UNAVAILABLE,
): Promise<void> {
	expect(await Promise.race([first, Bun.sleep(20).then(() => "waiting")])).toBe("waiting");
	expect(h.chat.deliveries?.size).toBe(1);
	await shutdown();
	expect(await first).toEqual(answer);
	expect(h.chat.deliveries?.size ?? 0).toBe(0);
}

test("an instruction waiting in line behind a job whose last save fails was already answered, stays in the line as saved, and a retry posts nothing more", async () => {
	let h = harness();
	let instruction = "Read me after the background job.";
	let call = keyed(h, instruction);
	let job = Chat.job(h.context, JOB, "background job", "session");
	await until(() => h.prompts.length === 1);
	let write = Promise.withResolvers<void>();
	h.chat.jobWriting = write.promise;
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	let saved = structuredClone(h.chat.entries);
	h.context.persist = async () => {
		throw new Error("database temporarily unavailable");
	};
	write.resolve();
	await job;
	await h.chat.running;
	expect(h.chat.closed).toBe(true);
	expect(await call.invoke()).toMatchObject({ kind: "invoked" });
	expect(call.posted()).toHaveLength(1);
	expect(
		Chat.restore(saved, false, await h.line.list("room")).queue.map(item => item.text),
	).toEqual([instruction]);
	expect(h.chat.deliveries?.size ?? 0).toBe(0);
});

describe("every way a Chat stops starting turns tells the instructions waiting on it", () => {
	test("closing the Chat with an instruction given to a turn whose session is still opening", async () => {
		let h = harness();
		let call = keyed(h, "Read this when you can.");
		let opening = Promise.withResolvers<void>();
		let open = h.context.openPlannerSession!;
		h.context.openPlannerSession = async (...args) => {
			await opening.promise;
			return open(...args);
		};
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => !!h.chat.steering);
		let first = call.invoke();
		await toldOnShutdown(h, first, async () => {
			// Closing waits for the turn to end, which its session opening holds up.
			let closing = Chat.close(h.chat);
			await first;
			opening.resolve();
			await closing;
		});
	});

	test("closing the Chat while the turn an instruction was steered to has not confirmed it", async () => {
		let h = harness();
		let call = keyed(h, "Read this now.");
		let steering = Promise.withResolvers<void>();
		let session = {
			activeTools: ["read_plan"],
			async stream() {
				return { fullStream: (async function*() {})() };
			},
			// The machine never answers.
			steer: () => {
				steering.resolve();
				return new Promise<void>(() => {});
			},
			async destroy() {},
		};
		let stream = Promise.withResolvers<void>();
		session.stream = async () => ({
			fullStream: (async function*() {
				yield* await stream.promise.then(() => []);
			})(),
		});
		h.context.openPlannerSession = async () => ({ ok: true, value: session }) as never;
		await Chat.send(h.context, socket(), member("@chopin first turn"));
		await until(() => h.chat.busy && !!h.chat.steering);
		let first = call.invoke();
		await steering.promise;
		await toldOnShutdown(h, first, async () => {
			let closing = Chat.close(h.chat);
			await first;
			stream.resolve();
			await closing;
		}, { kind: "refused", code: "planner-unavailable", message: UNCONFIRMED });
		expect((await call.record())?.uncertainAt).toBeInstanceOf(Date);
	});

	test("closing the Chat, or a stopping process, with an instruction waiting in line: its caller was answered as it was saved there, and nothing is left waiting", async () => {
		for (let stop of ["close", "stopping"] as const) {
			let h = harness();
			let call = keyed(h, "Wait for the job.");
			let job = Chat.job(h.context, JOB, "background job", "session");
			await until(() => h.prompts.length === 1);
			let write = Promise.withResolvers<void>();
			h.chat.jobWriting = write.promise;
			expect(await call.invoke()).toMatchObject({ kind: "invoked" });
			expect(h.chat.deliveries?.size ?? 0).toBe(0);
			if (stop === "close") await Chat.close(h.chat);
			else Chat.holdStarts();
			try {
				write.resolve();
				await job;
				await h.chat.running;
			} finally {
				Chat.holdStarts(false);
			}
			expect(h.chat.entries.some(entry => /did not read/.test(entry.text))).toBe(false);
			expect(await savedLine(h)).toEqual(["Wait for the job."]);
		}
	});
});
