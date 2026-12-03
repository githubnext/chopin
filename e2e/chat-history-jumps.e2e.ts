/**
 * A link to an old message (a decision's evidence, Show in chat) in a long Chat read a page at a
 * time: the message is read with what led to it, shown in the pane and marked, and the reader's place
 * is then kept, no more pages read until the reader goes on. A message that draws nothing is shown at
 * the row before it, read from an older page if need be. A reader who jumps to the top reads one
 * older page, not every one, and stays where they jumped; a reader on the keyboard alone reads a page
 * each time they go up to the top; and a page that brings nothing to draw does not leave the reader
 * waiting at the top.
 */

import AxeBuilder from "@axe-core/playwright";

import { initialState } from "../apps/server/src/conversation-plan/domain";
import { storedQuestion } from "../apps/server/src/testing/plan";
import { chatOf, pageGate, readingAt, settled, shown, topOf, transcript } from "./chat-pages";
import { expect, test } from "./room";

import type { Chat } from "../packages/protocol/index";
import type { Locator, Page } from "@playwright/test";

// Without a trace, whose snapshots lay out again every row the browser leaves out.
test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

const WIDGET = "01K0N4TR8K7JGM4R1J7PW4R8YJ";
const QUESTION = "01K0N4V4E7Y6P4MJ5WD8XZF3B2";
const OPTION = "01K0N4W3B7P27CBAEC7A8C8WEA";
const DEFINITION = {
	questions: [{
		id: QUESTION,
		header: "Rollout",
		question: "How should we deploy?",
		multiple: false,
		options: [{ id: OPTION, label: "Canary", description: "" }],
	}],
};
const DOCUMENT = [
	"# Rollout",
	"",
	"Body.",
	"",
	`<Questionnaire id="${WIDGET}" by="ana" thread="t1">`,
	`<Question id="${QUESTION}" header="Rollout" prompt="How should we deploy?" multiple="false">`,
	`<Option id="${OPTION}" label="Canary" />`,
	"</Question>",
	"</Questionnaire>",
	"",
].join("\n");

/** What the conversation plan says of the decision: its evidence quotes `cited`. */
function decision(cited: Chat.Entry) {
	let source = (role: string) => ({
		messageId: cited.id,
		author: cited.author,
		quote: cited.text,
		start: 0,
		end: cited.text.length,
		role,
	});
	return {
		kind: "conversation-plan:snapshot",
		ts: 0,
		jobs: [],
		state: {
			...initialState(),
			threads: [{
				id: "t1",
				question: "How should we deploy?",
				questionSources: [source("question")],
				questionAuthoring: "quoted",
				status: "exploring",
				contributions: [{
					id: "r1",
					kind: "reason",
					text: cited.text,
					sources: [source("reason")],
					actor: { kind: "classifier" },
					authoring: "quoted",
					targetId: OPTION,
				}],
				stances: [],
				stanceHistory: [],
				decisionHistory: [],
				candidates: [],
				questionnaireId: WIDGET,
				version: 1,
			}],
		},
	};
}

