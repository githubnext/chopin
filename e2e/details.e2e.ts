/**
 * A disclosure as a reader and a writer meet it: a quiet summary line with a chevron, its blocks
 * closed until the reader opens them (by pointer or keyboard, each reader for themselves), a caret
 * that lands in its blocks opening it, the summary edited in place and undone, Add and Remove
 * disclosure from the block menu, the slash command, a second reader, and a phone reading it.
 */

import { content, expect, test, written } from "./room";

import type { Locator, Page } from "@playwright/test";

const SUMMARY = "Scenario: a customer calling the list handler gets 403 and no statement runs";

const FOLDED = `# Promotions

<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Invariant: only an admin can list promotions" fold="1">

<Details summary="${SUMMARY}">

\`\`\`gherkin
@test @proved @spot_customer_list_gets_403
Scenario: a customer calling the list handler gets 403 and no statement runs
  Given a customer
  When they list promotions
  Then they get 403
\`\`\`

</Details>

</Callout>

After the callout.
`;

function disclosure(page: Page): Locator {
	return content(page).locator(".planDetails").first();
}

function toggle(page: Page): Locator {
	return disclosure(page).locator("button.plan-details-toggle");
}

for (let scheme of ["light", "dark"] as const) {
	test(
		`a disclosure shows one quiet line and opens for its reader, in ${scheme}`,
		async ({ join, page, seed }, testInfo) => {
			await page.emulateMedia({ colorScheme: scheme });
			await page.setViewportSize({ width: 1280, height: 900 });
			await seed(FOLDED);
			await join("ana");

			let details = disclosure(page);
			let button = toggle(page);
			let body = details.locator(":scope > [data-plan-body]");
			await expect(button).toHaveAttribute("aria-expanded", "false");
			await expect(button).toHaveAccessibleName(SUMMARY);
			await expect(details.getByRole("textbox", { name: "Disclosure summary" })).toHaveText(
				SUMMARY,
			);
			await expect(body).toBeHidden();
			await expect(button).toHaveAttribute("aria-controls", (await body.getAttribute("id"))!);
			// The chevron stands by the summary's first line, however many lines the summary wraps to.
			let line = await details.locator(".plan-details-row").evaluate(row => {
				let chevron = row.querySelector(".plan-details-chevron")!.getBoundingClientRect();
				let summary = row.querySelector(".plan-details-summary")!;
				let style = getComputedStyle(summary);
				let first = summary.getBoundingClientRect().top + Number.parseFloat(style.paddingTop)
					+ Number.parseFloat(style.lineHeight) / 2;
				return {
					chevron: chevron.top + chevron.height / 2,
					first,
					right: row.getBoundingClientRect().right,
					edge: row.closest("aside")!.getBoundingClientRect().right,
				};
			});
			expect(Math.abs(line.chevron - line.first)).toBeLessThan(2);
			expect(line.right).toBeLessThanOrEqual(line.edge);
			await page.screenshot({ path: testInfo.outputPath(`details-closed-${scheme}.png`) });

			await button.click();
			await expect(button).toHaveAttribute("aria-expanded", "true");
			await expect(body).toBeVisible();
			await expect(body).toContainText("Then they get 403");
			await page.waitForTimeout(250);
			await page.screenshot({ path: testInfo.outputPath(`details-open-${scheme}.png`) });

			// The keyboard closes and opens it again.
			await button.focus();
			await page.keyboard.press("Enter");
			await expect(button).toHaveAttribute("aria-expanded", "false");
			await page.keyboard.press("Space");
			await expect(button).toHaveAttribute("aria-expanded", "true");
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
		},
	);
}

test("each reader opens a disclosure for themselves, and the document never changes", async ({ join, room, seed }) => {
	await seed(FOLDED);
	let writer = await join("ana");
	let reader = await join("bo");
	await toggle(writer).click();
	await expect(toggle(writer)).toHaveAttribute("aria-expanded", "true");
	await expect(toggle(reader)).toHaveAttribute("aria-expanded", "false");
	await written(writer, room, /<Details summary="Scenario: a customer calling[^"]*">\n/);
});

