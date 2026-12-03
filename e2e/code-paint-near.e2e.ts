/**
 * A long document's code is coloured where the reader is. Only the code blocks within a screen of
 * the reader have their colour ranges registered: the browser checks every registered range again
 * after any change to the page, a keystroke included, so with every block of a long document
 * registered, typing anywhere spent milliseconds a keystroke on colours nobody could see. The
 * count of coloured blocks is the guard; a block the reader scrolls to is coloured as it comes near.
 */

import { content, expect, test, written } from "./room";

import type { Page } from "@playwright/test";

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

const SECTIONS = 40;

function longDocument(): string {
	let sections = Array.from(
		{ length: SECTIONS },
		(_, index) =>
			`## Section ${index}\n\nThe gateway renews the lease every few seconds, and the store keeps `
			+ "it until the holder goes away. Each team signs off before the next one begins.\n\n"
			+ `\`\`\`ts\nexport function renew${index}(lease: Lease) {\n  return store.extend(lease.id);\n}\n\`\`\`\n`,
	);
	return `# Colours where the reader is\n\n${sections.join("\n")}`;
}

/** The words the highlighter coloured as keywords in the document's last code block. */
function lastKeywords(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		let last = [...document.querySelectorAll(".plan-content .planCode")].at(-1);
		return [...CSS.highlights.get("plan-code-keyword") ?? []].flatMap(range => {
			let start = (range as Range).startContainer;
			let block = (start instanceof Element ? start : start.parentElement)?.closest(".planCode");
			return block === last ? [range.toString()] : [];
		});
	});
}

function scrollTo(page: Page, end: "top" | "bottom"): Promise<void> {
	return page.locator("[data-plan-scroll]").evaluate((scroller, end) => {
		scroller.scrollTop = end === "top" ? 0 : scroller.scrollHeight;
	}, end);
}

/** For each code block in document order, whether any of its text has a colour range registered. */
function coloured(page: Page): Promise<boolean[]> {
	return page.evaluate(() => {
		let blocks = [...document.querySelectorAll<HTMLElement>(".plan-content .planCode")];
		let reached = new Set<Element>();
		for (let [name, highlight] of CSS.highlights) {
			if (!name.startsWith("plan-code-")) continue;
			for (let range of highlight) {
				let start = (range as Range).startContainer;
				let block = (start instanceof Element ? start : start.parentElement)?.closest(".planCode");
				if (block) reached.add(block);
			}
		}
		return blocks.map(block => reached.has(block));
	});
}

test("only the code near the reader has colours registered, and code scrolled to is coloured", async ({ join, seed }) => {
	await seed(longDocument());
	let page = await join("ana");
	await expect(content(page).locator(".planCode")).toHaveCount(SECTIONS);
	// The first block is in view and coloured; the last, many screens down, has nothing registered.
	await expect.poll(async () => (await coloured(page))[0]).toBe(true);
	await expect.poll(async () => (await coloured(page)).at(-1)).toBe(false);
	let near = (await coloured(page)).filter(Boolean).length;
	expect(near).toBeLessThan(SECTIONS / 2);

	await scrollTo(page, "bottom");
	await expect.poll(async () => (await coloured(page)).at(-1)).toBe(true);
	await expect.poll(async () => (await coloured(page))[0]).toBe(false);
	expect((await coloured(page)).filter(Boolean).length).toBeLessThan(SECTIONS / 2);
});

test("code changed while it was far from the reader shows its new colours when the reader reaches it", async ({ join, room, seed }) => {
	await seed(longDocument());
	let ana = await join("ana");
	// The grammar has loaded and painted every block, and the last one is too far to be registered.
	await expect.poll(async () => (await coloured(ana))[0]).toBe(true);
	await expect.poll(async () => (await coloured(ana)).at(-1)).toBe(false);

	// Someone else rewrites a line of the last block and adds one, while it is screens below the
	// reader: its keyword `return` goes, and `throw` and `const` come.
	let bo = await join("bo");
	let last = content(bo).locator(".planCode").last();
	await last.getByText(`return store.extend`).click();
	await last.locator("[data-plan-source]").evaluate(source => {
		let walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			let at = node.textContent!.indexOf("return");
			if (at < 0) continue;
			let range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + "return".length);
			getSelection()!.removeAllRanges();
			getSelection()!.addRange(range);
			return;
		}
	});
	await expect.poll(() => bo.evaluate(() => getSelection()?.toString())).toBe("return");
	await bo.keyboard.type("throw");
	await bo.keyboard.press("End");
	await bo.keyboard.press("Enter");
	await bo.keyboard.type("const added = 1;");
	await written(bo, room, /throw store\.extend\(lease\.id\);\n\s*const added = 1;$/m);
	await expect(content(ana).locator(".planCode").last()).toContainText("const added = 1;");
	expect((await coloured(ana)).at(-1)).toBe(false);

	// Reached, it shows the colours of what it says now, and none left over from before.
	await scrollTo(ana, "bottom");
	await expect.poll(async () => (await lastKeywords(ana)).filter(text => /\w/.test(text)))
		.toEqual(["export", "function", "throw", "const"]);
	expect(await lastKeywords(ana)).not.toContain("");
});
