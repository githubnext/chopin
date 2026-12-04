import { expect } from "@playwright/test";
import { plate, test } from "./fixture";

test.use({ visualReview: true });

test("named blockers use one row hover surface and no arrow tooltip", async ({ page }) => {
	let trigger = plate(page, "build-blockers").getByRole("button", {
		name: "1 investigation left. Show blockers",
		exact: true,
	});
	await trigger.click();
	let popup = page.getByRole("dialog", { name: "Build blockers", exact: true });
	let row = popup.getByRole("button", {
		name: "Open: Compare cold-start times",
		exact: true,
	});
	await expect(row).toBeVisible();
	await expect(popup.getByRole("button")).toHaveCount(1);
	let rest = await row.evaluate(element => getComputedStyle(element).backgroundColor);
	await row.getByText("Compare cold-start times", { exact: true }).hover();
	await expect.poll(() => row.evaluate(element => getComputedStyle(element).backgroundColor)).not
		.toBe(rest);
	await expect(row.locator("svg")).toHaveCount(2);
	await expect(row.locator("button")).toHaveCount(0);
	await row.locator(".build-blocker-arrow").hover();
	// The resolved-comments plate shows a hover preview, a real tooltip, at rest.
	await expect(
		page.getByRole("tooltip").and(
			page.locator(':not([data-audit-item="resolved-comments"] [role="tooltip"])'),
		),
	).not.toBeVisible();
	let peer = plate(page, "build-blockers").getByRole("status");
	expect(await row.evaluate(element => getComputedStyle(element).fontSize))
		.toBe(await peer.evaluate(element => getComputedStyle(element).fontSize));
	await row.click();
	await expect(popup).not.toBeVisible();
	await expect(peer).toHaveText("Open: Compare cold-start times");
});

test("blocker keyboard and outside dismissal retain the selected investigation identity", async ({ page }) => {
	let trigger = plate(page, "build-blockers").getByRole("button", {
		name: "2 investigations left. Show blockers",
		exact: true,
	});
	await trigger.focus();
	await trigger.press("Enter");
	let popup = page.getByRole("dialog", { name: "Build blockers", exact: true });
	let first = popup.getByRole("button", { name: "Open: Compare cold-start times", exact: true });
	await expect(first).toBeFocused();
	await first.press("Escape");
	await expect(popup).not.toBeVisible();
	await expect(trigger).toBeFocused();
	await trigger.click();
	await page.getByRole("heading", { name: "Build blockers", exact: true }).click();
	await expect(popup).not.toBeVisible();
	await trigger.click();
	await popup.getByRole("button", { name: "Open: Measure cache memory usage", exact: true })
		.click();
	await expect(plate(page, "build-blockers").getByRole("status"))
		.toHaveText("Open: Measure cache memory usage");
});

test("hover previews can be pinned by click without closing or stealing focus", async ({ page }) => {
	let trigger = plate(page, "build-blockers").getByRole("button", {
		name: "1 investigation left. Show blockers",
		exact: true,
	});
	await trigger.hover();
	let popup = page.getByRole("dialog", { name: "Build blockers", exact: true });
	await expect(popup).toBeVisible();
	await expect(popup.getByRole("button")).not.toBeFocused();
	await trigger.click();
	await page.getByRole("heading", { name: "Build blockers", exact: true }).hover();
	await expect(popup).toBeVisible();
	await page.getByRole("heading", { name: "Build blockers", exact: true }).click();
	await expect(popup).not.toBeVisible();
});
