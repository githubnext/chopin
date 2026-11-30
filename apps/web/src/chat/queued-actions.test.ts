import { expect, test } from "bun:test";

import { queuedActions } from "./queued-actions";

function wire() {
	let asked: Array<[string, Record<string, unknown>]> = [];
	return {
		asked,
		ask: async <T>(kind: string, body: Record<string, unknown>) => {
			asked.push([kind, body]);
			return undefined as T;
		},
	};
}

test("from Chat, a change to a waiting message goes to Chat's line, and to its thread's for a reply copied from a thread", async () => {
	let socket = wire();
	let actions = queuedActions(socket, () => {});
	await actions.edit("m1", "new words");
	await actions.cancel("m2");
	await actions.edit("m3", "thread words", "root-1");
	await actions.cancel("m4", "root-1");
	expect(socket.asked).toEqual([
		["chat:edit-queued", { message: "m1", text: "new words" }],
		["chat:cancel-queued", { message: "m2" }],
		["chat:edit-queued", { message: "m3", text: "thread words", thread: "root-1" }],
		["chat:cancel-queued", { message: "m4", thread: "root-1" }],
	]);
});

test("from a thread's panel, every change goes to that thread's line", async () => {
	let socket = wire();
	let actions = queuedActions(socket, () => {}, "root-2");
	await actions.edit("m1", "new words");
	await actions.cancel("m2");
	expect(socket.asked).toEqual([
		["chat:edit-queued", { message: "m1", text: "new words", thread: "root-2" }],
		["chat:cancel-queued", { message: "m2", thread: "root-2" }],
	]);
});

test("a refused removal rejects with the server's reason, for the message to say", async () => {
	let actions = queuedActions(
		{ ask: async () => Promise.reject(new Error("this message is no longer waiting")) },
		() => {},
	);
	await expect(actions.cancel("m1")).rejects.toThrow("this message is no longer waiting");
});
