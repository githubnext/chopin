import { expect, test } from "@playwright/test";

import { pauseClockNow } from "./page-clock";

/** A page that reads its clock on every frame and every few milliseconds, as an open document does. */
const BUSY = `<script>
	(function read() { Date.now(); performance.now(); requestAnimationFrame(read); })();
	setInterval(() => Date.now(), 1);
</script>`;

test("the page's clock stops at the moment the test asked for, however often the page reads it", async ({ browser }) => {
	// Stopping a clock installed at the present, at the runner's present, threw for some of these pages.
	for (let attempt = 0; attempt < 30; attempt++) {
		let context = await browser.newContext();
		try {
			let page = await context.newPage();
			await page.setContent(BUSY);
			let stopped = await pauseClockNow(page);
			expect(await page.evaluate(() => Date.now())).toBe(stopped);
			expect(await page.evaluate(() => Date.now())).toBe(stopped);
		} finally {
			await context.close();
		}
	}
});
