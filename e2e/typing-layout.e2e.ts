/**
 * A keystroke lays out what it changed, however long the document. The document sits in two
 * stacked-layer grids (the route's and the workspace's views); while their row was sized to its
 * content, every keystroke had the browser measure the whole document again to size a row that comes
 * out the stack's height anyway. Measuring it recalculated the styles of the container-query roots
 * inside those rows (the title bar, the document, its scroller) in the middle of layout, three or four
 * times a keystroke, so a keystroke's layout grew with the document, and most with its tables, whose
 * columns are measured from their cells: about 16 ms with 150 small tables against about 1 ms in a
 * short document.
 *
 * Those style recalculations are what the guard counts, from Chromium's own counter: none while
 * typing into prose, however busy the machine, and two or more a keystroke if either grid's row goes
 * back to its content's size.
 */

import { content, expect, test } from "./room";

import type { CDPSession, Page } from "@playwright/test";

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

function document(sections: number): string {
	let parts = Array.from(
		{ length: sections },
		(_, index) =>
			`## Section ${index}\n\nThe gateway renews the lease every few seconds, and the store keeps `
			+ "it until the holder goes away. Each team signs off before the next one begins.\n\n"
			+ "| Service | Owner | State |\n| --- | --- | --- |\n| gateway | ana | live |\n"
			+ "| store | ben | live |\n| signer | cy | draft |\n\n"
			+ "- one step\n- the next step\n- the last step\n",
	);
	return `# Layout work\n\n${parts.join("\n")}`;
}

/** Two frames, so that the keystroke's update has been drawn. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		)
	);
}

async function styleRecalculations(session: CDPSession): Promise<number> {
	let { metrics } = await session.send("Performance.getMetrics");
	return metrics.find(metric => metric.name === "RecalcStyleCount")!.value;
}

test("typing into a document's prose recalculates no style", async ({ join, page, seed }) => {
	await seed(document(30));
	await join("ana");
	await expect(content(page).getByRole("heading", { name: "Section 29" })).toBeAttached();
	await expect(content(page)).toHaveAttribute("contenteditable", "true");
	let paragraph = content(page).locator(":scope > p").nth(1);
	await paragraph.click();
	await page.keyboard.press("End");
	// The first keystrokes of a session change more than the paragraph (the document becomes
	// unsaved, the first save is told): they are typed before counting.
	await page.keyboard.type("yyy");
	await expect(paragraph).toContainText("yyy");
	await settle(page);

	let session = await page.context().newCDPSession(page);
	let counts: number[] = [];
	try {
		await session.send("Performance.enable");
		for (let key = 0; key < 10; key++) {
			let before = await styleRecalculations(session);
			await page.keyboard.type("x");
			await settle(page);
			counts.push(await styleRecalculations(session) - before);
		}
	} finally {
		await session.detach();
	}
	await expect(paragraph).toContainText("xxxxxxxxxx");
	test.info().annotations.push({
		type: "style recalculations per keystroke",
		description: `${counts}`,
	});
	// Either grid sized by its content recalculated two or more on every keystroke; a save told while
	// typing may add one now and then.
	expect(counts.toSorted((a, b) => a - b)[counts.length / 2]).toBe(0);
	expect(counts.reduce((sum, count) => sum + count, 0)).toBeLessThan(10);
});
