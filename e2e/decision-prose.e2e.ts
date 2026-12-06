/** Browser coverage for chat decisions that become anchored document prose. */

import { openDecisionDocument } from "./decision-deck-fixtures";

import { content, expect, ready, test } from "./room";
import { keepCompany, noticed, openJevWire, sendChat, wireFrames, wireState } from "./jev-wire";
import { releasePlannerJob, resetPlannerJobs, scriptJob } from "./planner-jobs";
import { pauseClockNow } from "./page-clock";

import type { Locator, Page } from "@playwright/test";
import type { Question } from "../packages/protocol/index";

const QUESTION = "Should we ship a small pilot?";
const OPTION = "Start with a small pilot.";

function card(page: Page) {
	return page.locator('[data-document-view="plan"] article[data-plan-sidecar-questionnaire]')
		.filter({ has: page.getByRole("heading", { name: QUESTION }) });
}

function marker(page: Page) {
	return page.getByRole("button", { name: `Decision: ${OPTION}`, exact: true });
}

async function proseOrphaned(page: Page): Promise<boolean | undefined> {
	let id = (await wireState(page))?.threads[0]?.questionnaireId;
	let frames = await wireFrames(page);
	for (let frame of frames.toReversed()) {
		if (frame.kind === "question:meta" && frame.id === id) {
			return (frame as Question.Meta).meta.proseOrphaned;
		}
		if (frame.kind === "question:metas") {
			return (frame as Question.Metas).cards.find(card => card.id === id)?.meta.proseOrphaned;
		}
	}
	return undefined;
}

function prose(page: Page, option = OPTION) {
	return content(page).getByText(`We decided: ${option}`, { exact: true });
}

/** The paragraph right after the hidden decided card; empty caret lines may follow it. */
function afterHiddenCard(page: Page) {
	return content(page).locator(
		":scope > :is([data-plan-collapsed], :has([data-plan-collapsed])) + p",
	);
}

function proseBlock(page: Page) {
	return content(page).locator("p").filter({ hasText: "We decided:" });
}

async function scriptProse(option: string, target = "$target", options: { hold?: boolean } = {}) {
	await scriptJob("prose", [{
		tool: "write_decision_prose",
		args: { revision: "$revision", id: target, text: `We decided: ${option}` },
	}], options);
}

async function waitForProseJob(page: Page, status: string) {
	await expect.poll(async () => {
		let frames = await wireFrames(page);
		let current = frames.findLast(frame =>
			frame.kind === "conversation-plan:jobs" || frame.kind === "conversation-plan:snapshot"
		) as { jobs?: Array<{ kind?: string; status?: string }> } | undefined;
		return current?.jobs?.find(job => job.kind === "prose")?.status;
	}).toBe(status);
}

async function decide(page: Page, room: string, option = OPTION) {
	await scriptProse(option);
	await openJevWire(page, room);
	await keepCompany(page, room);
	let source = await sendChat(page, QUESTION);
	await sendChat(page, OPTION);
	await openDecisionDocument(page);
	let decision = card(page);
	await expect(decision).toBeVisible();
	await decision.getByText(option, { exact: true }).click();
	await expect(decision.getByRole("radio", { name: option, exact: true })).toBeChecked();
	await decision.getByRole("button", { name: "Save", exact: true }).click();
	await expect(prose(page, option)).toBeVisible();
	await waitForProseJob(page, "done");
	return source;
}

async function openPopover(page: Page): Promise<Locator> {
	await marker(page).click();
	let popover = page.getByRole("dialog", { name: "Decision", exact: true });
	await expect(popover).toBeVisible();
	return popover;
}

test.beforeEach(async () => {
	await resetPlannerJobs({ heading: true, suggest: true });
});

test.afterEach(async () => {
	await resetPlannerJobs();
});

