import type { Page } from "@playwright/test";

/** Longer than any test runs, so a clock started this far back can't reach the present. */
const HOUR_MS = 60 * 60_000;

/**
 * Stops the page's clock at the present moment, and returns that moment: from then on, a timer the
 * page sets waits for the test to move the clock. `clock.pauseAt` throws for a time the page's clock
 * has already passed, and a clock installed at the present keeps running while the pause is on its
 * way to the browser, so a moment read here has often passed by the time the page takes it. Instead
 * the page's clock starts an hour back and stops at a moment read before it started, which it can't
 * reach while a test lasts (Playwright's advice in microsoft/playwright#33926). A timer the page set
 * while this ran fires once as the clock stops; one set before the clock was installed is the
 * browser's own and keeps running.
 */
export async function pauseClockNow(page: Page): Promise<number> {
	let now = Date.now();
	await page.clock.install({ time: now - HOUR_MS });
	await page.clock.pauseAt(now);
	return now;
}
