/**
 * A callout folded to its title, as a plan writes each invariant it proves: closed it shows its
 * title and Show more, opened every block, a disclosure and a figure among them; a caret in its
 * body opens it and Show less closes it; and the block menu chooses how much stays in view.
 */

import { content, expect, test, written } from "./room";

import type { Locator, Page } from "@playwright/test";

const TITLE = "Invariant: only an admin can list promotions";

const CARD = `# Promotions

<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="${TITLE}" fold="0">

The handler checks the caller's role before it reads anything.

<Details summary="Scenario: a customer calling the list handler gets 403 and no statement runs">

\`\`\`gherkin
Scenario: a customer calling the list handler gets 403 and no statement runs
  Given a customer
  When they list promotions
  Then they get 403
\`\`\`

</Details>

<Figure>

![The model's states](https://example.com/model.png)

<Caption>The model's states and the steps between them.</Caption>

</Figure>

</Callout>

After the card.
`;

function callout(page: Page): Locator {
	return content(page).locator("aside[data-plan-type]").first();
}

function body(page: Page): Locator {
	return callout(page).locator(":scope > [data-plan-body]");
}

for (let scheme of ["light", "dark"] as const) {
	test(
		`a callout folded to its title shows only its title and Show more, and every block opened, in ${scheme}`,
		async ({ join, page, seed }, testInfo) => {
			await page.emulateMedia({ colorScheme: scheme });
			await page.setViewportSize({ width: 1280, height: 900 });
			await seed(CARD);
			await join("ana");

			let card = callout(page);
			await expect(card).toHaveAttribute("data-fold-state", "folded");
			await expect(card.getByRole("textbox", { name: "Callout title" })).toHaveText(TITLE);
			await expect(body(page)).toBeHidden();
			let more = card.getByRole("button", { name: "Show more" });
			await expect(more).toBeVisible();
			await expect(more).toHaveAttribute("aria-expanded", "false");
			// Closed, the card is its title row and the control under it, nothing else.
			let closed = await card.evaluate(element => {
				let heading = element.querySelector(".plan-callout-heading")!.getBoundingClientRect();
				let control = element.querySelector(".plan-callout-fold")!.getBoundingClientRect();
				let box = element.getBoundingClientRect();
				return { heading, control, box };
			});
			expect(closed.control.top).toBeGreaterThanOrEqual(closed.heading.bottom);
			expect(closed.control.top - closed.heading.bottom).toBeLessThan(12);
			expect(closed.box.bottom - closed.control.bottom).toBeLessThan(24);
			await page.screenshot({
				path: testInfo.outputPath(`callout-title-only-closed-${scheme}.png`),
			});

			await more.click();
			await expect(card).toHaveAttribute("data-fold-state", "open");
			await expect(body(page)).toBeVisible();
			await expect(card.getByText("The handler checks the caller's role")).toBeVisible();
			await expect(card.locator(".planDetails button.plan-details-toggle")).toBeVisible();
			await expect(card.locator("figure figcaption")).toHaveText(
				"The model's states and the steps between them.",
			);
			// The disclosure inside still opens for its reader.
			await card.locator(".planDetails button.plan-details-toggle").click();
			await expect(card.getByText("Then they get 403")).toBeVisible();
			await page.waitForTimeout(250);
			await page.screenshot({ path: testInfo.outputPath(`callout-title-only-open-${scheme}.png`) });

			await card.getByRole("button", { name: "Show less" }).click();
			await expect(card).toHaveAttribute("data-fold-state", "folded");
			await expect(body(page)).toBeHidden();
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
		},
	);
}