/** Put the page's caret in a disclosure's blocks, as an arrow key or a search can. */
async function caretInBody(page: Page): Promise<void> {
	await disclosure(page).evaluate(element => {
		let text = element.querySelector("[data-plan-body] [data-plan-source]")!;
		let walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
		let node = walker.nextNode()!;
		let range = document.createRange();
		range.setStart(node, 1);
		range.collapse(true);
		let selection = getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
	});
}

test("a caret that lands in a closed disclosure's blocks opens it", async ({ join, seed }) => {
	await seed(FOLDED);
	let page = await join("ana");
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
	await caretInBody(page);
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
});

test("the chevron closes a disclosure the caret opened, and opens it again", async ({ join, seed }) => {
	await seed(FOLDED);
	let page = await join("ana");
	let body = disclosure(page).locator(":scope > [data-plan-body]");
	await caretInBody(page);
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");

	await toggle(page).click();
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
	await expect(body).toBeHidden();

	await toggle(page).click();
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
	await expect(body).toBeVisible();
});

test("the summary is edited in place, saved, undone, and reaches another reader", async ({ join, room, seed }) => {
	await seed(FOLDED);
	let writer = await join("ana");
	let reader = await join("bo");
	let summary = disclosure(writer).getByRole("textbox", { name: "Disclosure summary" });
	await summary.click();
	await writer.keyboard.press("End");
	await writer.keyboard.type(", whatever the id");
	await written(
		writer,
		room,
		/summary="Scenario: a customer calling the list handler gets 403 and no statement runs, whatever the id"/,
	);
	await expect(toggle(reader)).toHaveAccessibleName(`${SUMMARY}, whatever the id`);

	await writer.keyboard.press("Enter");
	await expect(summary).not.toBeFocused();
	await content(writer).getByText("After the callout.").click();
	await writer.keyboard.press("ControlOrMeta+z");
	await written(writer, room, new RegExp(`summary="${SUMMARY}"`));
});

test("the block menu puts blocks in a disclosure and takes it away, and the slash command adds one", async ({ join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed("# Disclosures\n\nBefore.\n\nFold me.\n\nAfter.\n");
	await join("ana");

	await content(page).getByText("Fold me.").hover();
	let handle = page.locator("[data-block-handle]");
	await expect(handle).toBeVisible();
	await handle.click();
	await page.getByRole("menuitem", { name: "Add disclosure" }).click();
	await expect(disclosure(page)).toBeVisible();
	await written(page, room, /Before\.\n\n<Details>\n {2}Fold me\.\n<\/Details>\n\nAfter\.\n$/);

	let summary = disclosure(page).getByRole("textbox", { name: "Disclosure summary" });
	await summary.click();
	await page.keyboard.type("Folded");
	await written(page, room, /<Details summary="Folded">/);

	await content(page).getByText("Fold me.").click();
	await page.keyboard.press("ControlOrMeta+/");
	await page.getByRole("menuitem", { name: "Remove disclosure" }).click();
	await written(page, room, /Before\.\n\nFold me\.\n\nAfter\.\n$/);
	await expect(content(page).locator(".planDetails")).toHaveCount(0);

	await content(page).getByText("After.").click();
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("/disclosure");
	await page.getByRole("option", { name: "Disclosure" }).click();
	await page.keyboard.type("Inside a new disclosure.");
	await written(page, room, /<Details>\n {2}Inside a new disclosure\.\n<\/Details>\n$/);
	await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
});

test("a phone reading the document opens a disclosure from its whole line", async ({ join, seed }) => {
	await seed(FOLDED);
	let phone = await join("ana", {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	let button = phone.locator(".planDetails button.plan-details-toggle");
	await expect(button).toHaveAttribute("aria-expanded", "false");
	await expect(button).toHaveText(SUMMARY);
	await button.click();
	await expect(button).toHaveAttribute("aria-expanded", "true");
	await expect(phone.locator(".planDetails [data-plan-body]")).toContainText("Then they get 403");
	expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
