import { expect, test as base } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

import type { Locator, Page, TestInfo } from "@playwright/test";

export type DesignOptions = { visualReview: boolean };

/**
 * How long a test's fresh page may take to draw the audit page. `warm.ts` compiles its modules
 * once, but each new context still fetches every one of the dev server's unbundled modules, which a
 * loaded runner takes longer than an expectation's ten seconds to do.
 */
const FIRST_DRAW_LIMIT = 30_000;

export let test = base.extend<DesignOptions>({
	visualReview: [true, { option: true }],
	page: async ({ page, visualReview }, use) => {
		// All authored content is fixed. Network images are deterministic local SVG fixtures;
		// the deliberately unavailable image remains a failed request.
		await page.route(
			/https:\/\/(avatars\.githubusercontent\.com\/|github\.com\/.*\.png)/,
			route =>
				route.fulfill({
					contentType: "image/svg+xml",
					body:
						'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#e6ece8"/><circle cx="40" cy="31" r="13" fill="#66776d"/><path d="M17 73c0-27 46-27 46 0" fill="#66776d"/></svg>',
				}),
		);
		await page.route("https://invalid.example.invalid/**", route => route.abort());
		// The identity plate's face without a photograph: registered last, so it wins.
		await page.route("https://github.com/design-audit--unreachable.png**", route => route.abort());
		await page.goto("/design-audit");
		await expect(page.getByRole("heading", { name: "Chopin design audit", exact: true }))
			.toBeVisible({ timeout: FIRST_DRAW_LIMIT });
		if (visualReview) {
			// Late diagram/math/code rendering above the last plate changes its scroll position.
			// Wait for those real renderers, not an arbitrary delay or a clipped screenshot.
			// A Mermaid block is drawn once it is within a screen of the reader, so bring its plate there.
			await plate(page, "diagram").scrollIntoViewIfNeeded();
			await expect(page.locator('[data-audit-item="diagram"] .plan-diagram svg')).toBeVisible();
			await expect(page.locator('[data-audit-item="diagram"] [data-plan-error]')).toBeVisible();
			await expect(page.locator('[data-audit-item="formula"] .katex')).toHaveCount(2);
			// Code is coloured in place once the highlighter loads, and on the audit's plates only once
			// the plate is in view, so bring the code plate there too; only a patch draws a preview.
			await plate(page, "code").scrollIntoViewIfNeeded();
			await expect.poll(() =>
				plate(page, "code").evaluate(element =>
					[...CSS.highlights].some(([name, highlight]) =>
						name.startsWith("plan-code-")
						&& [...highlight].some(range => element.contains(range.startContainer))
					)
				)
			).toBe(true);
			// The catalogue's later image plate uses native lazy loading. Load its fixed fixtures
			// now so scrolling to the table does not replace placeholders underneath capture.
			await page.locator("img[loading=lazy]").evaluateAll(images => {
				for (let image of images) (image as HTMLImageElement).loading = "eager";
			});
			await expect.poll(() =>
				page.evaluate(() => [...document.images].every(image => image.complete))
			)
				.toBe(true);
		}
		await page.evaluate(async () => {
			await document.fonts.ready;
			await document.fonts.load('400 16px "Inter Variable"');
			await document.fonts.load('600 16px "Inter Variable"');
		});
		await expect.poll(() => page.evaluate(() => document.fonts.check('400 16px "Inter Variable"')))
			.toBe(true);
		await use(page);
	},
});

/**
 * Draws the page in a theme the way a person gets it with the default System choice: the system's
 * scheme turns, and the page follows it while open (`index.html`).
 */
export async function drawTheme(page: Page, theme: "light" | "dark") {
	await page.emulateMedia({ colorScheme: theme });
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

export function plate(page: Page, id: string) {
	return page.locator(`[data-audit-item="${id}"]`);
}

/**
 * Whether each element is drawn, as Playwright's `isVisible` decides it for an element that is not
 * `display: contents`: rendered, visible, and with a box of some size. Pass it to `evaluateAll` to
 * ask of every element in one call, not one each.
 */
export function shown(nodes: Element[]): boolean[] {
	return nodes.map(node => {
		let box = node.getBoundingClientRect();
		return node.checkVisibility() && getComputedStyle(node).visibility === "visible"
			&& box.width > 0 && box.height > 0;
	});
}

export async function scan(page: Page, info: TestInfo, name: string, selector: string) {
	let result = await new AxeBuilder({ page }).include(selector).analyze();
	await info.attach(`axe-${name}`, {
		body: JSON.stringify(result, null, 2),
		contentType: "application/json",
	});
	await info.attach(`axe-${name}-summary`, {
		body: result.violations.map(violation =>
			`${violation.id}: ${violation.help}\n${
				violation.nodes.map(node => `${JSON.stringify(node.target)}\n${node.failureSummary}`).join(
					"\n\n",
				)
			}`
		).join("\n\n")
			|| `No automatic violations. ${result.incomplete.length} checks need manual review.`,
		contentType: "text/plain",
	});
	let failures = result.violations.flatMap(violation =>
		violation.nodes.map(node => ({
			rule: violation.id,
			target: node.target,
			html: node.html,
			evidence: node.failureSummary,
		}))
	);
	expect(failures, `Axe findings for ${name}; see attached JSON and summary`).toEqual([]);
}

export async function capture(page: Page, target: Locator, name: string, padding = 6) {
	await target.evaluate(element =>
		element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
	);
	// Keep fractional layout changes above a specimen from shifting its rasterization.
	await target.evaluate(element => {
		let scroller = element.closest<HTMLElement>(".design-audit");
		if (!scroller) return;
		let top = element.getBoundingClientRect().top;
		scroller.scrollTop += top - Math.round(top);
	});
	let box = await target.boundingBox();
	let viewport = page.viewportSize();
	if (!box || !viewport) throw new Error(`Missing capture bounds: ${name}`);
	// A tall locator inside the audit scroll container silently clips its own screenshot.
	// Keep every specimen within the viewport, with room for focus rings and shadows.
	expect(box.height, `Split ${name} into smaller specimens`).toBeLessThan(viewport.height - 16);
	expect(box.y, `${name} top must be visible`).toBeGreaterThanOrEqual(0);
	expect(box.y + box.height, `${name} bottom must be visible`).toBeLessThanOrEqual(viewport.height);
	expect(box.x, `${name} left edge must be visible`).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width, `${name} right edge must be visible`).toBeLessThanOrEqual(
		viewport.width,
	);
	let x = Math.max(0, Math.floor(box.x - padding));
	let y = Math.max(0, Math.floor(box.y - padding));
	let width = Math.min(viewport.width - x, Math.ceil(box.width + padding * 2));
	let height = Math.min(viewport.height - y, Math.ceil(box.height + padding * 2));
	await expect(page).toHaveScreenshot(name, { clip: { x, y, width, height } });
}
