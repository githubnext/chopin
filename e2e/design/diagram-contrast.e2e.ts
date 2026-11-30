import { expect } from "@playwright/test";
import { measureDrawings } from "./diagram-contrast";
import { drawTheme, plate, test } from "./fixture";

import type { DrawingPair } from "./diagram-contrast";
import type { Page } from "@playwright/test";

/**
 * Every kind of Mermaid diagram the document draws, several with colours their author wrote (the
 * Diagram kinds plate), meets WCAG 2.2 AA against what its drawing paints behind each word and line
 * (`diagram-contrast.ts`): 4.5:1 for words, 3:1 for large words and the lines between shapes. In
 * light and in dark as a page opens in them, and across a change of theme in the account menu with
 * the page open, where each drawing is drawn again as the reader reaches it. A pastel an author
 * chose for Mermaid's light page turns over at night, and words on any fill take an ink that reads
 * (`packages/editor/src/widgets/diagram-contrast.ts`).
 */
const KINDS = '[data-audit-item="diagram-kinds"]';

function failures(pairs: DrawingPair[]): string[] {
	return pairs.filter(pair => pair.ratio < pair.threshold).map(pair =>
		`${pair.kind}: ${pair.role} "${pair.text}" ${pair.fg} on ${pair.bg} is ${pair.ratio}:1, under ${pair.threshold}:1`
	);
}

/**
 * Brings every drawing on the plate within a screen of the reader, where it is drawn, and waits for
 * each to be drawn since `since` marked the drawings there were.
 */
async function drawEach(page: Page, since?: string) {
	let blocks = plate(page, "diagram-kinds").locator('[data-plan-language="mermaid"]');
	let count = await blocks.count();
	for (let index = 0; index < count; index++) {
		let block = blocks.nth(index);
		// The editor may lay a block out afresh as drawings arrive; scroll whichever is there.
		await block.evaluate(element => element.scrollIntoView({ block: "center" }));
		let drawing = block.locator(".plan-diagram > svg");
		await expect(drawing).toBeVisible({ timeout: 15_000 });
		if (since) {
			await expect.poll(() => drawing.evaluate((svg, mark) => !svg.hasAttribute(mark), since))
				.toBe(true);
		}
	}
	return count;
}

/** Marks every drawing there is now, so one drawn again is told apart. */
function mark(page: Page, name: string) {
	return page.locator(`${KINDS} .plan-diagram > svg`).evaluateAll(
		(drawings, name) => drawings.forEach(svg => svg.setAttribute(name, "")),
		name,
	);
}

async function expectReadable(page: Page) {
	let pairs = await measureDrawings(page, KINDS);
	// Every kind's words are read, not a plate that drew nothing.
	expect(new Set(pairs.map(pair => pair.kind)).size).toBeGreaterThanOrEqual(30);
	expect(pairs.filter(pair => pair.role === "text").length).toBeGreaterThan(250);
	expect(pairs.filter(pair => pair.role === "line").length).toBeGreaterThan(20);
	expect(failures(pairs)).toEqual([]);
}

test.skip(
	({ viewport }) => (viewport?.width ?? 0) < 600,
	"Its colours do not depend on the window's width",
);

for (let mode of ["light", "dark"] as const) {
	test(`every kind of diagram reads in ${mode}`, async ({ page }) => {
		test.setTimeout(240_000);
		await drawTheme(page, mode);
		expect(await drawEach(page)).toBeGreaterThanOrEqual(30);
		await expect(plate(page, "diagram-kinds").locator("[data-plan-error]")).toHaveCount(0);
		await expectReadable(page);
	});
}

test("every kind of diagram reads after the theme changes with the page open", async ({ page }) => {
	test.setTimeout(240_000);
	await drawTheme(page, "light");
	await drawEach(page);
	for (let theme of ["dark", "light"] as const) {
		let since = `data-before-${theme}`;
		await mark(page, since);
		// The account menu's choice, as a person makes it.
		await page.evaluate(theme => {
			(window as unknown as { chopinTheme(next: string): string }).chopinTheme(theme);
		}, theme);
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
		await drawEach(page, since);
		await expectReadable(page);
	}
});