test("Save writes prose, collapses the card, marks its margin, and records activity", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);

	await expect(card(page)).toHaveCount(0);
	await expect(marker(page)).toBeVisible();
	// The routine notice is recorded, but Chat keeps it out of view.
	await expect.poll(() => noticed(page, "chopin wrote up")).toBe(true);
	await expect(page.getByText("chopin wrote up", { exact: false })).toHaveCount(0);
	let [mark, paragraph] = await Promise.all([
		marker(page).boundingBox(),
		prose(page).boundingBox(),
	]);
	expect(mark).toBeTruthy();
	expect(paragraph).toBeTruthy();
	expect(mark!.x + mark!.width).toBeLessThanOrEqual(paragraph!.x);
	expect(Math.abs(mark!.y - paragraph!.y)).toBeLessThan(12);

	let hidden = page.locator('[data-document-view="plan"] [data-plan-collapsed]');
	await expect(hidden).toHaveCount(1);
	await expect(hidden).toBeHidden();
});

test("marker hover previews and washes prose; pin exposes source and Escape restores marker focus", async ({ join, room }) => {
	let page = await join("ana");
	let source = await decide(page, room);

	await marker(page).hover();
	let preview = page.getByRole("tooltip");
	await expect(preview).toContainText(QUESTION);
	await expect(preview).toHaveCSS("opacity", "1");
	await expect(preview).toHaveCSS("transform", "none");
	await expect.poll(() => page.evaluate(() => CSS.highlights.get("plan-decision")?.size ?? 0))
		.toBeGreaterThan(0);

	let popover = await openPopover(page);
	await expect(popover).toHaveCSS("opacity", "1");
	await expect(popover).toHaveCSS("transform", "none");
	await expect(popover.getByRole("img", { name: "ana", exact: true })).toBeVisible();
	await expect(popover.getByText("ana", { exact: true })).toBeVisible();
	await popover.getByRole("button", { name: "Show source in chat", exact: true }).click();
	await expect(page.locator(`[data-chat-message-id="${source}"][data-source-exact="true"]`))
		.toBeVisible();

	if (!await popover.isVisible()) popover = await openPopover(page);
	await expect(popover).toBeVisible();
	await expect(marker(page)).toHaveAttribute("aria-expanded", "true");
	await page.keyboard.press("Escape");
	await expect(popover).toHaveCount(0);
	await expect(marker(page)).toBeFocused();
});

test("hiding the Document clears pinned decision chrome and its wash before marker recovery", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);
	await openPopover(page);
	await expect.poll(() => page.evaluate(() => CSS.highlights.get("plan-decision")?.size ?? 0))
		.toBeGreaterThan(0);
	await page.getByRole("button", { name: "Decisions", exact: true }).click();
	await expect(page.locator(".plan-decision-layer [role=dialog]")).toHaveCount(0);
	await expect.poll(() => page.evaluate(() => CSS.highlights.get("plan-decision")?.size ?? 0)).toBe(
		0,
	);
	await page.getByRole("button", { name: "Document", exact: true }).click();
	await expect(marker(page)).toBeVisible();
});

test("ordinary prose edits retain the marker; deletion orphans it for both readers after reload", async ({ join, room }) => {
	let ana = await join("ana");
	let ben = await join("ben");
	await openJevWire(ben, room);
	await decide(ana, room);
	await ben.getByRole("button", { name: "Document", exact: true }).click();
	await expect(marker(ben)).toBeVisible();

	await prose(ana).click();
	await ana.keyboard.press("End");
	await ana.keyboard.type(" For one team.");
	await expect(marker(ana)).toBeVisible();
	await expect(marker(ben)).toBeVisible();

	let edited = proseBlock(ana);
	await edited.selectText();
	await ana.keyboard.press("Backspace");
	await expect(marker(ana)).toHaveCount(0);
	await expect(marker(ben)).toHaveCount(0);
	await ana.getByRole("button", { name: /^Decisions/ }).click();
	await expect(ana.getByRole("button", { name: "1 resolved", exact: true })).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await expect.poll(() => proseOrphaned(ana)).toBe(true);
	await expect(ana.locator('[data-document-view="decisions"]')).toContainText(OPTION);

	await ben.reload();
	await ready(ben);
	await openJevWire(ben, room);
	await ben.getByRole("button", { name: /^Decisions/ }).click();
	await expect(ben.getByRole("button", { name: "1 resolved", exact: true })).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await expect.poll(() => proseOrphaned(ben)).toBe(true);
	await expect(ben.locator('[data-document-view="decisions"]')).toContainText(OPTION);
});

