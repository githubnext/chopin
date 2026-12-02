import { expect } from "@playwright/test";
import { plate, scan, test } from "./fixture";

/**
 * The Decisions inbox on its design-audit fixtures: the sidebar's switch and list, and the inbox
 * view stepping with K and J and moving on after a save, all with the production components.
 */
test.use({ visualReview: false });

test("the sidebar switch is two tabs over the panel they show", async ({ page }, info) => {
	let specimen = plate(page, "decisions-inbox").locator(".project-sidebar").first();
	let switcher = specimen.getByRole("tablist", { name: "Show in sidebar" });
	let decisions = switcher.getByRole("tab", { name: "Decisions, 12 open decisions" });
	let projects = switcher.getByRole("tab", { name: "Projects", exact: true });
	let panel = specimen.getByRole("tabpanel");
	await expect(decisions).toHaveAttribute("aria-selected", "true");
	await expect(panel).toHaveAccessibleName("Decisions, 12 open decisions");
	await expect(panel.locator("[data-decision-row]")).toHaveCount(2);
	await decisions.focus();
	await page.keyboard.press("ArrowLeft");
	await expect(projects).toHaveAttribute("aria-selected", "true");
	await expect(projects).toBeFocused();
	await expect(panel).toHaveAccessibleName("Projects");
	await expect(panel.locator("[data-decision-row]")).toHaveCount(0);
	await page.keyboard.press("ArrowRight");
	await expect(decisions).toHaveAttribute("aria-selected", "true");
	await expect(decisions).toBeFocused();
	// Only the selected tab is a Tab stop.
	await expect(projects).toHaveAttribute("tabindex", "-1");
	await scan(
		page,
		info,
		"decisions-inbox-sidebar",
		'[data-audit-item="decisions-inbox"] .design-audit-inbox-grid',
	);
});

test("the list's filter is a field of its own, and ⌘K is left to document search", async ({ page }) => {
	let audit = plate(page, "decisions-inbox");
	let filter = audit.getByRole("searchbox", { name: "Search decisions" }).first();
	await expect(filter).toHaveValue("verify create");
	let rows = audit.locator(".project-sidebar")
		.filter({ has: page.getByRole("searchbox", { name: "Search decisions" }) })
		.first()
		.locator("[data-decision-row]");
	await expect(rows).toHaveCount(4);
	await filter.fill("cart");
	await expect(rows).toHaveCount(2);
	await filter.press("Escape");
	await expect(filter).toHaveValue("");
	await expect(rows).toHaveCount(12);
	await expect(audit.locator(".decisions-filter").first().locator("kbd")).toHaveCount(0);
});

test("the list moves along its rows with the arrow keys, and shows more", async ({ page }) => {
	let audit = plate(page, "decisions-inbox");
	// The full list, the one with the card on screen.
	let list = audit.locator(".decision-rows").filter({ has: page.locator('[aria-current="page"]') });
	let rows = list.locator("[data-decision-row]");
	await expect(rows).toHaveCount(12);
	// Dividers come once each, newest first.
	await expect(list.locator(".decision-rows-day"))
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

test(
	"a listed card that can't be read gives way, offering the next one",
	async ({ page }, info) => {
		let inbox = plate(page, "decisions-inbox").getByRole("group", {
			name: "Inbox specimen, can't be found",
		});
		await inbox.scrollIntoViewIfNeeded();
		await expect(inbox.getByRole("heading", { name: "This decision can't be found" }))
			.toBeVisible();
		await expect(inbox.getByText("Checking this decision…")).toHaveCount(0);
		let next = inbox.getByRole("link", { name: "Next decision" });
		await expect(next).toHaveAttribute("href", "/decisions/doc-verify-create-category/admin");
		await next.click();
		await expect(inbox.locator(".decisions-inbox-position")).toHaveText("4 of 12");
		await scan(
			page,
			info,
			"decisions-inbox-pages",
			'[data-audit-item="decisions-inbox"] .design-audit-inbox-pages',
		);
	},
);

test("an address that is not open says so, and an empty inbox says what will appear", async ({ page }) => {
	let audit = plate(page, "decisions-inbox");
	let gone = audit.getByRole("group", { name: "Inbox specimen, not open" });
	await expect(gone.getByRole("heading", { name: "This decision isn't open" })).toBeVisible();
	await expect(gone.getByRole("link", { name: "Next decision" })).toBeVisible();
	let empty = audit.getByRole("group", { name: "Inbox specimen, empty" });
	await expect(empty.getByRole("heading", { name: "No open decisions" })).toBeVisible();
	await expect(empty.getByRole("button", { name: "Next decision" })).toHaveCount(0);
});

test(
	"a search lists past decisions under the open ones, which the arrow keys reach",
	async ({ page }, info) => {
		let audit = plate(page, "decisions-inbox");
		let specimen = audit.locator(".design-audit-inbox-grid").nth(2).locator(".project-sidebar")
			.first();
		await specimen.scrollIntoViewIfNeeded();
		let open = specimen.locator("[data-decision-row]");
		let past = specimen.locator("[data-decision-past]");
		await expect(specimen.getByRole("heading", { name: "Past decisions" })).toBeVisible();
		await expect(open).toHaveCount(1);
		await expect(past).toHaveCount(4);
		await expect(past.first()).toHaveAccessibleName(
			"Sidebar density. Answered: Compact rows, comfortable section spacing. chopin, Decisions sidebar",
		);
		await expect(past.first()).toHaveAttribute(
			"href",
			"/documents/octo-org/chopin/decisions-sidebar?decision=past-density",
		);
		await expect(past.nth(2)).toContainText("Discarded");

		// One list for the keys: down from the last open row is the first past one, and back.
		await open.first().focus();
		await page.keyboard.press("ArrowDown");
		await expect(past.first()).toBeFocused();
		await page.keyboard.press("ArrowUp");
		await expect(open.first()).toBeFocused();

		await specimen.getByRole("button", { name: "Show more past decisions" }).click();
		await expect(past).toHaveCount(6);
		await expect(specimen.getByRole("button", { name: "Show more past decisions" })).toHaveCount(0);

		// Typing narrows what was found at once, as it narrows the open ones, and searches again.
		await specimen.getByRole("searchbox", { name: "Search decisions" }).fill("density chopin");
		await expect(open).toHaveCount(1);
		await expect(past).toHaveCount(2);
		await scan(
			page,
			info,
			"decisions-inbox-past",
			'[data-audit-item="decisions-inbox"] .design-audit-inbox-grid:nth-of-type(3)',
		);
	},
);
