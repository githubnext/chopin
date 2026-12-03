/**
 * Chat draws live frames once per animation frame: streamed text and tool reports that arrive
 * between two paints wait for the next one, and are then drawn together, in the order they came.
 * The page's clock is stopped while they arrive, so no animation frame or timer runs however long
 * they take to come, and then moved on by one frame.
 */

import { expect, test } from "./room";

import type { Page } from "@playwright/test";

/** A page whose socket is scripted: the test sends the frames a Planner's reply is made of. */
async function scripted(page: Page) {
	let send: ((frame: Record<string, unknown>) => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		send = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => server.send(message));
		server.onMessage(message => route.send(message));
	});
	return (frame: Record<string, unknown>) => send?.(frame);
}

/**
 * Counts the streamed text and tool reports the page's sockets have received, and the commits React
 * makes, through the hook the DevTools use. A frame counted as received has been handed to Chat:
 * its listeners run in the same task.
 */
async function counters(page: Page) {
	await page.addInitScript(() => {
		let received = 0;
		let commits = 0;
		Object.defineProperty(window, "__received", { get: () => received });
		Object.defineProperty(window, "__commits", { get: () => commits });
		let Native = window.WebSocket;
		window.WebSocket = class extends Native {
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				this.addEventListener("message", event => {
					if (/"kind":"chat:(delta|tool)"/.test(String(event.data))) received++;
				});
			}
		};
		Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
			value: {
				supportsFiber: true,
				renderers: new Map(),
				inject: () => 1,
				onCommitFiberRoot: () => commits++,
				onCommitFiberUnmount() {},
				onPostCommitFiberRoot() {},
				checkDCE() {},
			},
		});
	});
	return {
		received: () => page.evaluate(() => (window as unknown as { __received: number }).__received),
		commits: () => page.evaluate(() => (window as unknown as { __commits: number }).__commits),
	};
}

function chatOf(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

test("streamed tokens and tool reports wait for the next frame, then are drawn together in the order sent", async ({ join, page, seed }) => {
	await seed("# Live\n", { transcript: [] });
	await page.clock.install();
	// After the scripted socket, so the count wraps the socket Chat is given.
	let send = await scripted(page);
	let count = await counters(page);
	await join("ana");
	let entry = { id: "live", author: { kind: "agent" }, text: "Start", ts: 1_700_000_100 };
	let row = chatOf(page).locator("[data-chat-message-id='live']");
	let live = row.locator("[data-chat-markdown]");
	await expect.poll(async () => {
		send({ kind: "chat:message", ts: 0, entry: { ...entry, streaming: true } });
		return await live.count();
	}).toBe(1);
	await expect(live).toHaveText("Start");

	// Time stops between two paints. Sixty tokens arrive. Without `at`, as an older server sends
	// them, each is added to the end, so the text says whether they kept their order.
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
	let before = await count.received();
	let tokens = Array.from({ length: 60 }, (_, index) => ` t${index + 1}`);
	for (let text of tokens) send({ kind: "chat:delta", ts: 0, id: "live", text });
	await expect.poll(count.received).toBe(before + tokens.length);
	await expect(live).toHaveText("Start");
	let commits = await count.commits();
	// The next frame draws them all at once.
	await page.clock.runFor(20);
	await expect(live).toHaveText(`Start${tokens.join("")}`);
	// One render draws them: the row, then its deferred Markdown, with room for the page's own.
	let drawn = await count.commits() - commits;
	expect(drawn, "commits for sixty tokens").toBeGreaterThan(0);
	expect(drawn, "commits for sixty tokens").toBeLessThanOrEqual(4);

	// Thirty tool calls run and finish, and wait the same way; then the message finishes.
	before = await count.received();
	for (let order = 0; order < 30; order++) {
		let activity = { id: `call-${order}`, name: "grep", status: "running", order, rev: 1 };
		send({ kind: "chat:tool", ts: 0, entry: "live", activity });
		send({
			kind: "chat:tool",
			ts: 0,
			entry: "live",
			activity: { ...activity, status: "done", result: "ok", took: 3, rev: 2 },
		});
	}
	await expect.poll(count.received).toBe(before + 60);
	await expect(row.locator(".chat-work")).toHaveCount(0);
	await page.clock.runFor(20);
	send({ kind: "chat:message", ts: 0, entry: { ...entry, text: `Start${tokens.join("")}` } });
	await expect(live).toHaveAttribute("data-status", "complete");
	await page.clock.resume();
	let work = row.locator(".chat-work");
	await work.getByRole("button").first().click();
	let calls = work.getByRole("listitem");
	await expect(calls).toHaveCount(30);
	await expect(work.locator("[data-tool-status='done']")).toHaveCount(30);
});