test("Backspace after a hidden decided card moves into its prose without deleting the decision", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);
	let trailing = afterHiddenCard(page);
	await expect(trailing).toBeEmpty();
	await trailing.click();
	await page.keyboard.type("Following detail.");
	let following = content(page).locator("p").filter({ hasText: "Following detail." });
	await expect(following).toHaveText("Following detail.");
	await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
	await page.keyboard.press("Backspace");
	await expect.poll(() =>
		content(page).evaluate(() => {
			let selection = getSelection();
			return {
				text: selection?.anchorNode?.textContent,
				offset: selection?.anchorOffset,
			};
		})
	).toEqual({ text: `We decided: ${OPTION}`, offset: `We decided: ${OPTION}`.length });
	await page.keyboard.type(" Updated.");

	await expect(proseBlock(page)).toContainText(`We decided: ${OPTION} Updated.`);
	await expect(content(page)).toContainText("Following detail.");
	await expect(marker(page)).toBeVisible();
	await page.getByRole("button", { name: /^Decisions/ }).click();
	await expect(page.getByRole("button", { name: "1 resolved", exact: true })).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await expect.poll(() => proseOrphaned(page)).toBe(false);
	await page.reload();
	await page.getByRole("button", { name: "Document", exact: true }).click();
	await expect(proseBlock(page)).toContainText(`We decided: ${OPTION} Updated.`);
	await expect(content(page)).toContainText("Following detail.");
	await expect(marker(page)).toBeVisible();
});

test("Backspace from an empty paragraph after resolved prose keeps the decision", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);
	await proseBlock(page).selectText();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Enter");
	await page.keyboard.press("Backspace");

	await expect(content(page)).toContainText(`We decided: ${OPTION}`);
	await expect(marker(page)).toBeVisible();
	await page.getByRole("button", { name: /^Decisions/ }).click();
	await expect(page.getByRole("button", { name: "1 resolved", exact: true })).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await expect.poll(() => proseOrphaned(page)).toBe(false);
});

test("Reopen leaves prose, restores the card beneath it, and a re-decision replaces it", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);
	await sendChat(page, "Keep the pilot accessible to keyboard-only users.");

	let popover = await openPopover(page);
	await popover.getByRole("button", { name: "Reopen", exact: true }).click();
	let reopened = card(page);
	await expect(reopened).toContainText("Previously chosen by @ana: Start with a small pilot.");
	let [paragraph, reopenedCard] = await Promise.all([
		prose(page).boundingBox(),
		reopened.boundingBox(),
	]);
	expect(paragraph).toBeTruthy();
	expect(reopenedCard).toBeTruthy();
	expect(paragraph!.y).toBeLessThan(reopenedCard!.y);

	await reopened.getByRole("button", { name: "Add an option", exact: true }).click();
	await reopened.getByRole("textbox", { name: "New option", exact: true }).fill(
		"Run a full launch",
	);
	await page.keyboard.press("Enter");
	await reopened.getByText("Run a full launch", { exact: true }).click();
	await expect(reopened.getByRole("radio", { name: "Run a full launch", exact: true }))
		.toBeChecked();
	await scriptProse("Run a full launch");
	await reopened.getByRole("button", { name: "Save", exact: true }).click();
	await expect(prose(page, "Run a full launch")).toBeVisible();
	await expect(content(page).getByText(/^We decided:/)).toHaveCount(1);
});

test("Discard removes only the marker and retains the prose", async ({ join, room }) => {
	let page = await join("ana");
	await decide(page, room);
	let popover = await openPopover(page);
	await popover.getByRole("button", { name: "Discard", exact: true }).click();
	await expect(popover).toContainText("Discard this decision?");
	await popover.getByRole("button", { name: "Discard decision", exact: true }).click();
	await expect(marker(page)).toHaveCount(0);
	await expect(prose(page)).toBeVisible();
});

