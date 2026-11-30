import { expect } from "@playwright/test";
import { plate, test } from "./fixture";

/**
 * The Decisions inbox on its design-audit fixtures: the sidebar's switch and list, and the inbox
 * view stepping with K and J and moving on after a save, all with the production components.
 */
test.use({ visualReview: false });

test("the sidebar switch is two tabs, and the arrow keys move between them", async ({ page }) => {
	let switcher = plate(page, "decisions-inbox").getByRole("tablist").first();
	let decisions = switcher.getByRole("tab", { name: "Decisions, 12 open decisions" });
	let projects = switcher.getByRole("tab", { name: "Projects", exact: true });
	await expect(decisions).toHaveAttribute("aria-selected", "true");
	await decisions.focus();
	await page.keyboard.press("ArrowLeft");
	await expect(projects).toHaveAttribute("aria-selected", "true");
	await expect(projects).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(decisions).toHaveAttribute("aria-selected", "true");
	await expect(decisions).toBeFocused();
});

test("the list moves along its rows with the arrow keys, and shows more", async ({ page }) => {
	let audit = plate(page, "decisions-inbox");
	let rows = audit.locator(".decision-rows").first().locator("[data-decision-row]");
	await expect(rows).toHaveCount(12);
	// Dividers come once each, newest first.
	await expect(audit.locator(".decision-rows").first().locator(".decision-rows-day"))
		.toHaveText(["Today", "Yesterday", "Earlier"]);
	await rows.first().focus();
	await page.keyboard.press("ArrowDown");
	await expect(rows.nth(1)).toBeFocused();
	await page.keyboard.press("ArrowUp");
	await expect(rows.first()).toBeFocused();

	let paged = audit.locator(".design-audit-inbox-scroll [data-decision-row]");
	await expect(paged).toHaveCount(25);
	await audit.getByRole("button", { name: "Show 5 more" }).click();
	await expect(paged).toHaveCount(30);
});

test("the inbox steps with K and J, and a save moves on to the next open card", async ({ page }) => {
	let inbox = plate(page, "decisions-inbox").getByRole("group", {
		name: "Inbox specimen",
		exact: true,
	});
	let position = inbox.locator(".decisions-inbox-position");
	await inbox.scrollIntoViewIfNeeded();
	await expect(position).toHaveText("2 of 12");
	await expect(inbox.getByRole("link", { name: "Open in document" }))
		.toHaveAttribute("href", /\/verify-create-promotion\?decision=savings$/);
	await expect(inbox.getByRole("heading", { name: "Up next" })).toBeVisible();

	// Outside any field, as another plate's composer takes the focus as the page opens.
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press("j");
	await expect(position).toHaveText("3 of 12");
	await page.keyboard.press("k");
	await page.keyboard.press("k");
	await expect(position).toHaveText("1 of 12");
	// The ends stop rather than wrap.
	await expect(inbox.getByRole("button", { name: "Previous decision" })).toBeDisabled();
	await inbox.getByRole("button", { name: "Next decision" }).click();
	await expect(position).toHaveText("2 of 12");

	let card = inbox.locator("[data-inbox-card]");
	await card.getByText("Per order line", { exact: true }).click();
	await card.getByRole("button", { name: "Next", exact: true }).click();
	await card.getByText("When both allow it", { exact: true }).click();
	await card.getByRole("button", { name: "Save", exact: true }).click();
	await expect(position).toHaveText("2 of 11");
	await expect(card.getByText("What should create_order answer when the cart is empty?"))
		.toBeVisible();
	await expect(inbox.getByRole("status").filter({ hasText: "Saved." }))
		.toHaveText("Saved. Next decision: Empty cart");
});

test("an address that is not open says so, and an empty inbox says what will appear", async ({ page }) => {
	let audit = plate(page, "decisions-inbox");
	let gone = audit.getByRole("group", { name: "Inbox specimen, not open" });
	await expect(gone.getByRole("heading", { name: "This decision isn't open" })).toBeVisible();
	await expect(gone.getByRole("link", { name: "Next decision" })).toBeVisible();
	let empty = audit.getByRole("group", { name: "Inbox specimen, empty" });
	await expect(empty.getByRole("heading", { name: "No open decisions" })).toBeVisible();
	await expect(empty.getByRole("button", { name: "Next decision" })).toHaveCount(0);
});
