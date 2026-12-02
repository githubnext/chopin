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
		pane(page, "Collapsed: open, answered, discarded and expired").locator(
			"[data-decision-summary]",
		),
	).toHaveCount(5);
});

test("a decision a link asks for opens in a collapsed view, the rest stay collapsed", async ({ page }) => {
	let sample = plate(page, "decisions").locator(".design-audit-decisions-sample").filter({
		has: page.getByText("Collapsed: open, answered, discarded and expired", { exact: true }),
	});
	let decisions = sample.locator(".plan-decisions");
	await sample.scrollIntoViewIfNeeded();
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(5);
	await sample.getByRole("button", { name: "Open a link to the auth decision" }).click();
	let card = decisions.locator('[data-plan-sidecar-questionnaire="audit-auth-collapsed"]');
	await expect(card).not.toHaveAttribute("data-decision-summary");
	await expect(card).toBeFocused();
	await expect(card.getByRole("button", { name: "Collapse decision" })).toBeVisible();
	await expect(card).toContainText("GitHub Apps");
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(4);

	// One the document no longer holds, as a cancelled decision, is said to be gone.
	let gone = decisions.getByRole("alert").filter({
		hasText: "That decision isn't in this document any more",
	});
	await expect(gone).toHaveCount(0);
	await sample.getByRole("button", { name: "Open a link to a cancelled decision" }).click();
	await expect(gone).toBeVisible();
	await expect(gone).toContainText("It may have been cancelled before anyone answered it.");
	await sample.getByRole("button", { name: "Open a link to the auth decision" }).click();
	await expect(gone).toHaveCount(0);
});

for (
	let [kind, name] of [
		["discarded", "Should empty states use a sentence or a heading? Discarded"],
		["expired", "Should a control's tooltip show its shortcut? Expired"],
		["answered", "What auth system should we use? GitHub Apps"],
		["open", "How should we introduce the new document workflow? Unanswered"],
	] as const
) {
	test(`a collapsed ${kind} card opens and collapses again by keyboard, keeping the focus`, async ({ page }) => {
		let decisions = pane(page, "Collapsed: open, answered, discarded and expired");
		await decisions.scrollIntoViewIfNeeded();
		let summary = decisions.getByRole("button", { name, exact: true });
		await expect(summary).toHaveAttribute("aria-expanded", "false");
		await summary.focus();
		await page.keyboard.press("Enter");
		let collapse = decisions.getByRole("button", { name: "Collapse decision" });
		await expect(collapse).toHaveCount(1);
		await expect(collapse).toBeFocused();
		await expect(collapse).toHaveAttribute("aria-expanded", "true");
		await expect(decisions.locator("[data-decision-summary]")).toHaveCount(4);
		await page.keyboard.press("Space");
		await expect(summary).toBeFocused();
		await expect(decisions.locator("[data-decision-summary]")).toHaveCount(5);
	});
}

test("every card collapses on its own, and once every open one is, they are listed", async ({ page }) => {
	let decisions = pane(page, "Two open decisions");
	await decisions.scrollIntoViewIfNeeded();
	await expect(decisions.locator("[data-deck]")).toHaveCount(1);
	// The deck's top card collapses where it stands.
	await decisions.getByRole("button", { name: "Collapse decision" }).first().click();
	await expect(decisions.locator("[data-deck]")).toHaveCount(1);
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(1);
	await decisions.getByRole("button", { name: "Next decision" }).click();
	await decisions.getByRole("button", { name: "Collapse decision" }).first().click();
	// Every open card collapsed, one by one: listed, as Collapse all lists them.
	await expect(decisions.locator("[data-deck]")).toHaveCount(0);
	await expect(decisions.locator("[data-decision-summary]")).toHaveCount(2);
	await expect(decisions.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
});

test("a link to a cancelled decision in an empty pane says so above its empty state", async ({ page }) => {
	let sample = plate(page, "decisions").locator(".design-audit-decisions-sample").filter({
		has: page.getByText("No decisions yet", { exact: true }),
	});
	await sample.scrollIntoViewIfNeeded();
	await sample.getByRole("button", { name: "Open a link to a cancelled decision here" }).click();
	let decisions = sample.locator(".plan-decisions");
	let gone = decisions.getByRole("alert").filter({
		hasText: "That decision isn't in this document any more",
	});
	let empty = decisions.locator(".cv-empty-state");
	await expect(empty.getByRole("heading", { name: "No decisions yet" })).toBeVisible();
	await expect(gone).toBeVisible();
	await expect(empty).toBeVisible();
	let notice = (await gone.boundingBox())!;
	let state = (await empty.boundingBox())!;
	// Stacked, not side by side: the notice ends above the empty state, across the same column.
	expect(notice.y + notice.height).toBeLessThanOrEqual(state.y);
	expect(notice.x).toBeLessThan(state.x + state.width);
	expect(notice.x + notice.width).toBeGreaterThan(state.x);
});

test("a settled card with no head, or before its answer, keeps its Collapse decision in its corner", async ({ page }) => {
	let decisions = pane(page, "Settled cards, each collapsing from its corner");
	await decisions.scrollIntoViewIfNeeded();
	for (
		let [id, prompt] of [
			["audit-two-discarded", "How much space should a list row take?"],
			["audit-two-expired", "How much space should a list row take?"],
			["audit-saved-pending", "Which density should the navigation use?"],
		] as const
	) {
		let card = decisions.locator(`[data-plan-sidecar-questionnaire="${id}"]`);
		let collapse = card.getByRole("button", { name: "Collapse decision" });
		await collapse.scrollIntoViewIfNeeded();
		await expect(collapse).toBeVisible();
		let edge = (await card.boundingBox())!;
		let button = (await collapse.boundingBox())!;
		// Tucked into the corner as an open card's head actions are: 8px in from its top and end.
		expect({ id, top: Math.round(button.y - edge.y) }).toEqual({ id, top: 8 });
		expect({ id, end: Math.round(edge.x + edge.width - button.x - button.width) }).toEqual({
			id,
			end: 8,
		});
		await collapse.focus();
		await page.keyboard.press("Enter");
		let summary = card.getByRole("button", { name: new RegExp(`^${prompt.replace("?", "\\?")}`) });
		await expect(summary).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(collapse).toBeFocused();
	}
});