/** A document whose decision cites `cited` in a Chat of `entries`, opened by dave. */
async function opened(
	page: Page,
	join: (handle: string) => Promise<Page>,
	seed: (source: string, state: Record<string, unknown>) => Promise<void>,
	entries: Chat.Entry[],
	cited: Chat.Entry,
) {
	await seed(DOCUMENT, {
		transcript: entries,
		questions: [{
			id: WIDGET,
			definition: DEFINITION,
			status: "open",
			answers: {},
			choices: [],
			owner: "ana",
			history: [],
			optionOrigins: {},
			editors: [],
			origin: "conversation",
			threadId: "t1",
		}],
		openQuestions: [{
			id: WIDGET,
			definition: DEFINITION,
			model: storedQuestion(DEFINITION),
			revision: 0,
			widget: WIDGET,
		}],
	});
	let gate = await pageGate(page, { hold: false, greet: [decision(cited)] });
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="${entries.at(-1)!.id}"]`)).toBeVisible();
	await settled(chat);
	return { chat, gate };
}

async function showInChat(page: Page, cited: Chat.Entry) {
	await page.getByRole("button", { name: "Inspect decision evidence", exact: true }).click();
	await page.getByRole("button", { name: `Show “${cited.text}” in chat`, exact: true }).click();
}

/** Whether all of message `id` is in the pane. */
function inPane(chat: Locator, id: string): Promise<boolean> {
	return chat.locator(".chat-split-main [data-chat-scroll]").evaluate((pane, id) => {
		let box = pane.getBoundingClientRect();
		let found = pane.querySelector(`[data-chat-message-id="${id}"]`)?.getBoundingClientRect();
		return !!found && found.top >= box.top - 1 && found.bottom <= box.bottom + 1;
	}, id);
}

for (
	let [target, asks] of [
		// In the first page not read: one page, with what led to it.
		["message-750", 1],
		// The first message the history holds: no page.
		["message-800", 0],
	] as const
) {
	test(`Show in chat reads ${target} with what led to it, shows and marks it there, and reads nothing more`, async ({ join, page, seed }) => {
		let entries = transcript(1000);
		let cited = entries.find(entry => entry.id === target)!;
		let { chat, gate } = await opened(page, join, seed, entries, cited);
		await showInChat(page, cited);
		let row = chat.locator(`[data-chat-message-id="${target}"]`);
		await expect(row).toHaveAttribute("data-source-exact", "true");
		await expect.poll(() => inPane(chat, target)).toBe(true);
		// The rows above it mount, and nothing more is read: it stays where it was shown.
		await settled(chat);
		await page.waitForTimeout(1_000);
		expect(await inPane(chat, target)).toBe(true);
		expect(gate.asked).toHaveLength(asks);
		if (asks) expect(gate.asked[0]).toMatchObject({ until: target });
		// Marked for its moment once shown, as one that needed no page is.
		await expect(row).not.toHaveAttribute("data-source-exact", /./, { timeout: 6_000 });
	});
}

for (
	let [rule, before] of [
		// A page back, with what led to it: the row before it comes with it.
		[100, "message-99"],
		// The first entry the history holds draws nothing: the page before it brings its row.
		[320, "message-319"],
	] as const
) {
	test(`Show in chat to a message that draws nothing (rule-${rule}) shows the row before it, read if need be`, async ({ join, page, seed }) => {
		// The Planner's, as only a Planner's message can draw nothing.
		let entries = transcript(520).map(entry =>
			entry.id === `message-${rule}`
				? { ...entry, id: `rule-${rule}`, author: { kind: "agent" as const }, text: "---" }
				: entry
		);
		let cited = entries[rule]!;
		let { chat, gate } = await opened(page, join, seed, entries, cited);
		await showInChat(page, cited);
		let row = chat.locator(`[data-chat-message-id="${before}"]`);
		await expect(row).toHaveAttribute("data-chat-source");
		await expect.poll(() => inPane(chat, before)).toBe(true);
		await settled(chat);
		await page.waitForTimeout(1_000);
		expect(await inPane(chat, before)).toBe(true);
		expect(gate.asked).toHaveLength(1);
		await expect(chat.locator(`[data-chat-message-id="rule-${rule}"]`)).toHaveCount(0);
	});
}

test("Show in chat to a message that draws nothing, with nothing drawn before it in the page it comes in, reads on to the row before it", async ({ join, page, seed }) => {
	// The page back to rule-650 brings 600 to 799, where nothing before it draws: the row it is
	// shown at is message-559's, a page further back.
	let entries = transcript(1000).map((entry, index) =>
		index >= 560 && index <= 650
			? {
				...entry,
				...(index === 650 ? { id: "rule-650" } : {}),
				author: { kind: "agent" as const },
				text: "---",
			}
			: entry
	);
	let cited = entries[650]!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	await showInChat(page, cited);
	let row = chat.locator('[data-chat-message-id="message-559"]');
	await expect(row).toHaveAttribute("data-chat-source", /./, { timeout: 15_000 });
	await expect.poll(() => inPane(chat, "message-559")).toBe(true);
	await settled(chat);
	await page.waitForTimeout(1_000);
	expect(await inPane(chat, "message-559")).toBe(true);
	expect(gate.asked).toHaveLength(2);
	expect(gate.asked[0]).toMatchObject({ until: "rule-650" });
	expect(once(gate.asked)).toEqual([]);
});

test("Show in chat after the reader read a page at the top reads back to the link, and no page past it", async ({ join, page, seed }) => {
	let entries = transcript(1000);
	let cited = entries.find(entry => entry.id === "message-300")!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	// Up at the top, a page read: where the reader was is noted there, and the jump goes from it.
	await chat.locator('[data-chat-message-id="message-990"]').click();
	await page.keyboard.press("Home");
	await expect.poll(() => gate.asks()).toBe(1);
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await settled(chat);
	await showInChat(page, cited);
	await expect(chat.locator('[data-chat-message-id="message-300"]')).toHaveAttribute(
		"data-source-exact",
		"true",
	);
	await expect.poll(() => inPane(chat, "message-300")).toBe(true);
	// The jump up to it is not the reader going up: nothing more is read.
	await settled(chat);
	await page.waitForTimeout(1_000);
	expect(await inPane(chat, "message-300")).toBe(true);
	expect(gate.asked).toHaveLength(2);
	expect(gate.asked[1]).toMatchObject({ until: "message-300" });
});

test("Show in chat after the reader read a page at the top and went back down shows the link and reads nothing", async ({ join, page, seed }) => {
	let entries = transcript(1000);
	let cited = entries.find(entry => entry.id === "message-610")!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	// Up at the top, a page read: the message at the top is noted there.
	await chat.locator('[data-chat-message-id="message-990"]').click();
	await page.keyboard.press("Home");
	await expect.poll(() => gate.asks()).toBe(1);
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await settled(chat);
	// Back down at the newest line, far from the top, where nothing is noted.
	await page.keyboard.press("End");
	await expect.poll(() => inPane(chat, "message-999")).toBe(true);
	await settled(chat);
	// Up to a message held near the top: the jump is Chat's, not the reader going up.
	await showInChat(page, cited);
	await expect(chat.locator('[data-chat-message-id="message-610"]')).toHaveAttribute(
		"data-source-exact",
		"true",
	);
	await expect.poll(() => inPane(chat, "message-610")).toBe(true);
	await page.waitForTimeout(1_000);
	expect(gate.asks()).toBe(1);
	expect(await inPane(chat, "message-610")).toBe(true);
});

test("with reduced motion, Home from the newest line after a jump to the top reads one page", async ({ join, page, seed }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	let entries = transcript(1000);
	let cited = entries.find(entry => entry.id === "message-800")!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	await showInChat(page, cited);
	await expect(chat.locator('[data-chat-message-id="message-800"]')).toHaveAttribute(
		"data-source-exact",
		"true",
	);
	await settled(chat);
	await chat.locator(".chat-split-main [data-chat-scroll]").focus();
	await page.keyboard.press("End");
	await expect.poll(() => inPane(chat, "message-999")).toBe(true);
	await settled(chat);
	expect(gate.asks()).toBe(0);
	// One press, however the browser moves for it.
	await page.keyboard.press("Home");
	await expect.poll(() => gate.asks()).toBe(1);
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await settled(chat);
	await page.waitForTimeout(1_000);
	expect(gate.asks()).toBe(1);
});

test("rows near the top that grow with no scroll, then the browser keeping the reader's place, read nothing", async ({ join, page, seed }) => {
	let entries = transcript(1000);
	let cited = entries.find(entry => entry.id === "message-805")!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	await showInChat(page, cited);
	await expect(chat.locator('[data-chat-message-id="message-805"]')).toHaveAttribute(
		"data-source-exact",
		"true",
	);
	await settled(chat);
	let grow = (id: string, height: number) =>
		chat.locator(`[data-chat-message-id="${id}"]`).evaluate((row, height) => {
			let block = row.ownerDocument.createElement("div");
			block.style.height = `${height}px`;
			block.dataset.grown = "";
			row.append(block);
		}, height);
	// Something in a row above the reader takes its height (an image), then something in the row at
	// the pane's top edge, which moves the rows below it with no scroll; then the first goes, and the
	// browser keeps the reader's place.
	await grow("message-801", 400);
	await page.waitForTimeout(400);
	await grow("message-802", 200);
	await page.waitForTimeout(400);
	await chat.locator('[data-chat-message-id="message-801"] [data-grown]').evaluate(block =>
		block.remove()
	);
	await page.waitForTimeout(1_000);
	expect(gate.asks()).toBe(0);
});

test("a reader who jumps to the top reads one older page, and stays where they jumped", async ({ join, page, seed }) => {
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: transcript(1000) });
	let gate = await pageGate(page);
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	await settled(chat);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	await chat.locator('[data-chat-message-id="message-990"]').click();
	await page.keyboard.press("Home");
	await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(0);
	await expect.poll(() => gate.waiting()).toBe(1);
	let reading = await readingAt(scroller);
	gate.release();
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await settled(chat);
	// Every row of the page mounted above, the reader where they were, and no page more.
	await expect.poll(() => topOf(chat, reading.id)).toBe(reading.top);
	await page.waitForTimeout(1_500);
	expect(gate.asks()).toBe(1);
	expect(await topOf(chat, reading.id)).toBe(reading.top);
});

test("a reader on the keyboard alone reads one older page each time they go up to the top", async ({ join, page, seed }) => {
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: transcript(1000) });
	let gate = await pageGate(page, { hold: false });
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	await settled(chat);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	// The messages are a region the keyboard reaches, and a click in them puts it there.
	let found = await new AxeBuilder({ page }).include(".chat-split-main [data-chat-scroll]")
		.withRules(["scrollable-region-focusable", "aria-prohibited-attr", "region"]).analyze();
	expect(found.violations.map(violation => violation.id)).toEqual([]);
	await chat.locator('[data-chat-message-id="message-990"]').click();
	await expect(scroller).toBeFocused();
	for (let [read, count] of [[1, 400], [2, 600], [3, 800], [4, 1000]] as const) {
		await page.keyboard.press("Home");
		await expect.poll(() => gate.asks()).toBe(read);
		await expect.poll(async () => (await shown(chat)).length, { timeout: 15_000 }).toBe(count);
		await settled(chat);
		// Nothing more is read until the reader goes up again.
		await page.waitForTimeout(500);
		expect(gate.asks()).toBe(read);
	}
	await expect(chat.getByText("Loading earlier messages…", { exact: true })).not.toBeAttached();
});

test("a key that goes up from the very top reads the page above, as a jump left the reader there", async ({ join, page, seed }) => {
	let entries = transcript(1000);
	let cited = entries.find(entry => entry.id === "message-800")!;
	let { chat, gate } = await opened(page, join, seed, entries, cited);
	await showInChat(page, cited);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	await expect(chat.locator('[data-chat-message-id="message-800"]')).toHaveAttribute(
		"data-source-exact",
		"true",
	);
	await settled(chat);
	expect(gate.asks()).toBe(0);
	// Coming to the messages reads nothing; the key does.
	await scroller.focus();
	await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(0);
	await page.waitForTimeout(500);
	expect(gate.asks()).toBe(0);
	await page.keyboard.press("ArrowUp");
	await expect.poll(() => gate.asks()).toBe(1);
	await page.waitForTimeout(1_000);
	expect(gate.asks()).toBe(1);
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await expect.poll(() => inPane(chat, "message-800")).toBe(true);
});

/** No page asked for twice from the same place. */
function once(asked: Array<{ before: string }>): string[] {
	return asked.map(ask => ask.before).filter((before, index, all) => all.indexOf(before) !== index);
}

for (let empty of [1, 2]) {
	test(`${empty} page${empty > 1 ? "s" : ""} bringing nothing to draw ${empty > 1 ? "are" : "is"} not where the reader waits: the next is read, each once`, async ({ join, page, seed }) => {
		// 200 messages, then 200 of the Planner's that draw nothing for each empty page, then the
		// newest 200.
		let count = 400 + empty * 200;
		let entries = transcript(count).map((entry, index) =>
			index >= 200 && index < 200 + empty * 200
				? { ...entry, author: { kind: "agent" as const }, text: "---" }
				: entry
		);
		await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: entries });
		let gate = await pageGate(page, { hold: false });
		await join("dave");
		let chat = chatOf(page);
		await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
		await settled(chat);
		await chat.locator(`[data-chat-message-id="message-${count - 10}"]`).click();
		// Home scrolls smoothly up: its last frames come as the first page lands.
		await page.keyboard.press("Home");
		await expect.poll(() => gate.asks(), { timeout: 15_000 }).toBe(empty + 1);
		await expect.poll(async () => (await shown(chat)).length, { timeout: 15_000 }).toBe(400);
		await expect(chat.getByText("Loading earlier messages…", { exact: true })).not.toBeAttached();
		expect((await shown(chat))[0]).toBe("message-0");
		expect(once(gate.asked)).toEqual([]);
	});
}

test("one Home into a page of a few short messages reads that page alone", async ({ join, page, seed }) => {
	// The page before the newest is 195 messages that draw nothing and 5 short ones: drawn, the rows
	// above the reader shrink from what they were taken for, and the browser moves the reader with them.
	let entries = transcript(600).map((entry, index) =>
		index >= 200 && index < 395
			? { ...entry, author: { kind: "agent" as const }, text: "---" }
			: index >= 395 && index < 400
			? { ...entry, text: "ok" }
			: entry
	);
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: entries });
	let gate = await pageGate(page, { hold: false });
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	await settled(chat);
	await chat.locator('[data-chat-message-id="message-590"]').click();
	await page.keyboard.press("Home");
	await expect.poll(async () => (await shown(chat)).length).toBe(205);
	await settled(chat);
	await page.waitForTimeout(2_000);
	expect(gate.asked).toHaveLength(1);
});

test("dragging the scrollbar to the top reads older pages, never the same page twice", async ({ join, page, seed }) => {
	await seed("# Long Chat\n\nThe rollout goes team by team.\n", { transcript: transcript(1000) });
	let gate = await pageGate(page, { hold: false });
	await join("dave");
	let chat = chatOf(page);
	await expect(chat.locator(".chat-split-main [data-chat-message-id]")).toHaveCount(200);
	await settled(chat);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	let pane = (await scroller.boundingBox())!;
	let thumb = chat.locator(".chat-split-main .chat-scroll-thumb");
	// A drag still going up when a page lands goes on to the top again, which may read the next: at
	// least one page each time, and each page once.
	while (gate.asks() < 3) {
		let asked = gate.asks();
		// Rows above are taken for taller than they draw, so the top moves down as the thumb goes up
		// and a reader drags again until they are there.
		for (let drag = 0; drag < 8 && gate.asks() === asked; drag++) {
			// The thumb shows under the pointer, at the pane's right edge.
			await page.mouse.move(pane.x + pane.width - 6, pane.y + pane.height / 2);
			await expect(thumb).toBeVisible();
			let box = (await thumb.boundingBox())!;
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(box.x + box.width / 2, pane.y + 2, { steps: 12 });
			await page.mouse.up();
			await page.waitForTimeout(300);
		}
		expect(gate.asks()).toBeGreaterThan(asked);
		await expect.poll(async () => (await shown(chat)).length, { timeout: 15_000 })
			.toBe(200 + 200 * gate.asks());
		await settled(chat);
	}
	// Nothing more without a drag.
	let asked = gate.asks();
	await page.waitForTimeout(500);
	expect(gate.asks()).toBe(asked);
	expect(once(gate.asked)).toEqual([]);
});
