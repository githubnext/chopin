/**
 * A long Chat opens with its newest messages alone and reads older ones a page at a time as the
 * reader scrolls up: every message once and in order, what the reader was reading staying where it
 * was as each page lands above it (their own old messages among it, or older messages of the first
 * row's speaker joining that row), a page the server turned away asked for again, and what changed
 * on an old message meanwhile shown once it is read.
 */

import {
	chatOf,
	historyFrames,
	MESSAGES,
	pageGate,
	readingAt,
	scrollUntilAsked,
	settled,
	shown,
	topOf,
	transcript,
	watchShown,
} from "./chat-pages";
import { expect, test } from "./room";

// Without a trace, whose snapshots lay out again every row the browser leaves out (seconds an action
// on a long Chat), as `chat-far-rows.e2e.ts` runs.
test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

test("a long Chat opens with its newest page and reads older ones as the reader scrolls up, each once and in order", async ({ join, page, room, seed }) => {
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: transcript() });
	let frames = historyFrames(page);
	let gate = await pageGate(page);
	// ana said messages in every page: a page of her old messages landing is not one she just sent.
	await join("ana");
	let chat = chatOf(page);
	let newest = `message-${MESSAGES - 1}`;
	await expect(chat.locator(`[data-chat-message-id="${newest}"]`)).toBeVisible();
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	await expect(chat.getByText("Loading earlier messages…", { exact: true }))
		.toBeAttached();

	// Someone reacts to a message no page this reader holds has, and the reader then reads back to it.
	await page.evaluate(room =>
		new Promise<void>((resolve, reject) => {
			let url = new URL("/ws", location.href);
			url.protocol = url.protocol.replace("http", "ws");
			url.searchParams.set("channel", room);
			let socket = new WebSocket(url);
			(window as unknown as { reacting: WebSocket }).reacting = socket;
			socket.addEventListener("open", () =>
				socket.send(JSON.stringify({
					kind: "chat:react",
					ts: 0,
					rid: "react-old",
					id: "message-4",
					emoji: "🎉",
					on: true,
				})));
			socket.addEventListener("message", event => {
				if ((JSON.parse(event.data as string) as { rid?: string }).rid !== "react-old") return;
				socket.close();
				resolve();
			});
			socket.addEventListener("error", () => reject(new Error("the second socket could not open")));
		}), room);

	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	let box = (await scroller.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	for (let read = 200, turnedAway = false; read < MESSAGES;) {
		// The reader scrolls up until Chat asks for older messages, and reads where they are while the
		// page is on its way.
		if (!turnedAway) gate.refuseNext();
		await scrollUntilAsked(page, gate);
		if (!turnedAway) {
			// Turned away for a moment: asked for again, the reader still at the top, without scrolling.
			turnedAway = true;
			let asked = gate.asks();
			await expect.poll(() => gate.asks(), { timeout: 6_000 }).toBe(asked + 1);
		}
		await expect.poll(() => gate.waiting()).toBe(1);
		let reading = await readingAt(scroller);
		let held = await shown(chat);
		expect(held.indexOf(reading.id)).toBeLessThan(40);
		gate.release();
		await expect.poll(async () => (await shown(chat)).length).toBeGreaterThan(read);
		read = await settled(chat);
		// The page landed above and its rows mounted: what the reader was reading has not moved.
		await expect.poll(() => topOf(chat, reading.id)).toBe(reading.top);
		expect((await readingAt(scroller)).id).toBe(reading.id);
	}

	expect(await shown(chat)).toEqual(transcript().map(entry => entry.id));
	expect(gate.pages.at(-1)).toMatchObject({ more: false });
	expect(frames[0]).toEqual({ kind: "chat:history", entries: 200, more: true });
	await expect(chat.getByText("Loading earlier messages…", { exact: true }))
		.not.toBeAttached();
	let reacted = chat.locator('[data-chat-message-id="message-4"]');
	await expect(reacted.getByRole("button", { name: /🎉/ })).toHaveCount(1);
});

test("older messages of the first row's speaker join that row above the reader, every row still mounted", async ({ join, page, seed }) => {
	// The first 106 messages are ben's: the page before the newest 200 joins the first row held.
	let messages = transcript(300, index =>
		index <= 105
			? { kind: "member" as const, handle: "ben" }
			: index % 2
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: "cy" });
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: messages });
	let gate = await pageGate(page);
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	let box = (await scroller.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await scrollUntilAsked(page, gate);
	await expect.poll(() => gate.waiting()).toBe(1);
	let reading = await readingAt(scroller);
	let fewest = await watchShown(chat);
	gate.release();
	await expect.poll(async () => (await shown(chat)).length).toBe(300);
	expect(await fewest()).toBeGreaterThanOrEqual(200);
	await expect.poll(() => topOf(chat, reading.id)).toBe(reading.top);
	expect(await shown(chat)).toEqual(messages.map(entry => entry.id));
});

test("a page and a live message landing together leave every row mounted and the reader where they were", async ({ join, page, seed }) => {
	let messages = transcript();
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: messages });
	let gate = await pageGate(page);
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	let box = (await scroller.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await scrollUntilAsked(page, gate);
	await expect.poll(() => gate.waiting()).toBe(1);
	let reading = await readingAt(scroller);
	let fewest = await watchShown(chat);
	// Someone says something just as the page arrives: both reach the browser together.
	gate.release({
		kind: "chat:message",
		ts: 0,
		entry: {
			id: "said-now",
			author: { kind: "member", handle: "ben" },
			text: "Said as the page arrived.",
			ts: 1_700_000_000 + MESSAGES * 60,
			seq: MESSAGES + 1,
		},
	});
	await expect.poll(async () => (await shown(chat)).length).toBe(401);
	expect(await fewest()).toBeGreaterThanOrEqual(200);
	await expect.poll(() => topOf(chat, reading.id)).toBe(reading.top);
});
