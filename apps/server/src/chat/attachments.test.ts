import { expect, test } from "bun:test";

import * as Chat from "./service";
import { installJobCleanup, until } from "./job.test-fixtures";
import { LIMITS, PNG, setup } from "./attachments.test-fixtures";

import type { Config } from "../config";
import type { Socket } from "../wire";

installJobCleanup();

test("a room message carries its files for everyone, in the order they were sent", async () => {
	let { h, storage, upload, send } = await setup();
	let first = await upload("U_ana", "notes.md", "# Notes\n");
	let second = await upload("U_ana", "shot.png", PNG, "image");
	let { request, reply } = await send({ to: "room", text: "Look", attachments: [second, first] });
	expect(reply?.kind).toBe("chat:send");
	let entry = h.chat.entries.find(value => value.id === request.requestId)!;
	expect(entry.attachments).toEqual([
		{ id: second, name: "shot.png", kind: "image", mimeType: "image/png", size: PNG.byteLength },
		{ id: first, name: "notes.md", kind: "file", mimeType: "text/plain", size: 8 },
	]);
	expect((await storage.chatAttachments.forEntry("room", request.requestId)).map(value => value.id))
		.toEqual([second, first]);
	// What clients are told is the entry, files included, and nothing of the bytes.
	let told = JSON.stringify(h.frames.filter(frame => frame.kind === "chat:message"));
	expect(told).toContain("shot.png");
	expect(told).not.toContain("bytes");
});

test("a message may be only files", async () => {
	let { h, upload, send } = await setup();
	let id = await upload("U_ana", "notes.txt", "hi");
	let { request, reply } = await send({ to: "room", text: "", attachments: [id] });
	expect(reply?.kind).toBe("chat:send");
	expect(h.chat.entries.find(value => value.id === request.requestId)?.attachments).toHaveLength(1);
	let none = await send({ to: "room", text: "" });
	expect(none.reply).toMatchObject({ kind: "session:error", message: "message text is empty" });
});

test("a retried send with the same files is answered as kept, and one with other files is refused", async () => {
	let { h, upload, send } = await setup();
	let id = await upload("U_ana", "a.txt", "a");
	let other = await upload("U_ana", "b.txt", "b");
	let { request } = await send({ to: "room", text: "Look", attachments: [id] });
	let again = await send({ ...request, attachments: [id] } as never);
	expect(again.reply?.kind).toBe("chat:send");
	expect(h.chat.entries.filter(value => value.id === request.requestId)).toHaveLength(1);
	let different = await send({ ...request, attachments: [other] } as never);
	expect(different.reply).toMatchObject({
		kind: "session:error",
		message: "chat request id was reused with different content",
	});
});

test("refuses a file that is not the sender's, is missing, or is already sent with another message", async () => {
	let { h, upload, send } = await setup();
	let theirs = await upload("U_bo", "bo.txt", "bo");
	let mine = await upload("U_ana", "ana.txt", "ana");
	let words = "A file is no longer available.";
	for (let attachments of [[theirs], ["missing"], [mine, theirs]]) {
		let { reply } = await send({ to: "room", text: "Look", attachments });
		expect(reply, JSON.stringify(attachments)).toMatchObject({ kind: "session:error" });
		expect(reply?.message.toLowerCase()).toContain("no longer available");
		expect(words.length).toBeGreaterThan(0);
	}
	expect(h.chat.entries).toHaveLength(0);
	await send({ to: "room", text: "First", attachments: [mine] });
	let reused = await send({ to: "room", text: "Second", attachments: [mine] });
	expect(reused.reply).toMatchObject({ kind: "session:error" });
	expect(h.chat.entries).toHaveLength(1);
});

test("holds a message to the count and the total, and refuses what is not a list of ids", async () => {
	let { h, upload, send } = await setup();
	let a = await upload("U_ana", "a.txt", "a".repeat(60));
	let b = await upload("U_ana", "b.txt", "b".repeat(40));
	let c = await upload("U_ana", "c.txt", "c");
	let count = await send({ to: "room", text: "Look", attachments: [a, b, c] });
	expect(count.reply?.message).toBe("A message can carry up to 2 files.");
	let total = await send({ to: "room", text: "Look", attachments: [a, b] });
	expect(total.reply?.message).toBe("The files in a message can total up to 96 B.");
	for (let attachments of [[], "a", [1], [a, a], [""]] as unknown[]) {
		let bad = await send({ to: "room", text: "Look", attachments: attachments as string[] });
		expect(bad.reply?.message, JSON.stringify(attachments)).toBe("invalid files");
	}
	expect(h.chat.entries).toHaveLength(0);
});

test("takes no files where the server is set to take none", async () => {
	let { h, upload, send, context } = await setup();
	let id = await upload("U_ana", "a.txt", "a");
	context.config = {
		agent: true,
		harness: "copilot-sdk",
		chatAttachments: { ...LIMITS, maxCount: 0 },
	} as Config;
	let { reply } = await send({ to: "room", text: "Look", attachments: [id] });
	expect(reply?.message).toBe("files are not accepted here");
	expect(h.chat.entries).toHaveLength(0);
});

