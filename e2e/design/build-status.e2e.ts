import { expect } from "@playwright/test";
import { plate, test } from "./fixture";

test("the build card and its task segments stay inside their container at every width it is resized to", async ({ page }) => {
	let frame = plate(page, "build-status").locator("[data-build-status-frame]");
	await expect(frame.locator(".build-card")).toHaveCount(3);
	let widest = await frame.evaluate(element => element.getBoundingClientRect().width);
	let widths = [200, 240, 280, 320, 360, 420, 520, 680, 900].filter(width => width <= widest);
	expect(widths.length).toBeGreaterThanOrEqual(3);
	for (let width of widths) {
		await frame.evaluate((element, px) => {
			(element as HTMLElement).style.width = `${px}px`;
		}, width);
		let [inFrame, ...cards] = await frame.evaluate(element =>
			[element, ...element.querySelectorAll(".build-card")].map(box => {
				let rect = box.getBoundingClientRect();
				let style = getComputedStyle(box);
				let segments = [...box.querySelectorAll(".build-card-segments > span")].map(segment =>
					segment.getBoundingClientRect()
				);
				let bar = box.querySelector(".build-card-segments")?.getBoundingClientRect();
				return {
					tasks: segments.length,
					outer: { left: rect.left, right: rect.right },
					inner: {
						left: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
						right: rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
					},
					bar: bar && { left: bar.left, right: bar.right },
					lastRight: segments.at(-1)?.right ?? 0,
					narrowest: Math.min(...segments.map(segment => segment.width)),
				};
			})
		);
		for (let card of cards) {
			let where = `${card.tasks} tasks at ${width}px`;
			expect(card.outer.right, where).toBeLessThanOrEqual(inFrame!.inner.right + 0.5);
			expect(card.bar!.left, where).toBeGreaterThanOrEqual(card.inner.left - 0.5);
			expect(card.bar!.right, where).toBeLessThanOrEqual(card.inner.right + 0.5);
			expect(card.lastRight, where).toBeLessThanOrEqual(card.inner.right + 0.5);
			expect(card.narrowest, where).toBeGreaterThan(0);
		}
	}
});
