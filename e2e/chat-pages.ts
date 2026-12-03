/** Reading a long Chat a page at a time in the browser: its fixtures, and a socket whose pages wait. */

import type { Chat } from "../packages/protocol/index";
import type { Locator, Page } from "@playwright/test";

export const MESSAGES = 520;

export function transcript(
	count = MESSAGES,
	speaker = (index: number) =>
		index % 4 === 3
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: ["ana", "ben", "cy"][index % 3]! },
): Chat.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `message-${index}`,
		author: speaker(index),
		text: `Message ${index} about the rollout plan.`,
		ts: 1_700_000_000 + index * 60,
		seq: index + 1,
	}));
}

/**
 * Chat's pages on their way to the reader, held until `release` (unless `hold` is false): the
 * reader's place is read while the page is still on its way, so a page landing is never missed
 * between two looks. `refuseNext` turns the next ask away, as a server whose storage is busy for a
 * moment does. `greet` is sent after the history, as if the server had sent it too.
 */
export async function pageGate(
	page: Page,
	{ hold = true, greet = [] }: { hold?: boolean; greet?: Array<Record<string, unknown>> } = {},
) {
	let held: Array<() => void> = [];
	let refusing = 0;
	let asked: Array<{ before: string; until?: string }> = [];
	let pages: Array<{ entries: number; more: boolean }> = [];
	let routed: { send: (message: string) => void } | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		routed = route;
		let greeted = false;
		route.onMessage(message => {
			if (typeof message === "string" && message.includes('"kind":"chat:page"')) {
				let { rid, before, until } = JSON.parse(message) as {
					rid: string;
					before: string;
					until?: string;
				};
				asked.push({ before, ...(until === undefined ? {} : { until }) });
				if (refusing > 0) {
					refusing--;
					route.send(JSON.stringify({
						kind: "session:error",
						ts: 0,
						rid,
						code: "temporarily-unavailable",
						message: "storage is busy for a moment",
					}));
					return;
				}
			}
			server.send(message);
		});
		server.onMessage(message => {
			if (typeof message === "string" && message.includes('"kind":"chat:page"')) {
				let frame = JSON.parse(message) as { entries: unknown[]; more?: boolean };
				let send = () => {
					pages.push({ entries: frame.entries.length, more: !!frame.more });
					route.send(message);
				};
				if (hold) held.push(send);
				else send();
				return;
			}
			route.send(message);
			if (!greeted && typeof message === "string" && message.includes('"kind":"chat:history"')) {
				greeted = true;
				for (let frame of greet) route.send(JSON.stringify(frame));
			}
		});
	});
	return {
		asks: () => asked.length,
		asked,
		waiting: () => held.length,
		pages,
		/** Lets what is held through, then `along` as the server would send it, in the same breath. */
		release(along?: Record<string, unknown>) {
			for (let send of held.splice(0)) send();
			if (along) routed?.send(JSON.stringify(along));
		},
		refuseNext() {
			refusing++;
		},
	};
}

/** Scrolls up until Chat asks for older messages. */
export async function scrollUntilAsked(page: Page, gate: Awaited<ReturnType<typeof pageGate>>) {
	let asked = gate.asks();
	while (gate.asks() === asked) {
		await page.mouse.wheel(0, -600);
		await page.waitForTimeout(50);
	}
}

/** The fewest messages Chat showed since `watchShown` was called, while pages landed. */
export async function watchShown(chat: Locator): Promise<() => Promise<number>> {
	await chat.locator(".chat-split-main [data-chat-scroll]").evaluate(element => {
		let count = () => element.querySelectorAll("[data-chat-message-id]").length;
		let watch = window as unknown as { fewest: number; watching?: MutationObserver };
		watch.fewest = count();
		watch.watching?.disconnect();
		watch.watching = new MutationObserver(() => watch.fewest = Math.min(watch.fewest, count()));
		watch.watching.observe(element, { childList: true, subtree: true });
	});
	return () => chat.page().evaluate(() => (window as unknown as { fewest: number }).fewest);
}

export function chatOf(page: Page): Locator {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

/** The ids of the messages Chat shows, top to bottom. */
export function shown(chat: Locator): Promise<string[]> {
	return chat.locator(".chat-split-main [data-chat-message-id]").evaluateAll(rows =>
		rows.map(row => (row as HTMLElement).dataset.chatMessageId!)
	);
}

/** The message at the top of the pane, and where it is. */
export function readingAt(scroller: Locator): Promise<{ id: string; top: number }> {
	return scroller.evaluate(element => {
		let box = element.getBoundingClientRect();
		let row = document.elementFromPoint(box.left + box.width / 2, box.top + 40)
			?.closest<HTMLElement>("[data-chat-message-id]");
		let first = row ?? element.querySelector<HTMLElement>("[data-chat-message-id]")!;
		return { id: first.dataset.chatMessageId!, top: Math.round(first.getBoundingClientRect().top) };
	});
}

export function topOf(chat: Locator, id: string): Promise<number> {
	return chat.locator(`[data-chat-message-id="${id}"]`).evaluate(row =>
		Math.round(row.getBoundingClientRect().top)
	);
}

/** How many messages Chat shows once it stops mounting more. */
export async function settled(chat: Locator): Promise<number> {
	let count = -1;
	for (let same = 0; same < 5;) {
		let now = (await shown(chat)).length;
		same = now === count ? same + 1 : 0;
		count = now;
		await chat.page().waitForTimeout(100);
	}
	return count;
}

/** What the server sent this page's room socket of Chat's history: each frame's size and whether more. */
export function historyFrames(page: Page): Array<{ kind: string; entries: number; more: boolean }> {
	let frames: Array<{ kind: string; entries: number; more: boolean }> = [];
	page.on("websocket", socket => {
		if (!socket.url().includes("channel=")) return;
		socket.on("framereceived", ({ payload }) => {
			if (typeof payload !== "string" || !/"kind":"chat:(history|page)"/.test(payload)) return;
			let frame = JSON.parse(payload) as { kind: string; entries: unknown[]; more?: boolean };
			frames.push({ kind: frame.kind, entries: frame.entries.length, more: !!frame.more });
		});
	});
	return frames;
}