test("gives the Planner a text file as a file and says nothing of images its model cannot read", async () => {
	let { h, upload, send, turns } = await setup();
	let notes = await upload("U_ana", "notes.md", "# Notes\n");
	let { request, reply } = await send({ to: "planner", text: "Read this", attachments: [notes] });
	expect(reply?.kind).toBe("chat:send");
	await until(() => turns.length === 1);
	expect(turns[0]!.files?.readsImages).toBe(false);
	expect(turns[0]!.files?.attachments.map(value => [value.name, value.kind, value.mimeType]))
		.toEqual([
			["notes.md", "file", "text/plain"],
		]);
	expect(new TextDecoder().decode(turns[0]!.files!.attachments[0]!.bytes)).toBe("# Notes\n");
	expect(h.chat.entries.find(value => value.id === request.requestId)?.attachments).toHaveLength(1);
	await until(() => !h.chat.busy);
});

test("refuses an image for a Planner whose model does not read images, and sends nothing", async () => {
	let { h, upload, send, turns, storage } = await setup();
	let shot = await upload("U_ana", "shot.png", PNG, "image");
	let refused = await send({ to: "planner", text: "What is this?", attachments: [shot] });
	expect(refused.reply?.message).toBe(
		"This model can't read images. Send it as text, or to the room.",
	);
	expect(h.chat.entries).toHaveLength(0);
	expect(turns).toHaveLength(0);
	expect((await storage.chatAttachments.get("room", shot))?.entryId).toBeUndefined();
	// The same file goes to the room, where people read it.
	let room = await send({ to: "room", text: "What is this?", attachments: [shot] });
	expect(room.reply?.kind).toBe("chat:send");
});

test("gives the Planner an image where its model reads images", async () => {
	let { h, upload, send, turns, context } = await setup();
	context.readsImages = async () => true;
	let shot = await upload("U_ana", "shot.png", PNG, "image");
	let { reply } = await send({ to: "planner", text: "What is this?", attachments: [shot] });
	expect(reply?.kind).toBe("chat:send");
	await until(() => turns.length === 1);
	expect(turns[0]!.files).toMatchObject({ readsImages: true });
	expect(turns[0]!.files!.attachments[0]).toMatchObject({
		name: "shot.png",
		kind: "image",
		mimeType: "image/png",
	});
	expect(new Uint8Array(turns[0]!.files!.attachments[0]!.bytes)).toEqual(PNG);
	await until(() => !h.chat.busy);
});

test("a steered message shows its files in Chat and gives text files to the running turn", async () => {
	let { h, upload, send } = await setup();
	let opened = Promise.withResolvers<void>();
	let finish = Promise.withResolvers<void>();
	let steered: string[] = [];
	h.context.steers = () => true;
	h.context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream() {
				opened.resolve();
				return {
					fullStream: (async function*() {
						await finish.promise;
						yield { type: "finish" };
					})(),
				} as never;
			},
			steer: async (text: string) => {
				steered.push(text);
			},
			destroy: async () => {},
		},
	});
	try {
		expect((await send({ to: "planner", text: "First turn" })).reply?.kind).toBe("chat:send");
		await opened.promise;
		let notes = await upload("U_ana", "notes.md", "steered notes");
		let second = await send({ to: "planner", text: "Read this too", attachments: [notes] });
		expect(second.reply?.kind).toBe("chat:send");
		await until(() => steered.length === 1);
		let entry = h.chat.entries.find(value => value.id === second.request.requestId);
		expect(entry?.attachments?.map(value => value.name)).toEqual(["notes.md"]);
		expect(steered[0]).toContain('<file name="notes.md">\nsteered notes\n</file>');
	} finally {
		finish.resolve();
		await until(() => !h.chat.busy);
	}
});

test("a message with files sent while Chopin works on a harness that takes none waits in line with its files, and its own turn reads them", async () => {
	let { h, upload, send, turns, storage } = await setup();
	let opened = Promise.withResolvers<void>();
	let finish = Promise.withResolvers<void>();
	h.context.steers = () => false;
	h.context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream(prompt, _signal, _choice, files) {
				turns.push({ prompt, files });
				opened.resolve();
				return {
					fullStream: (async function*() {
						await finish.promise;
						yield { type: "finish" };
					})(),
				} as never;
			},
			destroy: async () => {},
		},
	});
	try {
		expect((await send({ to: "planner", text: "First turn" })).reply?.kind).toBe("chat:send");
		await opened.promise;
		let notes = await upload("U_ana", "notes.md", "kept notes");
		let waiting = await send({ to: "planner", text: "Then this", attachments: [notes] });
		expect(waiting.reply?.kind).toBe("chat:send");
		expect((await storage.chatAttachments.get("room", notes))?.entryId).toBe(
			waiting.request.requestId,
		);
		expect(h.chat.queue.map(item => item.entry)).toEqual([waiting.request.requestId]);

		finish.resolve();
		await until(() => turns.length === 2);
		expect(turns[1]!.prompt).toContain("Then this");
		expect(turns[1]!.files?.attachments.map(value => value.name)).toEqual(["notes.md"]);
	} finally {
		finish.resolve();
		await until(() => !h.chat.busy);
	}
});

