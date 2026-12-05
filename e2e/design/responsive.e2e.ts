import { expect } from "@playwright/test";
import { plate, test } from "./fixture";

test("controls and document content reflow at 200% text size", async ({ page }) => {
	let field = page.getByRole("textbox", { name: "Default", exact: true });
	let originalSize = await field.evaluate(element =>
		parseFloat(getComputedStyle(element).fontSize)
	);
	await page.evaluate(() => document.documentElement.style.fontSize = "200%");
	let enlargedSize = await field.evaluate(element =>
		parseFloat(getComputedStyle(element).fontSize)
	);
	expect(enlargedSize).toBeGreaterThan(originalSize * 1.5);
	for (let id of ["fields", "callouts", "interactive-document-actions"]) {
		let section = plate(page, id);
		await section.scrollIntoViewIfNeeded();
		let width = await section.evaluate(element => ({
			client: element.clientWidth,
			scroll: element.scrollWidth,
		}));
		expect(width.scroll, `${id} must reflow rather than clip text`).toBeLessThanOrEqual(
			width.client + 1,
		);
	}
	await field.fill("Readable at increased text size");
	await expect(field).toHaveValue("Readable at increased text size");
});

test("wide table retains its own scroll lane", async ({ page }) => {
	let table = plate(page, "table");
	await table.scrollIntoViewIfNeeded();
	// The phone specimen's document is narrower than its table, so the table scrolls itself.
	let lane = table.locator(".design-audit-phone-table .plan-content table");
	let metrics = await lane.evaluate(element => ({
		client: element.clientWidth,
		scroll: element.scrollWidth,
		overflow: getComputedStyle(element).overflowX,
	}));
	expect(metrics.overflow).toBe("auto");
	expect(metrics.scroll).toBeGreaterThan(metrics.client);
});

test(
	"a reader reaches a wide table's hidden columns from the keyboard, and a table that fits is no tab stop",
	async ({ page }, info) => {
		let table = plate(page, "table");
		await table.scrollIntoViewIfNeeded();
		// The audit's documents are read-only: no caret can carry a reader into a cell.
		let lane = table.locator(".design-audit-phone-table .plan-content table");
		await expect(lane).toHaveAttribute("tabindex", "0");
		await lane.focus();
		await page.keyboard.press("ArrowRight");
		await expect.poll(() => lane.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
		if (info.project.name === "wide") {
			let fits = table.locator(".design-audit-table-states > div").first().locator(
				".plan-content table",
			);
			await expect.poll(() => fits.evaluate(element => element.scrollWidth <= element.clientWidth))
				.toBe(true);
			await expect(fits).not.toHaveAttribute("tabindex");
		}
	},
);

test("code that doesn't wrap keeps a keyboard-reachable scroll lane", async ({ page }, info) => {
	let preview = plate(page, "code").locator(".planCode[data-plan-nowrap]")
		.getByRole("group", { name: "Code", exact: true });
	await expect(preview).toHaveAttribute("tabindex", "0");
	await preview.focus();
	await expect(preview).toBeFocused();
	let metrics = await preview.evaluate(element => ({
		client: element.clientWidth,
		scroll: element.scrollWidth,
	}));
	if (info.project.name === "narrow") {
		expect(metrics.scroll).toBeGreaterThan(metrics.client);
		await page.keyboard.press("ArrowRight");
		await expect.poll(() => preview.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
	}
});
