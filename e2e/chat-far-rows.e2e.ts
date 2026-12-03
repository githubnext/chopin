/**
 * A long Chat leaves the rows far from the pane out of layout and paint (`content-visibility: auto`
 * on each row), and a person sees nothing of it: the reader on the newest line stays on it while
 * the older rows mount and while a reply streams in, a reader scrolled up keeps their place while the
 * rows above them are drawn for the first time, find in page reaches words in a row the browser
 * never drew, and a scroll to such a row lands on it and stays. That a row's shade, toolbar and hit
 * area are whole under the containment this brings is `chat-row-edges.e2e.ts`,
 * `chat-hover-contrast.e2e.ts` and `message-actions.e2e.ts`.
 */

import { expect, test } from "./room";

import type { Chat } from "../packages/protocol/index";
import type { Locator, Page } from "@playwright/test";

/**
 * As many as Chat's history holds when a document opens (`HISTORY_PAGE`, `apps/server/src/chat/
 * pages.ts`), so every message is held and mounted from the start: reading older pages is
 * `chat-history-pages.e2e.ts`, which runs under the same containment.
 */
const MESSAGES = 200;

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

/** Rows of different heights, so a row drawn for the first time is rarely the height it was guessed. */
function transcript(): Chat.Entry[] {
	return Array.from({ length: MESSAGES }, (_, index) => ({
		id: `message-${index}`,
		author: index % 4 === 3
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: ["ana", "ben", "cy"][index % 3]! },
		text: [
			index === 0
				? "The first note names the zanzibar rollout."
				: `Message ${index} on the rollout.`,
			...Array.from(
				{ length: index % 5 === 0 ? 6 : index % 2 },
				(_, line) => `Line ${line} of message ${index}, which says what each team still needs.`,
			),
		].join("\n\n"),
		ts: 1_700_000_000 + index * 120,
	}));
}

function chatOf(page: Page): Locator {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

function scrollerOf(page: Page): Locator {
	return chatOf(page).locator(".chat-split-main [data-chat-scroll]");
}

function message(page: Page, index: number): Locator {
	return chatOf(page).locator(`[data-chat-message-id="message-${index}"]`);
}

/** Two frames, so that anything the last change scheduled for the next frame has happened. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 100)))
		)
	);
}

/** How far the reader is from the newest line. */
function gap(scroller: Locator): Promise<number> {
	return scroller.evaluate(element =>
		element.scrollHeight - element.scrollTop - element.clientHeight
	);
}

/** Whether the browser draws a message: in a row it leaves out, nothing is. */
function drawn(locator: Locator): Promise<boolean> {
	return locator.evaluate(element => element.checkVisibility({ contentVisibilityAuto: true }));
}

/** The long Chat open, every row mounted, the reader on its newest line. */
async function opened(page: Page, join: (handle: string) => Promise<Page>) {
	await join("ana");
	await expect(message(page, MESSAGES - 1)).toBeVisible();
	await expect(chatOf(page).locator("[data-chat-message-id]")).toHaveCount(MESSAGES);
	await settle(page);
}

/** A page whose socket is scripted: the test sends frames as the server would, beside its own. */
async function scripted(page: Page) {
	let send: ((frame: Record<string, unknown>) => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		send = frame => route.send(JSON.stringify(frame));
		route.onMessage(item => server.send(item));
		server.onMessage(item => route.send(item));
	});
	return (frame: Record<string, unknown>) => send?.(frame);
}

test("the reader on the newest line stays on it while older rows mount out of view and a reply streams in", async ({ join, page, seed }) => {
	await seed("# Far rows\n", { transcript: transcript() });
	let send = await scripted(page);
	await opened(page, join);
	let scroller = scrollerOf(page);
	expect(await gap(scroller)).toBeLessThanOrEqual(2);
	// The oldest rows are mounted and left out; the newest are drawn.
	expect(await drawn(message(page, 0))).toBe(false);
	expect(await drawn(message(page, MESSAGES - 1))).toBe(true);

	let live = chatOf(page).locator('[data-chat-message-id="live"]');
	let entry = {
		id: "live",
		author: { kind: "agent" },
		text: "Looking at the rollout",
		ts: 1_700_000_000 + MESSAGES * 120,
		streaming: true,
	};
	await expect.poll(async () => {
		send({ kind: "chat:message", ts: 0, entry });
		return await live.count();
	}).toBe(1);
	for (let step = 1; step <= 6; step++) {
		send({
			kind: "chat:delta",
			ts: 0,
			id: "live",
			text:
				`\n\nParagraph ${step} of the reply, long enough to take a line of its own in the pane.`,
		});
		await expect(live).toContainText(`Paragraph ${step}`);
		await settle(page);
		expect(await gap(scroller), `distance from the newest line after paragraph ${step}`)
			.toBeLessThanOrEqual(2);
	}
	await expect(live).toBeInViewport();
});

