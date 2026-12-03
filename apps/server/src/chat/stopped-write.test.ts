/**
 * A turn stopped while its document edit is under way: whatever stops it (Stop, an orchestrated
 * instruction, a restart), the edit already asked for is applied whole, never cut short or half
 * applied, and its line in Chat says it was applied and what stopped the turn.
 */
import { expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { ulid } from "@chopin/dialect";

import * as Chat from "./service";
import * as Plan from "../plan/service";
import { openPlan } from "../testing/plan";
import { authenticatedMemory } from "./job-authenticated-memory.test-fixtures";
import { createPlannerAgent } from "../harness/agents";
import { openPlannerSession } from "../harness/session";

import type { HarnessV1 } from "@ai-sdk/harness";
import type { Chat as Wire } from "@chopin/protocol";
import type { Socket } from "../wire";

/** A call still running, as a transcript saved mid-turn holds it. */
function running(id: string, name: string, args?: string): Wire.Activity {
	return { id, name, status: "running", ...(args === undefined ? {} : { args }) };
}

test("a transcript a restart left with calls running says, on each, whether it was made and what may have come of it", () => {
	let restored = Chat.restore([{
		id: "a1",
		author: { kind: "agent" },
		text: "",
		ts: 1,
		tools: [
			running("t1", "edit_plan"),
			running("t2", "edit_plan", '{"revision":3}'),
			running("t3", "read_plan", "{}"),
		],
	} as Wire.Entry]);
	expect(restored.entries[0]?.tools?.map(tool => [tool.status, tool.result])).toEqual([
		["failed", "Not applied: a restart interrupted the turn before the call was made."],
		[
			"failed",
			"No result: a restart interrupted the turn before this call reported one. "
			+ "It may have been applied.",
		],
		["failed", "No result: a restart interrupted the turn before this call reported one."],
	]);
});

const FINISH = {
	type: "finish-step",
	finishReason: { unified: "stop", raw: undefined },
	usage: {
		inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 0, text: 0, reasoning: 0 },
	},
} as const;

/** A Planner whose first turn calls `edit_plan` and ends when it is stopped; later turns answer. */
function editing(input: () => Record<string, unknown>) {
	let calls = 0;
	let called = Promise.withResolvers<void>();
	let fake: HarnessV1 = {
		specificationVersion: "harness-v1",
		harnessId: "stopped-write",
		builtinTools: {},
		async doStart(start) {
			return {
				sessionId: start.sessionId,
				isResume: false,
				async doPromptTurn(options) {
					calls++;
					let done = Promise.withResolvers<void>();
					let finish = () => {
						options.emit(FINISH);
						done.resolve();
					};
					options.abortSignal?.addEventListener("abort", () => done.resolve(), { once: true });
					if (calls === 1) {
						queueMicrotask(() => {
							options.emit({
								type: "tool-call",
								toolCallId: "edit-1",
								toolName: "edit_plan",
								input: JSON.stringify(input()),
							});
							called.resolve();
						});
					} else queueMicrotask(finish);
					return {
						done: done.promise,
						async submitToolResult(value) {
							options.emit({
								type: "tool-result",
								toolCallId: value.toolCallId,
								toolName: "edit_plan",
								result: value.output as string,
							});
							finish();
						},
					};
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
	return { fake, called: called.promise };
}

const STOPS = {
	stop: {
		cause: "@ana stopped the turn",
		start: (context: Chat.Room, socket: Socket) =>
			Chat.send(context, socket, {
				kind: "chat:send",
				rid: "first",
				requestId: crypto.randomUUID(),
				text: "@chopin rewrite it",
				to: "planner",
				ts: 0,
			}),
		stop: (context: Chat.Room, socket: Socket) => Chat.abort(context, socket),
	},
	restart: {
		cause: "a restart interrupted the turn",
		start: (context: Chat.Room, socket: Socket) =>
			Chat.send(context, socket, {
				kind: "chat:send",
				rid: "first",
				requestId: crypto.randomUUID(),
				text: "@chopin rewrite it",
				to: "planner",
				ts: 0,
			}),
		stop: async (context: Chat.Room) =>
			Chat.interrupt(context.chat, chopinWords("A restart interrupted this reply.")),
	},
	instruction: {
		cause: "@bo's instruction from Whole app stopped the turn",
		start: (context: Chat.Room) =>
			void Chat.instruct(context, "ana", "Tidy the plan.", "chopin is tidying the plan."),
		stop: async (context: Chat.Room) => {
			let placed: Chat.Placed | undefined;
			await Chat.invoke(
				context,
				{ id: "U_bo", login: "bo" },
				"Add rate limiting.",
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
			expect(placed).toMatchObject({ kind: "next", interrupted: true });
		},
	},
};

/**
 * Where the edit is held while its turn is stopped: on its way to the room, queued behind another
 * write in it, or being saved once applied. An instruction's own message is saved through the
 * room, so it can stop a turn only while the edit is on its way there.
 */
const HOLDS = ["is on its way to the room", "waits for the room", "is being saved"] as const;

for (let [kind, how] of Object.entries(STOPS)) {
	for (let held of HOLDS) {
		if (kind === "instruction" && held !== "is on its way to the room") continue;
		test(`${kind}: a turn stopped while its edit ${held} applies the edit whole and says so on its line`, async () => {
			let opened = await openPlan("# Plan\n\nBefore.\n");
			let identity = await authenticatedMemory(opened);
			let harness = editing(() => ({
				revision: opened.plan.revision,
				operations: [{ op: "replace_root", source: "# Plan\n\nAfter, whole.\n" }],
			}));
			let gate = Promise.withResolvers<void>();
			let holding = Promise.withResolvers<void>();
			let armed = false;
			void harness.called.then(() => armed = true);
			// `edit_plan` reads where the document lives before it takes the room.
			let earlier = opened.storage.channels.earlierSlugs.bind(opened.storage.channels);
			opened.storage.channels.earlierSlugs = async id => {
				if (armed && held !== "is being saved") {
					armed = false;
					if (held === "is on its way to the room") {
						holding.resolve();
						await gate.promise;
					} else {
						void Plan.exclusive(opened.plan, async () => {
							holding.resolve();
							await gate.promise;
						});
					}
				}
				return earlier(id);
			};
			let commit = opened.storage.collaboration.commit.bind(opened.storage.collaboration);
			opened.storage.collaboration.commit = async input => {
				if (input.update && held === "is being saved") {
					holding.resolve();
					await gate.promise;
				}
				return commit(input);
			};
			identity.context.openPlannerSession = (owner, channel) =>
				openPlannerSession(owner, channel, {
					agent: createPlannerAgent(harness.fake),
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
			let socket = {
				data: { handle: "ana", principalId: "U_test" },
				send() {},
			} as unknown as Socket;
			try {
				await how.start(identity.context, socket);
				await harness.called;
				await holding.promise;
				let running = opened.plan.chat.running;
				await how.stop(identity.context, socket);
				gate.resolve();
				await running;
				await opened.plan.chat.running;

				expect(Plan.source(opened.plan)).toContain("After, whole.");
				expect(Plan.source(opened.plan)).not.toContain("Before.");
				let line = opened.plan.chat.entries.flatMap(entry => entry.tools ?? [])
					.find(tool => tool.name === "edit_plan");
				expect(line?.status).toBe("done");
				expect(line?.result?.split("\n")[0]).toBe(`Applied before ${how.cause}.`);
				expect(line?.result).toContain('"ok": true');
			} finally {
				identity.revokeAll();
				await Plan.close(opened.plan);
			}
		});
	}
}
