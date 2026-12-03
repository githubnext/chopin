import { afterEach, expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";

import { createPlannerAgent } from "../harness/agents";
import { openPlannerSession } from "../harness/session";
import { finishTurns } from "../handover/turns";
import * as Plan from "../plan/service";
import { openPlan } from "../testing/plan";
import { authenticatedMemory } from "./job-authenticated-memory.test-fixtures";
import * as Chat from "./service";
import * as Threads from "./threads";

import type { HarnessV1 } from "@ai-sdk/harness";
import type { Socket } from "../wire";

afterEach(() => Chat.holdStarts(false));

/** A Planner whose turns end only when the test lets them, or when they are aborted. */
function planner() {
	let turns: Array<{ release(): void; aborted: boolean }> = [];
	let fake: HarnessV1 = {
		specificationVersion: "harness-v1",
		harnessId: "chat-stopping-turns",
		builtinTools: {},
		async doStart(start) {
			return {
				sessionId: start.sessionId,
				isResume: false,
				async doPromptTurn(options) {
					let done = Promise.withResolvers<void>();
					let turn = { release: () => finish(), aborted: false };
					turns.push(turn);
					options.abortSignal?.addEventListener("abort", () => {
						turn.aborted = true;
						done.resolve();
					}, { once: true });
					let finish = () => {
						options.emit({ type: "text-start", id: "reply" });
						options.emit({ type: "text-delta", id: "reply", delta: `reply ${turns.length}` });
						options.emit({ type: "text-end", id: "reply" });
						options.emit({
							type: "finish-step",
							finishReason: { unified: "stop", raw: undefined },
							usage: {
								inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
								outputTokens: { total: 0, text: 0, reasoning: 0 },
							},
						});
						done.resolve();
					};
					return { done: done.promise, async submitToolResult() {} };
				},
				async doDestroy() {},
				async doCompact() {},
				async doContinueTurn() {
					throw new Error("unused");
				},
				async doSuspendTurn() {
					throw new Error("unused");
				},
				async doDetach() {
					throw new Error("unused");
				},
				async doStop() {
					throw new Error("unused");
				},
			};
		},
	};
	return { fake, turns };
}

async function room() {
	let opened = await openPlan("Related prose.\n");
	let identity = await authenticatedMemory(opened);
	let { fake, turns } = planner();
	identity.context.openPlannerSession = (owner, channel) =>
		openPlannerSession(owner, channel, {
			agent: createPlannerAgent(fake),
			githubTools: async () => ({ ok: true, value: {} }),
			createSandbox: async () =>
				({
					defaultWorkingDirectory: "/tmp",
					async run() {
						return { exitCode: 0, stdout: "", stderr: "" };
					},
					async destroy() {},
				}) as never,
			registerCredential: () => () => {},
		});
	let replies: Array<Record<string, unknown>> = [];
	let socket = {
		data: { handle: "ana", principalId: "U_test" },
		send(frame: string) {
			replies.push(JSON.parse(frame));
		},
	} as unknown as Socket;
	let send = (text: string) =>
		Chat.send(identity.context, socket, {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: crypto.randomUUID(),
			text,
			to: "planner",
			ts: 0,
		});
	let finish = async () => {
		identity.revokeAll();
		await Plan.close(opened.plan);
	};
	/** Starts a reply in Chat, or in a thread on a message of Chat's, and gives the Chat it runs in. */
	let reply = async (where: "Chat" | "a thread") => {
		let chat = opened.plan.chat;
		if (where === "a thread") {
			let root = crypto.randomUUID();
			let message = { kind: "chat:send", rid: "", ts: 0 } as const;
			await Threads.sendMessage(identity.context, socket, {
				...message,
				requestId: root,
				text: "Here is the plan.",
				to: "room",
			});
			await Threads.sendMessage(identity.context, socket, {
				...message,
				requestId: crypto.randomUUID(),
				thread: root,
				text: "a long one",
				to: "planner",
			});
			chat = chat.childChats!.get(root)!;
		} else await send("a long one");
		await until(() => turns.length === 1, "the reply to start");
		return chat;
	};
	return { context: identity.context, opened, replies, send, reply, turns, finish };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 300 && !check(); attempt++) await Bun.sleep(10);
	if (!check()) throw new Error(`timed out waiting for ${what}`);
}

test("a turn that ends while the process is stopping leaves Chopin's own next turn waiting, unstarted", async () => {
	let { context, opened, send, turns, finish } = await room();
	try {
		await send("first");
		await until(() => turns.length === 1, "the first turn to start");
		await Chat.instruct(context, "ana", "second", "@ana asked.");
		expect(opened.plan.chat.waiting).toHaveLength(1);
		Chat.holdStarts();
		turns[0]!.release();
		await opened.plan.chat.running;
		expect(turns).toHaveLength(1);
		expect(opened.plan.chat.busy).toBe(false);
		expect(opened.plan.chat.waiting).toHaveLength(1);
	} finally {
		await finish();
	}
});

test("a message that arrives while the process is stopping starts no turn and is not answered, so its browser sends it again to the next process", async () => {
	let { opened, replies, send, turns, finish } = await room();
	try {
		Chat.holdStarts();
		await send("hello");
		await Bun.sleep(50);
		expect(turns).toHaveLength(0);
		expect(opened.plan.chat.busy).toBe(false);
		expect(opened.plan.chat.waiting).toEqual([]);
		expect(opened.plan.chat.entries).toEqual([]);
		expect(replies).toEqual([]);
	} finally {
		await finish();
	}
});

test("a running turn that is cut off says so in the Chat, once, and the process then closes it", async () => {
	let { opened, send, turns, finish } = await room();
	try {
		await send("a long one");
		await until(() => turns.length === 1, "the turn to start");
		Chat.interrupt(opened.plan.chat, chopinWords("A restart interrupted this reply."));
		await Chat.settled(opened.plan.chat);
		let notices = opened.plan.chat.entries.filter(entry =>
			entry.author.kind === "system" && entry.text === "A restart interrupted this reply."
		);
		expect(notices).toHaveLength(1);
		expect(opened.plan.chat.busy).toBe(false);
	} finally {
		await finish();
	}
});

for (let where of ["Chat", "a thread"] as const) {
	test(`a restart gives a reply running in ${where} its wait, then cuts it off with a notice there, once`, async () => {
		let { opened, reply, turns, finish } = await room();
		try {
			let chat = await reply(where);
			// main.ts's drain, with its wait for running turns.
			let ended = false;
			let draining = finishTurns({
				busy: () => Chat.busyChats(opened.plan.chat),
				interrupt: busy => Chat.interrupt(busy, chopinWords("A restart interrupted this reply.")),
				settled: Chat.settled,
				beforeInterrupt() {},
			}, { waitMs: 600 }).finally(() => ended = true);
			await Bun.sleep(50);
			expect(ended).toBe(false);
			expect(turns[0]!.aborted).toBe(false);

			expect(await draining).toBe(1);
			expect(turns[0]!.aborted).toBe(true);
			let request = chat.entries.find(entry => entry.text === "a long one")!;
			expect(chat.entries.filter(entry => entry.author.kind === "system")).toMatchObject([{
				text: "A restart interrupted this reply.",
				turnFailure: { kind: "error", request: request.id },
			}]);
			expect(chat.busy).toBe(false);
		} finally {
			await finish();
		}
	});
}