test("a reader scrolled up keeps their place while the rows above them are drawn for the first time", async ({ join, page, seed }) => {
	await seed("# Far rows\n", { transcript: transcript() });
	await opened(page, join);
	let scroller = scrollerOf(page);
	// Halfway up, where no row has been drawn yet.
	await scroller.evaluate(element => element.scrollTop = element.scrollHeight / 2);
	await settle(page);
	await settle(page);
	let box = (await scroller.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

	// The rows above the pane that the browser has not drawn yet.
	let undrawn = await scroller.evaluate(element => {
		let top = element.getBoundingClientRect().top;
		return [...element.querySelectorAll<HTMLElement>("[data-chat-message-id]")]
			.filter(item =>
				item.getBoundingClientRect().bottom < top
				&& !item.checkVisibility({ contentVisibilityAuto: true })
			)
			.map(item => item.dataset.chatMessageId!);
	});
	expect(undrawn.length).toBeGreaterThan(10);

	for (let step = 0; step < 6; step++) {
		// The message at the top of the pane, and where it is.
		let before = await scroller.evaluate(element => {
			let top = element.getBoundingClientRect().top;
			let first = [...element.querySelectorAll<HTMLElement>("[data-chat-message-id]")]
				.find(item => item.getBoundingClientRect().top >= top)!;
			return { id: first.dataset.chatMessageId!, top: first.getBoundingClientRect().top - top };
		});
		await page.mouse.wheel(0, -200);
		await settle(page);
		await settle(page);
		let after = await scroller.evaluate(
			(element, id) =>
				element.querySelector<HTMLElement>(`[data-chat-message-id="${id}"]`)!
					.getBoundingClientRect().top - element.getBoundingClientRect().top,
			before.id,
		);
		// The wheel moved it down by its step, however much the rows drawn above it grew or shrank.
		expect(after - before.top, `${before.id} moved by the wheel's step`).toBeCloseTo(200, -1);
	}
	// Rows above were drawn for the first time on the way.
	let drawnSince = await scroller.evaluate(
		(element, ids) =>
			ids.filter(id =>
				element.querySelector(`[data-chat-message-id="${id}"]`)!
					.checkVisibility({ contentVisibilityAuto: true })
			).length,
		undrawn,
	);
	expect(drawnSince).toBeGreaterThan(0);
});

test("find in page reaches words in a row the browser never drew, and draws it", async ({ join, page, seed }) => {
	await seed("# Far rows\n", { transcript: transcript() });
	await opened(page, join);
	let first = message(page, 0);
	expect(await drawn(first)).toBe(false);

	let found = await page.evaluate(() => {
		// Chromium's own find, which the find bar uses too; it is no standard's, so no type has it.
		let hit = (window as unknown as { find: (text: string) => boolean }).find("zanzibar");
		let anchor = getSelection()?.anchorNode?.parentElement;
		return {
			hit,
			in: anchor?.closest<HTMLElement>("[data-chat-message-id]")?.dataset.chatMessageId,
		};
	});
	expect(found).toEqual({ hit: true, in: "message-0" });
	await expect.poll(() => drawn(first)).toBe(true);
});

test("a row never drawn, scrolled to the middle of the pane, lands there and stays, and its toolbar and menu work", async ({ join, page, seed }) => {
	await seed("# Far rows\n", { transcript: transcript() });
	await opened(page, join);
	let target = message(page, 40);
	expect(await drawn(target)).toBe(false);

	// The scroll a source link ends in (`Transcript`'s source effect; the whole path, from a decision's
	// evidence, is `decision-evidence.e2e.ts`).
	await target.evaluate(element => element.scrollIntoView({ block: "center", inline: "nearest" }));
	await settle(page);
	await expect(target).toBeInViewport();
	await page.waitForTimeout(500);
	await expect(target).toBeInViewport({ ratio: 1 });
	expect(await drawn(target)).toBe(true);

	// Its toolbar is whole and takes the pointer, and its menu opens over the rows around it.
	await target.hover();
	let actions = target.getByRole("button", { name: "Message actions" });
	await expect(actions).toBeVisible();
	await actions.click();
	await expect(page.getByRole("menuitem", { name: /Copy/ }).first()).toBeVisible();
});
