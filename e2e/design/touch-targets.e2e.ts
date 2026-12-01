import { expect } from "@playwright/test";
import { plate, test } from "./fixture";

/**
 * A menu row keeps its own height on touch. An invisible 44px target grows around it, and the rows
 * stand a target apart, so a finger inside a row reaches that row and not its neighbour.
 */
test("a menu row does not grow on touch; only its target does, and neighbouring targets never overlap", async ({ page }) => {
	let trigger = plate(page, "interactive-document-actions").getByRole("button", {
		name: "Actions for Design system audit",
	});
	await trigger.focus();
	await page.keyboard.press("ArrowDown");
	let menu = page.getByRole("menu", { name: "Actions for Design system audit", exact: true });
	await expect(menu).toBeVisible();
	await expect.poll(() => menu.evaluate(node => node.getAnimations({ subtree: true }).length))
		.toBe(0);
	let rows = menu.getByRole("menuitem");
	let count = await rows.count();
	expect(count).toBeGreaterThan(2);
	// Each pass reads every row in one call, not a call or more for each.
	let size = () =>
		rows.evaluateAll(nodes =>
			nodes.map(node => [node.getBoundingClientRect().width, node.getBoundingClientRect().height])
		);
	let targets = () =>
		rows.evaluateAll(nodes =>
			nodes.map(node => {
				let style = getComputedStyle(node, "::after");
				return { content: style.content, height: style.height };
			})
		);
	let fine = await size();
	expect(fine).toHaveLength(count);
	for (let [index, after] of (await targets()).entries()) {
		expect(after.content, `row ${index}`).toBe("none");
	}

	await page.evaluate(() => document.documentElement.setAttribute("data-plan-coarse-pointer", ""));
	// Same visible rows, drawn as tall as before. Only their spacing moved.
	expect(await size()).toEqual(fine);
	for (let [index, after] of (await targets()).entries()) {
		expect(after, `row ${index}`).toEqual({ content: '""', height: "44px" });
	}

	// A finger just inside the foot of a row reaches that row, and one just past it the next:
	// the targets meet, and do not overlap. Every pair of rows is tried in one call.
	let pairs = await rows.evaluateAll(nodes =>
		nodes.slice(0, -1).map((upperRow, index) => {
			let lowerRow = nodes[index + 1]!;
			let upper = upperRow.getBoundingClientRect();
			let lower = lowerRow.getBoundingClientRect();
			let x = upper.x + upper.width / 2;
			let reaches = (y: number) =>
				document.elementFromPoint(x, y)?.closest('[role="menuitem"]')?.textContent ?? null;
			return {
				own: upperRow.textContent,
				next: lowerRow.textContent,
				footInside: reaches(upper.y + upper.height - 1),
				footPast: reaches(upper.y + upper.height + 6),
				headAbove: reaches(lower.y - 6),
				headInside: reaches(lower.y + 1),
			};
		})
	);
	expect(pairs).toHaveLength(count - 1);
	for (let [index, pair] of pairs.entries()) {
		expect(pair.footInside, `1px inside the foot of row ${index}`).toBe(pair.own);
		expect(pair.footPast, `6px past the foot of row ${index}`).toBe(pair.own);
		expect(pair.headAbove, `6px above row ${index + 1}`).toBe(pair.next);
		expect(pair.headInside, `1px inside the top of row ${index + 1}`).toBe(pair.next);
	}
});
