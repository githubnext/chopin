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
	await scroller.focus();
	await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(0);
	await page.keyboard.press("ArrowUp");
	await expect.poll(() => gate.asks()).toBe(1);
	await expect.poll(async () => (await shown(chat)).length).toBe(400);
	await expect.poll(() => inPane(chat, "message-800")).toBe(true);
});

test("a page that brings nothing to draw is not where the reader waits: the next is read", async ({ join, page, seed }) => {
	// 200 messages, then 200 of the Planner's that draw nothing, then the newest 200.
	let entries = transcript(600).map((entry, index) =>
		index >= 200 && index < 400
			? { ...entry, author: { kind: "agent" as const }, text: "---" }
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
	await expect.poll(() => gate.asks()).toBe(2);
	await expect.poll(async () => (await shown(chat)).length, { timeout: 15_000 }).toBe(400);
	await expect(chat.getByText("Loading earlier messages…", { exact: true })).not.toBeAttached();
	expect((await shown(chat))[0]).toBe("message-0");
});