test("a narrow document retains its resolved-prose lane while the marker scrolls away", async ({ join, room }) => {
	let page = await join("ana", { viewport: { width: 800, height: 600 } });
	await decide(page, room);
	let resolved = `We decided: ${OPTION}`;
	let edited = `${resolved} Still here.`;
	await prose(page).selectText();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.type(" Still here.");
	await expect(content(page).getByText(edited, { exact: true })).toBeVisible();
	for (let index = 0; index < 32; index++) {
		await page.keyboard.press("Enter");
		await page.keyboard.type("Later implementation detail.");
	}
	expect(
		await content(page).locator("p").evaluateAll(nodes =>
			nodes.map(node => node.textContent?.trim()).find(text => text)
		),
	).toBe(edited);
	let scroller = page.locator("[data-plan-scroll]");
	let gutter = await content(page).evaluate(element =>
		Number.parseFloat(getComputedStyle(element).paddingInlineStart)
	);
	expect(gutter).toBeGreaterThan(0);
	await scroller.evaluate(element => element.scrollTop = element.scrollHeight);
	expect(
		await content(page).evaluate(element =>
			Number.parseFloat(getComputedStyle(element).paddingInlineStart)
		),
	).toBe(gutter);
	await expect(marker(page)).toHaveCount(0);
	await scroller.evaluate(element => element.scrollTop = 0);
	await expect(marker(page)).toBeVisible();
	let [mark, paragraph] = await Promise.all([
		marker(page).boundingBox(),
		proseBlock(page).boundingBox(),
	]);
	expect(mark).toBeTruthy();
	expect(paragraph).toBeTruthy();
	expect(mark!.x + mark!.width).toBeLessThanOrEqual(paragraph!.x);
});

test("a failed prose job is visible on the opening message and Retry uses the corrected script", async ({ join, room }) => {
	let page = await join("ana");
	await scriptProse(OPTION, "another-card");
	await openJevWire(page, room);
	await keepCompany(page, room);
	let source = await sendChat(page, QUESTION);
	await sendChat(page, OPTION);
	await page.getByRole("button", { name: "Document", exact: true }).click();
	await card(page).getByText(OPTION, { exact: true }).click();
	await card(page).getByRole("button", { name: "Save", exact: true }).click();
	await waitForProseJob(page, "failed");
	let opening = page.locator(`[data-chat-message-id="${source}"]`);
	await opening.getByRole("button", { name: /Analysis for message/ }).click();
	let jobs = page.getByRole("group", { name: "Background jobs" });
	await expect(jobs).toContainText("prose failed");
	await scriptProse(OPTION);
	await jobs.getByRole("button", { name: "Retry prose job", exact: true }).click();
	await waitForProseJob(page, "done");
	await expect(prose(page)).toBeVisible();
});

test("a write-up shows one quiet line in the document; failure and Retry live in Decisions", async ({ join, room }) => {
	let page = await join("ana");
	await scriptProse(OPTION, "another-card");
	await openJevWire(page, room);
	await keepCompany(page, room);
	await sendChat(page, QUESTION);
	await sendChat(page, OPTION);
	await page.getByRole("button", { name: "Document", exact: true }).click();
	await card(page).getByText(OPTION, { exact: true }).click();
	await card(page).getByRole("button", { name: "Save", exact: true }).click();
	await waitForProseJob(page, "failed");
	let writing = content(page).locator("[data-plan-writing-up]");
	await expect(content(page).locator("[data-card-settled]")).toHaveCount(0);
	await expect(writing).toHaveCount(0);
	let decisions = page.locator('[data-document-view="decisions"]');
	let show = async () => {
		await page.getByRole("button", { name: /^Decisions/ }).click();
		let history = page.getByRole("button", { name: "1 resolved", exact: true });
		if (await history.getAttribute("aria-expanded") === "false") await history.click();
		await expect(history).toHaveAttribute("aria-expanded", "true");
		await expect(decisions.getByRole("button", { name: "Retry write-up", exact: true }))
			.toBeVisible();
		await expect(decisions).toContainText("Couldn't write this up");
	};
	await show();

	await page.reload();
	await ready(page);
	await show();
	await openJevWire(page, room);
	await scriptProse(OPTION, "$target", { hold: true });
	try {
		await decisions.getByRole("button", { name: "Retry write-up", exact: true }).click();
		await expect(decisions).toContainText("Writing up…");
		await expect(decisions).not.toContainText("Couldn't write this up");
		await page.getByRole("button", { name: "Document", exact: true }).click();
		await expect(writing).toHaveText("Writing up a decision…");
	} finally {
		await releasePlannerJob("prose");
	}
	await waitForProseJob(page, "done");
	await expect(prose(page)).toBeVisible();
	await expect(writing).toHaveCount(0);
});

