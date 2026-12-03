import { expect } from "@playwright/test";
import { plate, scan, test } from "./fixture";

/**
 * The Decisions inbox on its design-audit fixtures: the sidebar's switch and list, the past
 * decisions under it, and the inbox view stepping with K and J and moving on after a save, or
 * showing a past decision to read, all with the production components.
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
	let list = audit.locator(".decision-rows").filter({
		has: page.locator('[data-decision-row][aria-current="page"]'),
	});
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
		let specimen = audit.locator(".design-audit-inbox-grid").nth(3).locator(".project-sidebar")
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
			"/decisions/past/doc-decisions-sidebar/past-density",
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
			'[data-audit-item="decisions-inbox"] .design-audit-inbox-grid:nth-of-type(4)',
		);
	},
);

test(
	"past decisions are listed under the open ones with nothing typed, the one on screen current",
	async ({ page }, info) => {
		let grid = plate(page, "decisions-inbox").locator(".design-audit-inbox-grid").nth(2);
		let specimen = grid.locator(".project-sidebar").first();
		await specimen.scrollIntoViewIfNeeded();
		await expect(specimen.getByRole("heading", { name: "2 open in 1 project" })).toBeVisible();
		await expect(specimen.getByRole("heading", { name: "Past decisions" })).toBeVisible();
		let past = specimen.locator("[data-decision-past]");
		await expect(past).toHaveCount(4);
		let current = past.nth(2);
		await expect(current).toHaveAttribute("aria-current", "page");
		await expect(current).toContainText("Discarded");
		await expect(specimen.locator('[aria-current="page"]')).toHaveCount(1);
		await expect(past.nth(3)).toContainText("Expired");
		// On the row on screen, how it closed steps up to the secondary ink, as its place does.
		let ink = (selector: string) =>
			current.locator(selector).evaluate(element => getComputedStyle(element).color);
		expect(await ink(".decision-row-outcome")).toBe(await ink(".decision-row-place"));
		expect(
			await past.nth(3).locator(".decision-row-outcome").evaluate(element =>
				getComputedStyle(element).color
			),
		).not.toBe(await ink(".decision-row-place"));
		await expect(specimen.getByRole("button", { name: "Show more past decisions" })).toBeVisible();
		await expect(grid.getByRole("status").filter({ hasText: "Loading past decisions…" }))
			.toBeVisible();
		await expect(grid.getByText("Couldn't load past decisions.")).toBeVisible();
		await scan(
			page,
			info,
			"decisions-inbox-past-browse",
			'[data-audit-item="decisions-inbox"] .design-audit-inbox-grid:nth-of-type(3)',
		);
	},
);

test(
	"a past decision shows to read: the answer chosen, who answered, nothing to answer or step to",
	async ({ page }, info) => {
		let audit = plate(page, "decisions-inbox");
		let answered = audit.getByRole("group", { name: "Past decision, answered" });
		await answered.scrollIntoViewIfNeeded();
		await expect(answered.locator(".decisions-inbox-position")).toHaveText("Past decision");
		let card = answered.locator("[data-past-card]");
		await expect(card.getByRole("heading", { name: "Sidebar density?" })).toBeVisible();
		await expect(card.locator(".question-option[data-selected]")).toHaveText(
			/Compact rows, comfortable section spacing/,
		);
		await expect(card.locator(".question-option")).toHaveCount(3);
		await expect(card).toContainText(/Answered by @olivia/);
		await expect(answered.getByRole("link", { name: "Open in document" })).toHaveAttribute(
			"href",
			"/documents/octo-org/chopin/decisions-sidebar?decision=past-density",
		);
		await expect(answered.getByRole("link", { name: "Decisions sidebar" })).toBeVisible();
		// Nothing answers it, and K and J have nothing to step to.
		await expect(card.getByRole("radio")).toHaveCount(0);
		await expect(card.getByRole("checkbox")).toHaveCount(0);
		await expect(card.getByRole("textbox")).toHaveCount(0);
		await expect(answered.getByRole("button", { name: /^(Save|Reopen|Discard)/ })).toHaveCount(0);
		await expect(answered.getByRole("button", { name: /decision$/ })).toHaveCount(0);
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		await page.keyboard.press("j");
		await page.keyboard.press("k");
		await expect(card.locator(".question-option[data-selected]")).toHaveText(
			/Compact rows, comfortable section spacing/,
		);

		let two = audit.getByRole("group", { name: "Past decision, two questions" });
		await expect(two.locator(".question-option[data-selected]")).toHaveText([
			/Comfortable/,
			/44px/,
		]);
		let discarded = audit.getByRole("group", { name: "Past decision, discarded" });
		await expect(discarded.locator("[data-past-card]")).toContainText("Discarded by @olivia");
		let expired = audit.getByRole("group", { name: "Past decision, expired" });
		await expect(expired.locator("[data-past-card]")).toContainText(
			"Nobody answered this question",
		);
		let cancelled = audit.getByRole("group", { name: "Past decision, cancelled" });
		await expect(cancelled.locator("[data-past-card]")).toContainText("Machine list density?");
		await expect(cancelled.locator("[data-past-card]")).toContainText("Cancelled by @olivia");
		let missing = audit.getByRole("group", { name: "Past decision, not found" });
		await expect(missing.getByRole("heading", { name: "This decision can't be found" }))
			.toBeVisible();
		await expect(missing.getByRole("link", { name: "Open in document" })).toHaveCount(0);
		await scan(
			page,
			info,
			"decisions-inbox-past-cards",
			'[data-audit-item="decisions-inbox"] .design-audit-inbox-frame:has([data-past-card])',
		);
	},
);

test("a past row whose decision was opened again since goes to its open address", async ({ page }) => {
	let reopened = plate(page, "decisions-inbox").getByRole("group", {
		name: "Past decision, opened again",
	});
	await reopened.scrollIntoViewIfNeeded();
	// Its own read finds nothing; its document is read again, and it is open there.
	await expect(reopened.locator(".decisions-inbox-position")).toHaveText("13 of 13");
	await expect(reopened.getByRole("heading", { name: "This decision can't be found" }))
		.toHaveCount(0);
	await expect(reopened.locator("[data-inbox-card]")).toBeVisible();
});
