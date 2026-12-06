/**
 * A turn opens its Planner session against the owner the document has as it opens. When the owner
 * or the session changed while it opened, the turn opens once more, every check made again, rather
 * than failing a request it already took; a second change, a reset Chat, or a process that began
 * stopping opens nothing more.
 */
import { afterEach, expect, test } from "bun:test";

import * as Chat from "./service";
import { OwnerRecheckFailed } from "../harness/turn-errors";
import { harness, installJobCleanup, member, socket, until } from "./job.test-fixtures";

installJobCleanup();
afterEach(() => Chat.holdStarts(false));

/** The harness's owner binding, whose recheck says `valid`. */
function binding(h: ReturnType<typeof harness>, valid = () => true) {
	return {
		ownerSessionId: "session",
		ownerGeneration: 1,
		credentialRevision: 1,
		repository: h.context.repository,
		signal: new AbortController().signal,
		revalidate: async () => valid(),
		release() {},
	} as never;
}

test("a turn whose owner changed while it opened opens once more and runs, nothing failed", async () => {
	let h = harness();
	let asked = 0;
	h.context.activeOwner = async () => ++asked === 1 ? undefined : binding(h);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	expect(h.prompts[0]).toContain("write the plan");
	expect(asked).toBe(2);
	expect(h.chat.entries.some(entry => entry.turnFailure)).toBe(false);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a turn whose session changed while it opened opens once more and runs, nothing failed", async () => {
	let h = harness();
	let checks = 0;
	h.context.activeOwner = async () => binding(h, () => ++checks > 1);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	expect(checks).toBe(2);
	expect(h.chat.entries.some(entry => entry.turnFailure)).toBe(false);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a turn whose owner changed again as it opened once more fails with Retry, after two attempts", async () => {
	let h = harness();
	let asked = 0;
	h.context.activeOwner = async () => {
		asked++;
		return undefined;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(asked).toBe(2);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBe(
		h.chat.entries.find(entry => entry.text === "write the plan")!.id,
	);
});

test("a turn whose Chat was reset while it opened opens nothing more", async () => {
	let h = harness();
	let asked = 0;
	h.context.activeOwner = async () => {
		asked++;
		h.chat.lifecycle++;
		return undefined;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(asked).toBe(1);
	expect(h.prompts).toEqual([]);
});

test("a turn whose session open found its owner changed on the harness's own check opens once more and runs", async () => {
	let h = harness();
	let open = h.context.openPlannerSession!;
	let opens = 0;
	h.context.openPlannerSession = async (...args) =>
		++opens === 1
			? { ok: false, error: { kind: "Unavailable", cause: new OwnerRecheckFailed() } } as never
			: open(...args);
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => h.prompts.length === 1);
	expect(opens).toBe(2);
	expect(h.chat.entries.some(entry => entry.turnFailure)).toBe(false);
	h.emit("session.idle");
	await until(() => !h.chat.busy);
});

test("a turn whose session open found its owner changed because its process began stopping waits in line again, sent nothing", async () => {
	let h = harness();
	h.context.openPlannerSession = async () => {
		Chat.holdStarts();
		return { ok: false, error: { kind: "Unavailable", cause: new OwnerRecheckFailed() } } as never;
	};
	await Chat.send(h.context, socket(), member("@chopin write the plan"));
	await until(() => !h.chat.busy);
	expect(h.prompts).toEqual([]);
	expect(h.chat.entries.at(-1)?.turnFailure?.request).toBeUndefined();
	expect(h.chat.queue.map(item => item.text)).toEqual(["write the plan"]);
});
