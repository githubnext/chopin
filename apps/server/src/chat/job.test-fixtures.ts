import { afterEach, beforeEach, spyOn } from "bun:test";
import * as Chat from "./service";
import * as Presence from "../plan/presence";
import { harness as currentHarness, queueRows } from "./job-harness.test-fixtures";
import type { Chat as Wire, ConversationPlan, Request } from "@chopin/protocol";
import type { Socket } from "../wire";

export const JOB: ConversationPlan.Job = {
	id: "refine:W1:m1",
	kind: "refine",
	target: "W1",
	trigger: "m1",
	status: "running",
	attempts: 0,
	at: "2026-09-25T10:00:00.000Z",
};

let chats: Chat.Chat[] = [];
let presences: Presence.Presence[] = [];
let errors: ReturnType<typeof spyOn> | undefined;

export function installJobCleanup(): void {
	beforeEach(() => {
		errors = spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(async () => {
		for (let chat of chats) await Chat.close(chat);
		chats = [];
		for (let presence of presences) Presence.destroy(presence);
		presences = [];
		errors?.mockRestore();
		errors = undefined;
	});
}

export async function until(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (condition()) return;
		await Bun.sleep(1);
	}
	throw new Error("condition did not become true");
}

export function member(text: string): Request<Wire.Send> {
	return {
		kind: "chat:send",
		rid: crypto.randomUUID(),
		requestId: crypto.randomUUID(),
		to: "planner",
		text,
		ts: 0,
	};
}

export function socket(): Socket {
	return { data: { handle: "ana", principalId: "U_ana" }, send() {} } as unknown as Socket;
}

export function harness(agent = true, line?: ReturnType<typeof queueRows>) {
	let made = currentHarness(agent, chats, line);
	presences.push(made.context.plan.presence);
	return made;
}

/**
 * The Chat a process that takes over opens from what `h` saved, its waiting messages' rows
 * included: a harness of its own, sharing those rows.
 */
export async function reopened(h: ReturnType<typeof harness>, rows = h.line) {
	let next = harness(true, rows);
	let restored = Chat.restore(
		structuredClone(h.chat.entries),
		false,
		await rows.list("room"),
	);
	Object.assign(next.chat, {
		entries: restored.entries,
		queue: restored.queue,
		...(restored.staleRows ? { staleRows: restored.staleRows } : {}),
	});
	return next;
}

/** The line a restart would find in what `h` saved, by each message's words. */
export async function savedLine(h: ReturnType<typeof harness>): Promise<string[]> {
	let restored = Chat.restore(structuredClone(h.chat.entries), false, await h.line.list("room"));
	return restored.queue.map(item => item.text);
}
