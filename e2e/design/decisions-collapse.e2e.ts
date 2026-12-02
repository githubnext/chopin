import { expect } from "@playwright/test";
import { plate, scan, test } from "./fixture";

import type { Page } from "@playwright/test";

/**
 * The Decisions pane's collapsed view on its design-audit fixtures: Collapse all, one card opened
 * and collapsed again by keyboard with focus kept on its toggle, and the choice kept for the person.
 */
test.use({ visualReview: false });

function pane(page: Page, label: string) {
	return plate(page, "decisions").locator(".design-audit-decisions-sample").filter({
		has: page.getByText(label, { exact: true }),
	}).locator(".plan-decisions").first();
}

test(
	"Collapse all lists each card as its question and answer, and each opens on its own",
	async ({ page }, info) => {
		let decisions = pane(page, "One open decision with history");
		await decisions.scrollIntoViewIfNeeded();
		let summaries = decisions.locator("[data-decision-summary]");
		await expect(summaries).toHaveCount(0);
		await expect(decisions.getByRole("button", { name: "Collapse decision" })).toHaveCount(2);

		await decisions.getByRole("button", { name: "Collapse all", exact: true }).click();
		await expect(summaries).toHaveCount(2);
		let open = decisions.getByRole("button", {
			name: "How should we introduce the new document workflow? Unanswered",
		});
		let answered = decisions.getByRole("button", {
			name: "What auth system should we use? GitHub Apps",
		});
		await expect(open).toHaveAttribute("aria-expanded", "false");
		await expect(answered).toBeVisible();
		await expect(decisions.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();

		// By keyboard: the card opens with focus on what collapses it, and closes back onto itself.
		await open.focus();
		await page.keyboard.press("Enter");
		let collapse = decisions.getByRole("button", { name: "Collapse decision" });
		await expect(collapse).toBeFocused();
		await expect(collapse).toHaveAttribute("aria-expanded", "true");
		await expect(decisions.getByText("Behind a flag", { exact: true })).toBeVisible();
		await expect(summaries).toHaveCount(1);
		await page.keyboard.press("Space");
		await expect(open).toBeFocused();
		await expect(summaries).toHaveCount(2);
		await scan(
			page,
			info,
			"decisions-collapsed",
			'[data-audit-item="decisions"] .design-audit-decisions-sample:nth-child(2) .plan-decisions',
		);
		await scan(
			page,
			info,
			"decisions-collapsed-cards",
			'[data-audit-item="decisions"] .design-audit-decisions-sample:nth-child(6)',
		);

		await decisions.getByRole("button", { name: "Expand all", exact: true }).click();
		await expect(summaries).toHaveCount(0);
		await expect(decisions.getByRole("button", { name: "Collapse all", exact: true }))
			.toBeVisible();
	},
);

test("the person's Collapse all is kept across a reload, and collapsed cards are listed", async ({ page }) => {
	let decisions = pane(page, "Two open decisions");
	await decisions.scrollIntoViewIfNeeded();
	await expect(decisions.locator("[data-deck]")).toHaveCount(1);
	await decisions.getByRole("button", { name: "Collapse all", exact: true }).click();
	// Collapsed cards are listed, never stacked.
	await expect(decisions.locator("[data-deck]")).toHaveCount(0);
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(2);

	await page.reload();
	let again = pane(page, "Two open decisions");
	await again.scrollIntoViewIfNeeded();
	await expect(again.locator("[data-decision-summary]")).toHaveCount(2);
	await expect(again.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
	// The specimen for a person who chose it opens collapsed too.
	await expect(
		pane(page, "Collapsed: open, answered and discarded").locator(
			"[data-decision-summary]",
		),
	).toHaveCount(4);
});

test("a decision a link asks for opens in a collapsed view, the rest stay collapsed", async ({ page }) => {
	let sample = plate(page, "decisions").locator(".design-audit-decisions-sample").filter({
		has: page.getByText("Collapsed: open, answered and discarded", { exact: true }),
	});
	let decisions = sample.locator(".plan-decisions");
	await sample.scrollIntoViewIfNeeded();
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(4);
	await sample.getByRole("button", { name: "Open a link to the auth decision" }).click();
	let card = decisions.locator('[data-plan-sidecar-questionnaire="audit-auth-collapsed"]');
	await expect(card).not.toHaveAttribute("data-decision-summary");
	await expect(card).toBeFocused();
	await expect(card.getByRole("button", { name: "Collapse decision" })).toBeVisible();
	await expect(card).toContainText("GitHub Apps");
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(3);
});
