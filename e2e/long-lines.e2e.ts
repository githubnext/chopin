/**
 * A long line of text, pasted or typed into, in a browser.
 *
 * Link detection reads a text node's whole text on each change. `link-detection.test.ts` covers
 * that it reads each letter a bounded number of times; this covers what a person meets: a paste,
 * the typing after it, and another tab with the same document.
 */

import { content, expect, test, written } from "./room";

import type { Page } from "@playwright/test";

/** Paste a line of `letters` letters, `unit` again and again, and how long the page took, in milliseconds. */
async function paste(page: Page, letters: number, unit = "x"): Promise<number> {
	let start = Date.now();
	await content(page).evaluate((root, text) => {
		let data = new DataTransfer();
		data.setData("text/plain", text);
		root.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
	}, unit.repeat(letters / unit.length));
	// The page answers once what the paste set off has run.
	await page.evaluate(() => new Promise(resolve => setTimeout(resolve)));
	return Date.now() - start;
}

/** The longest the page's main thread took to answer while `run` ran, in milliseconds. */
async function busiest(page: Page, run: () => Promise<void>): Promise<number> {
	let most = 0;
	let done = false;
	let watching = (async () => {
		while (!done) {
			let start = Date.now();
			await page.evaluate(() => 0);
			most = Math.max(most, Date.now() - start);
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	})();
	await run();
	done = true;
	await watching;
	return most;
}

test("a long line pastes, takes typing and reaches another tab at once", async ({ join, room }) => {
	test.setTimeout(180_000);
	let ana = await join("ana");
	let bo = await join("bo");
	let errors: string[] = [];
	ana.on("pageerror", error => errors.push(error.message));
	await content(ana).click();
	await ana.keyboard.type("Mail ana@example.com today.");
	await written(ana, room, /today\./);
	await expect(content(ana).locator("a[href='mailto:ana@example.com']")).toBeVisible();
	await expect(content(bo).locator("a[href='mailto:ana@example.com']")).toBeVisible();
	await ana.keyboard.press("Enter");

	// 100,000 letters on one line. Before link detection read each letter a bounded number of times,
	// this paste took about 6 s.
	let pasted = await paste(ana, 100_000);
	expect(pasted).toBeLessThan(2_000);

	// The other tab gets the line without stalling.
	let line = (page: Page) =>
		content(page).evaluate(root => (root.textContent ?? "").includes("x".repeat(100_000)));
	let received = await busiest(
		bo,
		() => expect.poll(() => line(bo), { timeout: 20_000 }).toBe(true),
	);
	expect(received).toBeLessThan(1_000);

	// Typing at the end of the long line, in either tab: each letter reads the line again. Before, a
	// letter took about 5 s.
	for (let [page, after] of [[ana, "x and on"], [bo, "and on and on"]] as const) {
		await content(page).click();
		await page.keyboard.press("ControlOrMeta+End");
		let start = Date.now();
		await page.keyboard.type(" and on");
		await page.evaluate(() => 0);
		expect(Date.now() - start).toBeLessThan(3_000);
		await expect(content(bo)).toContainText(after);
	}

	// Ten times as long, as one line: too long to save, and refused, but in about ten times the
	// time, where before it would have taken a hundred times as long.
	await ana.keyboard.press("ControlOrMeta+End");
	await ana.keyboard.press("Enter");
	let longer = await paste(ana, 1_000_000);
	let refused = ana.getByText("Can't paste", { exact: true });
	await expect(refused).toBeVisible();
	expect(longer).toBeLessThan(20 * Math.max(pasted, 250));

	// 2,000 addresses on one line: the first few hundred are linked at once, few enough for the
	// update that adds them to be saved.
	await expect(refused).toBeHidden({ timeout: 10_000 });
	await ana.keyboard.press("Enter");
	let addresses = await paste(ana, 14_000, "a@b.cd ");
	await expect(refused).toBeHidden();
	let links = await content(ana).locator("a[href='mailto:a@b.cd']").count();
	expect(links).toBeGreaterThanOrEqual(200);
	expect(links).toBeLessThan(400);
	await expect(content(bo).locator("a[href='mailto:a@b.cd']")).toHaveCount(links, {
		timeout: 20_000,
	});
	console.log(
		`pasted 100,000 letters in ${pasted} ms, 1,000,000 in ${longer} ms and 2,000 addresses in ${addresses} ms (${links} links); the other tab's longest wait was ${received} ms`,
	);
	expect(addresses).toBeLessThan(2_000);
	expect(errors).toEqual([]);
});