test("a send with no files keeps the shape it always had", async () => {
	let { h, send, turns } = await setup();
	let { request } = await send({ to: "planner", text: "Plain" });
	await until(() => turns.length === 1);
	expect(turns[0]!.files).toBeUndefined();
	expect(h.chat.entries.find(value => value.id === request.requestId)).not.toHaveProperty(
		"attachments",
	);
	await until(() => !h.chat.busy);
});

/** Turns that take messages as they run, recording each in the order they reach the turn. */
function steeringTurns(context: Awaited<ReturnType<typeof setup>>["context"]) {
	let prompts: string[] = [];
	let steered: string[] = [];
	let finish = Promise.withResolvers<void>();
	let closing = Promise.withResolvers<void>();
	(context as { steers?: () => boolean }).steers = () => true;
	context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream(prompt: string, signal: AbortSignal) {
				prompts.push(prompt);
				let stopped = new Promise<void>(resolve =>
					signal.addEventListener("abort", () => resolve())
				);
				return {
					fullStream: (async function*() {
						await Promise.race([finish.promise, stopped]);
						yield { type: "finish" };
					})(),
				} as never;
			},
			steer: async (text: string) => {
				steered.push(text);
			},
			destroy: () => closing.promise,
		},
	});
	return {
		prompts,
		steered,
		finish: () => finish.resolve(),
		closeHeld: () => closing,
	};
}

/** Holds every read of a message's files until `release` is called. */
function slowFileReads(storage: Awaited<ReturnType<typeof setup>>["storage"]) {
	let reading = Promise.withResolvers<void>();
	let forEntry = storage.chatAttachments.forEntry.bind(storage.chatAttachments);
	storage.chatAttachments.forEntry = async (channelId, entryId) => {
		await reading.promise;
		return forEntry(channelId, entryId);
	};
	return { release: () => reading.resolve() };
}

function bo(): Socket {
	return { data: { handle: "bo", principalId: "U_bo" }, send() {} } as unknown as Socket;
}

test("messages steered into a running turn reach it in the order they were sent, though the first one's files are slow to read", async () => {
	let { h, upload, send, storage, context } = await setup();
	let turns = steeringTurns(context);
	turns.closeHeld().resolve();
	let reads = slowFileReads(storage);
	try {
		expect((await send({ to: "planner", text: "First turn" })).reply?.kind).toBe("chat:send");
		await until(() => turns.prompts.length === 1 && h.chat.steering !== undefined);
		let notes = await upload("U_ana", "notes.md", "slow notes");
		expect((await send({ to: "planner", text: "Read this", attachments: [notes] })).reply?.kind)
			.toBe("chat:send");
		await send({ to: "planner", text: "And keep it short" }, bo());
		await Bun.sleep(20);
		expect(turns.steered).toEqual([]);

		reads.release();
		await until(() => turns.steered.length === 2);
		expect(turns.steered[0]).toStartWith("@ana: Read this");
		expect(turns.steered[0]).toContain('<file name="notes.md">\nslow notes\n</file>');
		expect(turns.steered[1]).toBe("@bo: And keep it short");
	} finally {
		reads.release();
		turns.finish();
		await until(() => !h.chat.busy);
	}
});

test("messages sent while a stopped turn winds down each start a turn of their own in the order sent, though the first one's files are slow to read", async () => {
	let { h, upload, send, storage, context, ana } = await setup();
	let turns = steeringTurns(context);
	let reads = slowFileReads(storage);
	try {
		expect((await send({ to: "planner", text: "First turn" })).reply?.kind).toBe("chat:send");
		await until(() => turns.prompts.length === 1 && h.chat.steering !== undefined);
		await Chat.abort(h.context, ana);
		await until(() => h.chat.busy && h.chat.steering === undefined);

		await send({ to: "planner", text: "Start over" }, bo());
		let notes = await upload("U_ana", "notes.md", "slow notes");
		expect((await send({ to: "planner", text: "Read this", attachments: [notes] })).reply?.kind)
			.toBe("chat:send");
		await send({ to: "planner", text: "And keep it short" }, bo());
		expect(h.chat.queue.map(item => item.handle)).toEqual(["bo", "ana", "bo"]);

		turns.closeHeld().resolve();
		await until(() => turns.prompts.length === 2);
		expect(turns.prompts[1]).toContain("@bo: Start over");
		turns.finish();
		await Bun.sleep(20);
		// The next is ana's, whose files are still being read: nothing goes ahead of it.
		expect(turns.prompts).toHaveLength(2);

		reads.release();
		await until(() => turns.prompts.length === 4);
		expect(turns.prompts[2]).toContain("@ana: Read this");
		expect(turns.prompts[3]).toContain("@bo: And keep it short");
		expect(turns.steered).toEqual([]);
	} finally {
		reads.release();
		turns.closeHeld().resolve();
		turns.finish();
		await until(() => !h.chat.busy);
	}
});
