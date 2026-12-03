/**
 * A Planner turn writes its words between tool steps: each block of words is an entry of its own,
 * and so is each tool call made after words. Chat draws the turn's tool calls together on its first
 * row, so the entries that held only a call, or a block of no words, have nothing left to show. Such
 * an entry draws no row: no toolbar and no time over a sliver the pointer finds between messages or
 * under the last one, while chopin works or after it stops. Against the isolated `AGENT=on`
 * harness, whose scripted turn writes `TEXT_BLOCKS` and then thinks until it is stopped.
 */
import AxeBuilder from "@axe-core/playwright";

import { chatInput } from "./chat-input";
import { TEXT_BLOCKS } from "./harness/fixtures";
import { expect, test } from "./room";

import type { Page } from "@playwright/test";

type Kind = keyof typeof TEXT_BLOCKS;

/** A message row in Chat: its box, how far its pitch reaches below it, and what it shows. */
type Row = { id: string; top: number; bottom: number; left: number; below: number; shows: string };

function chatOf(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

function bodies(page: Page) {
	return chatOf(page).locator(".chat-split-main .chat-message-body");
}

/**
 * Every message row, in order. What a row shows is what its own flow draws, its words, work, images
 * and files: not the gutter time or the toolbar it places outside itself.
 */
function rows(page: Page): Promise<Row[]> {
	return bodies(page).evaluateAll(elements =>
		elements.map(element => {
			let box = element.getBoundingClientRect();
			let drawn = [...element.children].filter(child =>
				getComputedStyle(child).position !== "absolute"
			) as HTMLElement[];
			let media = drawn.some(child => !!child.querySelector("img, video, canvas"));
			return {
				id: element.getAttribute("data-chat-message-id")!,
				top: box.top,
				bottom: box.bottom,
				left: box.left,
				below: -Number.parseFloat(getComputedStyle(element, "::before").bottom),
				shows: drawn.map(child => child.innerText).join("").trim() || (media ? "media" : ""),
			};
		})
	);
}

/** The rows whose toolbar or gutter time shows, once the pointer's move has been drawn. */
function shown(page: Page): Promise<string[]> {
	return bodies(page).evaluateAll(async elements => {
		await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		return elements.filter(element =>
			[
				...element.querySelectorAll(
					":scope > .chat-gutter-time, :scope > .chat-toolbar-slot > .chat-message-toolbar",
				),
			].some(part => Number(getComputedStyle(part).opacity) > 0)
		).map(element => element.getAttribute("data-chat-message-id")!);
	});
}

async function startTurn(page: Page, kind: Kind): Promise<void> {
	let chat = chatOf(page);
	await chatInput(chat).fill(`@chopin TEXT-BLOCKS-${kind}`);
	await chat.getByRole("button", { name: "Send message" }).click();
	// Each block follows a read, and one more read follows the last block before the turn thinks.
	let reads = TEXT_BLOCKS[kind].length + 1;
	await expect(chat.getByText("Reviewing the next step")).toBeVisible({ timeout: 20_000 });
	await expect(chat.getByText(`${reads} finished`)).toBeVisible({ timeout: 20_000 });
}

/** The rows a person sees: the turn's work, then each block that has words, in order. */
async function expectedRows(page: Page, kind: Kind): Promise<Row[]> {
	let all = await rows(page);
	let work = all.find(row =>
		row.shows.startsWith("Reviewing the next step") || row.shows.startsWith("Used")
	);
	let words = TEXT_BLOCKS[kind].filter(block => /\w/.test(block)).map(block =>
		all.find(row => row.shows === block)
	);
	expect(work, "the turn's work row").toBeDefined();
	expect(words.every(Boolean), "a row for each block with words").toBe(true);
	return [work!, ...words as Row[]];
}

/**
 * Down every pixel from one row to the next, and from the last row to well past its pitch: only the
 * row the pointer is on, by its pitch, shows its toolbar and time, and past the last row none does.
 */
async function probe(page: Page, kind: Kind): Promise<void> {
	let seen = await expectedRows(page, kind);
	let x = seen[1]!.left + 24;
	for (let [index, row] of seen.entries()) {
		let next = seen[index + 1];
		let end = next ? next.top : row.bottom + row.below + 16;
		for (let y = Math.floor(row.bottom) - 1; y <= Math.ceil(end) + 1; y++) {
			await page.mouse.move(x, y);
			let on = await shown(page);
			let between = next ? `between ${row.shows} and ${next.shows}` : `under ${row.shows}`;
			expect(
				on.filter(id => id !== row.id && id !== next?.id),
				`no other row shows ${y - row.bottom}px ${between}`,
			).toEqual([]);
			if (!next && y > row.bottom + row.below + 1) {
				expect(on, `nothing shows ${y - row.bottom}px ${between}`).toEqual([]);
			}
		}
	}
}

/** Every row with a toolbar has something to show, and a box to show it in. */
async function expectNoEmptyRows(page: Page): Promise<void> {
	let all = await rows(page);
	expect(all.length).toBeGreaterThan(0);
	for (let row of all) {
		expect(row.shows, `row ${row.id} shows something`).not.toBe("");
		expect(row.bottom - row.top, `row ${row.id} has height`).toBeGreaterThan(0);
	}
	let toolbars = chatOf(page).locator(".chat-split-main").getByRole("toolbar", {
		name: "Reactions and actions",
	});
	expect(await toolbars.count(), "a toolbar for each row and none besides").toBe(all.length);
}

async function stop(page: Page): Promise<void> {
	let chat = chatOf(page);
	await chat.getByRole("button", { name: "Stop generating" }).click();
	await expect(chat.getByRole("button", { name: "Stop generating" })).toHaveCount(0, {
		timeout: 15_000,
	});
	await expect(chat.getByText("Reviewing the next step")).toHaveCount(0);
	// The line that says so is the last to arrive, and moves the rows above it up as it does.
	await expect(chat.getByText("ana stopped the turn.")).toBeVisible();
}

for (let kind of ["ONE", "MANY"] as const) {
	let blocks = kind === "ONE"
		? "one block of words"
		: "several blocks of words, an empty one, a blank one and a rule among them,";

	test(`with ${blocks} between tool steps, every row with a toolbar shows something, while chopin works and after it stops`, async ({ join, seed }) => {
		await seed("# Turn rows\nThe harp needs new strings.\n");
		let page = await join("ana");
		await startTurn(page, kind);
		await expectNoEmptyRows(page);
		let axe = await new AxeBuilder({ page }).include("[data-chat-scroll]").analyze();
		expect(axe.violations).toEqual([]);

		await stop(page);
		await expectNoEmptyRows(page);
		axe = await new AxeBuilder({ page }).include("[data-chat-scroll]").analyze();
		expect(axe.violations).toEqual([]);
	});

	test(`with ${blocks} between tool steps, no toolbar or time shows between the rows or under the last one, while chopin works and after it stops`, async ({ join, seed }) => {
		await seed("# Turn rows\nThe harp needs new strings.\n");
		let page = await join("ana");
		await page.emulateMedia({ reducedMotion: "reduce" });
		await startTurn(page, kind);
		await probe(page, kind);

		await page.mouse.move(0, 0);
		await stop(page);
		await probe(page, kind);
	});
}
