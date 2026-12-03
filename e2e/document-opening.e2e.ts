/**
 * A long document opened at its top lays out only what is near the reader until its first content
 * is painted, and is then laid out whole: afterwards the page is what it always was, so the browser
 * keeps the reader's place, and a link to a section lands on it.
 */

import { content, expect, ready, roomPath, test } from "./room";

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

function document(): string {
	let sections = Array.from(
		{ length: 60 },
		(_, index) =>
			`## Section ${index}\n\nThe gateway renews the lease every few seconds, and the store keeps `
			+ "it until the holder goes away. Each team signs off before the next one begins.\n\n"
			+ "| Service | Owner | State |\n| --- | --- | --- |\n| gateway | ana | live |\n"
			+ `| store | ben | live |\n${"| signer | cy | draft |\n".repeat(index % 5)}\n`
			+ `\`\`\`ts\n${
				"export function renew(lease: Lease) {\n  return store.extend(lease.id);\n}\n".repeat(
					1 + (index % 4),
				)
			}\`\`\`\n\n`
			+ "- one step\n- the next step\n- the last step\n\n"
			// Folded as it is drawn, so the document above a section changes height as it opens.
			+ `<Callout id="01K0N4W3B7P27CBAEC7A8C${String(index).padStart(4, "0")}" type="note" `
			+ `title="Details ${index}" fold="1">\n\n${
				"A detail the reader may open.\n\n".repeat(6)
			}</Callout>\n`,
	);
	return `# Opening\n\n${sections.join("\n")}`;
}

test("a long document opened at its top leaves far blocks out until it is painted, then lays them all out", async ({ join, page, seed }) => {
	await page.addInitScript(() => {
		let seen: Record<string, string> = {};
		(window as unknown as { opening: Record<string, string> }).opening = seen;
		new MutationObserver(() => {
			let headings = window.document.querySelectorAll(".plan-content > h2");
			if (seen.far || headings.length < 60) return;
			seen.near = getComputedStyle(headings[0]!).contentVisibility;
			seen.far = getComputedStyle(headings[59]!).contentVisibility;
		}).observe(window.document, { childList: true, subtree: true });
	});
	await seed(document());
	await join("ana");
	await expect(content(page).getByRole("heading", { name: "Section 59" })).toBeAttached();
	expect(await page.evaluate(() => (window as unknown as { opening: object }).opening)).toEqual({
		far: "auto",
		near: "visible",
	});
	await expect(page.locator("[data-plan-scroll]")).not.toHaveAttribute("data-plan-opening");
	expect(
		await content(page).evaluate(element =>
			[...element.children].filter(block => getComputedStyle(block).contentVisibility !== "visible")
				.length
		),
	).toBe(0);
});

test("once open, a long document keeps the reader's place as they scroll up from its end", async ({ join, page, seed }) => {
	await seed(document());
	await join("ana");
	await expect(page.locator("[data-plan-scroll]")).not.toHaveAttribute("data-plan-opening");
	let scroller = page.locator("[data-plan-scroll]");
	await scroller.evaluate(element => {
		element.scrollTop = element.scrollHeight;
	});
	for (let step = 0; step < 8; step++) {
		let before = await scroller.evaluate(element => {
			let top = element.getBoundingClientRect().top;
			let block = [...element.querySelectorAll<HTMLElement>(".plan-content > *")]
				.find(each => each.getBoundingClientRect().bottom > top)!;
			(window as unknown as { probe: HTMLElement }).probe = block;
			return { at: block.getBoundingClientRect().top, scrollTop: element.scrollTop };
		});
		await scroller.evaluate(element => element.scrollBy(0, -600));
		await page.evaluate(() =>
			new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		);
		let after = await scroller.evaluate(element => ({
			at: (window as unknown as { probe: HTMLElement }).probe.getBoundingClientRect().top,
			scrollTop: element.scrollTop,
		}));
		// The block moved down by exactly what was scrolled: nothing above it changed height.
		expect(Math.abs(after.at - before.at - (before.scrollTop - after.scrollTop))).toBeLessThan(1);
	}
});

test("a long document opened at a section is laid out whole, and lands on it", async ({ join, page, room, seed }) => {
	await seed(document());
	await join("ana");
	// Every block laid out from the start: the browser keeps no place in a block left out, and a
	// section scrolled to while the blocks above took their heights would be missed.
	await page.addInitScript(() => {
		let seen = { opening: false };
		(window as unknown as { seen: typeof seen }).seen = seen;
		new MutationObserver(() => {
			if (window.document.querySelector("[data-plan-opening]")) seen.opening = true;
		}).observe(window.document, {
			attributes: true,
			attributeFilter: ["data-plan-opening"],
			childList: true,
			subtree: true,
		});
	});
	await page.goto(`${roomPath(room)}#section-55`);
	await ready(page);
	let heading = content(page).getByRole("heading", { name: "Section 55" });
	let below = async () => {
		let box = await heading.boundingBox();
		let view = await page.locator("[data-plan-scroll]").boundingBox();
		return box && view ? Math.round(box.y - view.y) : -1;
	};
	await expect.poll(below).toBeLessThan(100);
	expect(await below()).toBeGreaterThanOrEqual(0);
	expect(await page.evaluate(() => (window as unknown as { seen: { opening: boolean } }).seen))
		.toEqual({ opening: false });
});