test("a caret entering a callout folded to its title opens it, and Show less closes it", async ({ join, seed }) => {
	await seed(CARD);
	let page = await join("ana");
	let card = callout(page);
	await expect(card).toHaveAttribute("data-fold-state", "folded");
	await body(page).evaluate(element => {
		let walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		let node = walker.nextNode()!;
		let range = document.createRange();
		range.setStart(node, 3);
		range.collapse(true);
		let selection = getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
	});
	await expect(card).toHaveAttribute("data-fold-state", "open");
	await expect(body(page)).toBeVisible();

	await card.getByRole("button", { name: "Show less" }).click();
	await expect(card).toHaveAttribute("data-fold-state", "folded");
	await expect(body(page)).toBeHidden();
});

test("the block menu chooses how much of a callout stays in view when closed, for every reader, a step of undo each", async ({ join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed(CARD.replace(' fold="0"', ""));
	let writer = await join("ana");
	let reader = await join("bo");
	let lead = (page: Page) => callout(page).getByText("The handler checks the caller's role");
	let summary = (page: Page) => callout(page).locator(".planDetails");
	await expect(callout(reader)).not.toHaveAttribute("data-fold-state");

	let open = async () => {
		await callout(writer).locator(".plan-callout-heading").hover();
		let handle = writer.locator("[data-block-handle]");
		await expect(handle).toBeVisible();
		await handle.click();
		return writer.getByRole("group", { name: "Fold" });
	};
	let choose = async (item: string) => {
		await (await open()).getByRole("menuitem", { name: item }).click();
	};

	// Every choice the attribute takes, with the callout's own unavailable.
	let choices = await open();
	await expect(choices.getByRole("menuitem")).toHaveText([
		"Title only",
		"Title and 1 block",
		"Title and 2 blocks",
		"Title and 3 blocks",
		"Unfold",
	]);
	await expect(choices.getByRole("menuitem", { name: "Unfold" })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await writer.keyboard.press("Escape");

	await choose("Title and 1 block");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="1">`));
	await expect(callout(reader)).toHaveAttribute("data-fold-state", "folded");
	await expect(lead(reader)).toBeVisible();
	await expect(summary(reader)).toBeHidden();

	await choose("Title only");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="0">`));
	await expect(body(reader)).toBeHidden();
	await expect((await open()).getByRole("menuitem", { name: "Title only" })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await writer.keyboard.press("Escape");

	await choose("Unfold");
	await written(writer, room, new RegExp(`title="${TITLE}">`));
	await expect(callout(reader)).not.toHaveAttribute("data-fold-state");
	await expect(summary(reader)).toBeVisible();

	await content(writer).getByText("After the card.").click();
	await writer.keyboard.press("ControlOrMeta+z");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="0">`));
	await expect(body(reader)).toBeHidden();
	await writer.keyboard.press("ControlOrMeta+z");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="1">`));
	await expect(lead(reader)).toBeVisible();
	await expect(summary(reader)).toBeHidden();
});

test("a fold chosen from the block menu closes a callout its writer had opened", async ({ join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed(CARD.replace(' fold="0"', ' fold="1"'));
	let writer = await join("ana");
	let card = callout(writer);
	let choose = async (item: string) => {
		await card.locator(".plan-callout-heading").hover();
		await writer.locator("[data-block-handle]").click();
		await writer.getByRole("group", { name: "Fold" }).getByRole("menuitem", { name: item }).click();
	};

	await card.getByRole("button", { name: "Show more" }).click();
	await expect(card).toHaveAttribute("data-fold-state", "open");
	await choose("Title only");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="0">`));
	await expect(card).toHaveAttribute("data-fold-state", "folded");
	await expect(body(writer)).toBeHidden();

	// Opened, unfolded, then folded again: closed all the same.
	await card.getByRole("button", { name: "Show more" }).click();
	await choose("Unfold");
	await expect(card).not.toHaveAttribute("data-fold-state");
	await choose("Title and 1 block");
	await written(writer, room, new RegExp(`title="${TITLE}" fold="1">`));
	await expect(card).toHaveAttribute("data-fold-state", "folded");
	await expect(card.locator(".planDetails")).toBeHidden();
});
