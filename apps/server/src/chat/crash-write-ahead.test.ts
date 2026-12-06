/**
 * A call that may change something runs only after Chat has saved that the turn may have changed
 * something: a process that dies under the turn never leaves a transcript that says less, whether or
 * not the call's own line was saved yet.
 */
import { expect, test } from "bun:test";

import * as Chat from "./service";
import * as Threads from "./threads";
import * as Plan from "../plan/service";
import { openPlan } from "../testing/plan";
import { authenticatedMemory } from "./job-authenticated-memory.test-fixtures";
import { until } from "./job.test-fixtures";
import { createPlannerAgent } from "../harness/agents";
import { openPlannerSession } from "../harness/session";

import type { HarnessV1 } from "@ai-sdk/harness";
import type { JsonValue } from "../storage/model";
import type { Socket } from "../wire";

const FINISH = {
	type: "finish-step",
	finishReason: { unified: "stop", raw: undefined },
	usage: {
		inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 0, text: 0, reasoning: 0 },
	},
} as const;

/**
 * A Planner whose turn calls `toolName` once and ends when the call reports, once `reported`
 * resolves: until then the model's step hasn't taken the call's result.
 */
function calling(
	toolName: string,
	input: () => Record<string, unknown>,
	reported: Promise<void> = Promise.resolve(),
): HarnessV1 {
	return {
		specificationVersion: "harness-v1",
		harnessId: "write-ahead",
		builtinTools: {},
		async doStart(start) {
			return {
				sessionId: start.sessionId,
				isResume: false,
				async doPromptTurn(options) {
					let done = Promise.withResolvers<void>();
					options.abortSignal?.addEventListener("abort", () => done.resolve(), { once: true });
					queueMicrotask(() =>
						options.emit({
							type: "tool-call",
							toolCallId: "call-1",
							toolName,
							input: JSON.stringify(input()),
						})
					);
					return {
						done: done.promise,
						async submitToolResult(value) {
							await reported;
							options.emit({
								type: "tool-result",
								toolCallId: value.toolCallId,
								toolName,
								result: value.output as string,
							});
							options.emit(FINISH);
							done.resolve();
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
}

/** Whether the saved transcript says the turn answering `text` may have changed something. */
function savedWrote(sidecar: JsonValue | undefined, text: string): boolean {
	let transcript = (sidecar as { transcript?: Array<Record<string, unknown>> } | undefined)
		?.transcript ?? [];
	return transcript.some(entry => entry.text === text && entry.turnWrote === true);
}

/**
 * Runs a turn that calls `toolName` once. The save that says the turn may have changed something is
 * held a moment, and `ranWhileHeld` says whether the call began meanwhile: `edit_plan` reads where
 * the document lives as it begins.
 */
async function run(toolName: string) {
	let opened = await openPlan("# Plan\n\nBefore.\n");
	let identity = await authenticatedMemory(opened);
	let commits: Array<{ edit: boolean; wrote: boolean }> = [];
	let holding = false;
	let ranWhileHeld = false;
	let commit = opened.storage.collaboration.commit.bind(opened.storage.collaboration);
	opened.storage.collaboration.commit = async input => {
		let wrote = savedWrote(input.sidecar, "rewrite it");
		commits.push({ edit: !!input.update, wrote });
		if (wrote && !commits.slice(0, -1).some(earlier => earlier.wrote)) {
			holding = true;
			await Bun.sleep(30);
			holding = false;
		}
		return commit(input);
	};
	let earlier = opened.storage.channels.earlierSlugs.bind(opened.storage.channels);
	opened.storage.channels.earlierSlugs = async id => {
		if (holding) ranWhileHeld = true;
		return earlier(id);
	};
	let harness = calling(toolName, () =>
		toolName === "edit_plan"
			? {
				revision: opened.plan.revision,
				operations: [{ op: "replace_root", source: "# Plan\n\nAfter.\n" }],
			}
			: {});
	identity.context.openPlannerSession = (owner, channel) =>
		openPlannerSession(owner, channel, {
			agent: createPlannerAgent(harness),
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
	let socket = { data: { handle: "ana", principalId: "U_test" }, send() {} } as unknown as Socket;
	try {
		await Chat.send(identity.context, socket, {
			kind: "chat:send",
			rid: "first",
			requestId: crypto.randomUUID(),
			text: "@chopin rewrite it",
			to: "planner",
			ts: 0,
		});
		await opened.plan.chat.running;
		return { commits, ranWhileHeld, source: Plan.source(opened.plan) };
	} finally {
		identity.revokeAll();
		await Plan.close(opened.plan);
	}
}

test("a document edit runs only after a save that says the turn may have changed something", async () => {
	let { commits, ranWhileHeld, source } = await run("edit_plan");
	expect(source).toContain("After.");
	expect(ranWhileHeld).toBe(false);
	let edit = commits.findIndex(commit => commit.edit);
	let ahead = commits.findIndex(commit => commit.wrote);
	expect(edit).toBeGreaterThan(-1);
	expect(ahead).toBeGreaterThan(-1);
	expect(ahead).toBeLessThan(edit);
	// The turn ended: nothing it saved last says it is running or may have changed something.
	expect(commits.at(-1)?.wrote).toBe(false);
});

test("a read saves nothing ahead of it", async () => {
	let { commits } = await run("read_plan");
	expect(commits.some(commit => commit.wrote)).toBe(false);
});

/** A Planner session that runs `harness` with the real tool wrapper, for `identity`'s room. */
function plannerOf(identity: Awaited<ReturnType<typeof authenticatedMemory>>, harness: HarnessV1) {
	identity.context.openPlannerSession = (owner, channel) =>
		openPlannerSession(owner, channel, {
			agent: createPlannerAgent(harness),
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
}

/** Sends "@chopin rewrite it" to the Planner in a thread of a new root message, and returns the thread. */
async function askInThread(
	opened: Awaited<ReturnType<typeof openPlan>>,
	identity: Awaited<ReturnType<typeof authenticatedMemory>>,
) {
	let context = Threads.bindTopLevel(identity.context);
	let socket = { data: { handle: "ana", principalId: "U_test" }, send() {} } as unknown as Socket;
	let rootId = crypto.randomUUID();
	await Threads.sendMessage(context, socket, {
		kind: "chat:send",
		rid: "root",
		requestId: rootId,
		text: "The rollout.",
		to: "room",
		ts: 0,
	});
	await Threads.sendMessage(context, socket, {
		kind: "chat:send",
		rid: "asked",
		requestId: crypto.randomUUID(),
		text: "@chopin rewrite it",
		to: "planner",
		thread: rootId,
		ts: 0,
	});
	return opened.plan.chat.childChats!.get(rootId)!;
}

/** An edit of the plan to "After.". */
function rewrite(opened: Awaited<ReturnType<typeof openPlan>>) {
	return () => ({
		revision: opened.plan.revision,
		operations: [{ op: "replace_root", source: "# Plan\n\nAfter.\n" }],
	});
}

test("in a thread, a document edit runs only after the thread saved that its turn may have changed something", async () => {
	let opened = await openPlan("# Plan\n\nBefore.\n");
	let identity = await authenticatedMemory(opened);
	let holding = false;
	let ranWhileHeld = false;
	let aheadSaved = false;
	let putThread = opened.storage.chatThreads.putThread.bind(opened.storage.chatThreads);
	opened.storage.chatThreads.putThread = async (lease, record) => {
		let wrote = record.entries.some(entry =>
			entry.text === "rewrite it" && (entry as { turnWrote?: true }).turnWrote === true
		);
		if (wrote && !aheadSaved) {
			aheadSaved = true;
			holding = true;
			await Bun.sleep(30);
			holding = false;
		}
		return putThread(lease, record);
	};
	let earlier = opened.storage.channels.earlierSlugs.bind(opened.storage.channels);
	opened.storage.channels.earlierSlugs = async id => {
		if (holding) ranWhileHeld = true;
		return earlier(id);
	};
	plannerOf(identity, calling("edit_plan", rewrite(opened)));
	try {
		let thread = await askInThread(opened, identity);
		await thread.running;
		expect(Plan.source(opened.plan)).toContain("After.");
		expect(aheadSaved).toBe(true);
		expect(ranWhileHeld).toBe(false);
	} finally {
		identity.revokeAll();
		await Plan.close(opened.plan);
	}
});

test("in a thread, a call's line shows it done as the call itself ends, before the model's step takes its result", async () => {
	let opened = await openPlan("# Plan\n\nBefore.\n");
	let identity = await authenticatedMemory(opened);
	let reported = Promise.withResolvers<void>();
	plannerOf(identity, calling("edit_plan", rewrite(opened), reported.promise));
	try {
		let thread = await askInThread(opened, identity);
		let line = () =>
			thread.entries.flatMap(entry => entry.tools ?? []).find(call => call.name === "edit_plan");
		await until(() => Plan.source(opened.plan).includes("After."));
		await until(() => line()?.status === "done");
		reported.resolve();
		await thread.running;
	} finally {
		reported.resolve();
		identity.revokeAll();
		await Plan.close(opened.plan);
	}
});
