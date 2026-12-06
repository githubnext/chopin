/**
 * A keyed `invoke_planner` call records its start, and answers success, only once the instruction
 * reached a turn (its own turn started, or the person's turn running took it) or waits in line for
 * one, saved there. A hand-off a turn ending or a Stop leaves untaken waits in line; one a closing
 * Chat leaves untaken is refused, and a retry delivers it.
 */
import { describe, expect, test } from "bun:test";

import * as Chat from "../chat/service";
import {
	harness,
	installJobCleanup,
	JOB,
	member,
	savedLine,
	socket,
	until,
} from "../chat/job.test-fixtures";
import { MemoryMcpInvocationStore } from "../storage/memory/mcp-invocations";
import { IdempotentInvocations, invocationFingerprint, refusalOf, UNCONFIRMED } from "./invoke";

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
