/**
 * Chat draws live frames once per animation frame: streamed text and tool reports that arrive
 * between two paints are drawn together, in the order they came.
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
 * Counts the commits React makes, through the hook the DevTools use, and the animation frames the
 * page runs, while `during` runs.
 */
async function countCommits(page: Page) {
	await page.addInitScript(() => {
		let commits = 0;
		Object.defineProperty(window, "__commits", { get: () => commits });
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
	return async (during: () => Promise<void>) => {
		await page.evaluate(() => {
			let state = window as unknown as { __frames: number; __counting: boolean; __start: number };
			state.__frames = 0;
			state.__counting = true;
			state.__start = (window as unknown as { __commits: number }).__commits;
			let tick = () => {
				if (!state.__counting) return;
				state.__frames++;
				requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		});
		await during();
		return await page.evaluate(() =>
			new Promise<{ commits: number; frames: number }>(resolve => {
				// Two frames more, for the commit the last batch makes.
				requestAnimationFrame(() =>
					requestAnimationFrame(() => {
						let state = window as unknown as {
							__frames: number;
							__counting: boolean;
							__start: number;
							__commits: number;
						};
						state.__counting = false;
						resolve({ commits: state.__commits - state.__start, frames: state.__frames });
					})
				);
			})
		);
	};
}

function chatOf(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

test("streamed tokens that arrive faster than the screen paints are drawn once a frame, in the order sent", async ({ join, page, seed }) => {
	await seed("# Live\n", { transcript: [] });
	let counted = await countCommits(page);
	let send = await scripted(page);
	await join("ana");
	let entry = { id: "live", author: { kind: "agent" }, text: "Start", ts: 1_700_000_100 };
	let live = chatOf(page).locator("[data-chat-markdown]").filter({ hasText: "Start" });
	await expect.poll(async () => {
		send({ kind: "chat:message", ts: 0, entry: { ...entry, streaming: true } });
		return await live.count();
	}).toBe(1);

	// Sixty tokens a few milliseconds apart, as a fast model sends them. Without `at`, as an older
	// server sends them, each is added to the end, so the text says whether they kept their order.
	let tokens = Array.from({ length: 60 }, (_, index) => ` t${index + 1}`);
	let streamed = await counted(async () => {
		for (let text of tokens) {
			send({ kind: "chat:delta", ts: 0, id: "live", text });
			await page.waitForTimeout(2);
		}
		await expect(live).toHaveText(`Start${tokens.join("")}`);
	});
	// A frame draws its tokens in one update: the row, then its deferred Markdown.
	expect(streamed.commits, `commits in ${streamed.frames} frames`).toBeLessThanOrEqual(
		2 * streamed.frames + 2,
	);

	// A tool call's reports go the same way, and the finished message is drawn with all of them.
	let reported = await counted(async () => {
		for (let order = 0; order < 30; order++) {
			let activity = { id: `call-${order}`, name: "grep", status: "running", order, rev: 1 };
			send({ kind: "chat:tool", ts: 0, entry: "live", activity });
			await page.waitForTimeout(2);
			send({
				kind: "chat:tool",
				ts: 0,
				entry: "live",
				activity: { ...activity, status: "done", result: "ok", took: 3, rev: 2 },
			});
			await page.waitForTimeout(2);
		}
		send({ kind: "chat:message", ts: 0, entry: { ...entry, text: `Start${tokens.join("")}` } });
		await expect(live).toHaveAttribute("data-status", "complete");
	});
	expect(reported.commits, `commits in ${reported.frames} frames`).toBeLessThanOrEqual(
		2 * reported.frames + 2,
	);
});