test("the collapse is inert, shrinks, and permits a collaborator to reopen before a reduced-motion Save", async ({ join, room }) => {
	let page = await join("ana");
	let ben = await join("ben");
	await scriptProse(OPTION, "$target", { hold: true });
	await openJevWire(page, room);
	await sendChat(page, QUESTION);
	await sendChat(page, OPTION);
	await page.getByRole("button", { name: "Document", exact: true }).click();
	let decision = card(page);
	await decision.getByText(OPTION, { exact: true }).click();
	// Hold the closing node while inspecting its transition and interrupting it with Reopen.
	await pauseClockNow(page);
	await page.evaluate(() => {
		let observer = new MutationObserver(() => {
			let closing = document.querySelector("[data-decision-collapsing]");
			if (!closing) return;
			closing.getBoundingClientRect();
			for (let animation of closing.getAnimations({ subtree: true })) animation.pause();
			observer.disconnect();
		});
		observer.observe(document.body, { attributes: true, childList: true, subtree: true });
	});
	await decision.getByRole("button", { name: "Save", exact: true }).click();
	let closing = page.locator("[data-decision-collapsing]");
	await expect(closing).toHaveCount(1);
	await expect(closing).toHaveAttribute("aria-hidden", "true");
	await expect(closing).toHaveAttribute("inert", "");
	let heights = await closing.evaluate(element => {
		let animations = element.getAnimations({ subtree: true });
		if (!animations.length) throw new Error("The closing card has no transition to sample.");
		let samples: number[] = [];
		for (let at of [0, 0.25, 0.5, 0.75]) {
			for (let animation of animations) {
				animation.currentTime = at * Number(animation.effect!.getTiming().duration);
			}
			samples.push(element.getBoundingClientRect().height);
		}
		return samples;
	});
	expect(heights[0]).toBeGreaterThan(0);
	expect(heights.some(height => height > 0 && height < heights[0]!)).toBe(true);
	await ben.getByRole("button", { name: /^Decisions/ }).click();
	let history = ben.getByRole("button", { name: "1 resolved", exact: true });
	if (await history.getAttribute("aria-expanded") === "false") await history.click();
	let reopen = ben.locator('[data-document-view="decisions"]')
		.getByRole("button", { name: "Reopen", exact: true });
	await expect(reopen).toBeVisible();
	await expect(closing).toHaveCount(1);
	try {
		await reopen.click();
	} finally {
		await releasePlannerJob("prose");
	}
	await page.clock.resume();
	await expect(card(page)).toBeVisible();
	await card(page).getByText(OPTION, { exact: true }).click();
	await expect(card(page).getByRole("button", { name: "Save", exact: true })).toBeEnabled();

	await page.emulateMedia({ reducedMotion: "reduce" });
	await card(page).getByText(OPTION, { exact: true }).click();
	await scriptProse(OPTION);
	await card(page).getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.locator("[data-decision-collapsing]")).toHaveCount(0);
	await expect(marker(page)).toBeVisible();
	await page.emulateMedia({ reducedMotion: "no-preference" });
});
