/**
 * A figure and its caption, as a reader sees them and as a writer adds, edits and removes the
 * caption: the caption under its image or drawing as the figure's `<figcaption>`, in light and
 * dark; Add caption from the block menu by pointer and by Mod+/; the caption typed, cleared and
 * taken away with the keyboard; undo; and a second reader seeing each change.
 */

import { readFileSync } from "node:fs";

import { content, expect, test, written } from "./room";

import type { Locator, Page } from "@playwright/test";

const IMAGE = readFileSync(new URL("./fixtures/gallery-document.svg", import.meta.url));

const FIGURES = `# Figures

Before the figures.

<Figure>

![An open working document](https://example.com/figure-document.svg)

<Caption>A working document keeps related material together, with \`code\` and a [link](https://example.com/more).</Caption>

</Figure>

<Figure>

\`\`\`mermaid
graph LR
  Request --> Check --> Save
\`\`\`

<Caption>Every request is checked before anything is saved.</Caption>

</Figure>

After the figures, the same image and drawing with no caption.

![An open working document](https://example.com/figure-document.svg)

\`\`\`mermaid
graph LR
  Request --> Check --> Save
\`\`\`
`;

const ARCHITECTURE = JSON.stringify({
	type: "architecture",
	title: "Request path",
	motion: "none",
	nodes: [
		{ id: "web", label: "Web", row: 0, col: 0 },
		{ id: "api", label: "API", row: 0, col: 1 },
	],
	edges: [["web", "api"]],
});

/** A drawing, a sized image and an image that cannot load, each captioned and then bare. */
const OTHER_FIGURES = `# Other figures

<Figure>

\`\`\`seecode
${ARCHITECTURE}
\`\`\`

<Caption>Every request reaches the API from the web client.</Caption>

</Figure>

<Figure>

<Image src="https://example.com/figure-sized.svg" alt="A sized document" width="128" />

<Caption>A picture set narrower than it was drawn.</Caption>

</Figure>

<Figure>

![A picture that is gone](https://example.invalid/figure-gone.png)

<Caption>A picture that cannot be loaded.</Caption>

</Figure>

The same three with no caption.

\`\`\`seecode
${ARCHITECTURE}
\`\`\`

<Image src="https://example.com/figure-sized.svg" alt="A sized document" width="128" />

![A picture that is gone](https://example.invalid/figure-gone.png)
`;

const UNCAPTIONED = `# Figures

Before the image.

![An open working document](https://example.com/figure-document.svg)

After the image.
`;

/** Where a box's middle is, across. */
function middle(box: { x: number; width: number }): number {
	return box.x + box.width / 2;
}

/** The box of the words in an element, not of the element. */
function words(element: Locator): Promise<{ x: number; width: number }> {
	return element.evaluate(node => {
		let range = document.createRange();
		range.selectNodeContents(node);
		let { x, width } = range.getBoundingClientRect();
		return { x, width };
	});
}

async function images(page: Page): Promise<void> {
	await page.route(
		"https://example.com/figure-*.svg",
		route => route.fulfill({ contentType: "image/svg+xml", body: IMAGE }),
	);
}

/** Open the block menu beside a block, as a pointer does. */
async function blockMenu(page: Page, block: ReturnType<typeof content>): Promise<void> {
	await block.hover();
	let handle = page.locator("[data-block-handle]");
	await expect(handle).toBeVisible();
	await handle.click();
	await expect(page.getByRole("menu", { name: "Block" })).toBeVisible();
}

for (let scheme of ["light", "dark"] as const) {
	test(`a figure shows its caption under it, as its figcaption, in ${scheme}`, async ({
		join,
		page,
		seed,
	}, testInfo) => {
		await page.emulateMedia({ colorScheme: scheme });
		await page.setViewportSize({ width: 1280, height: 900 });
		await images(page);
		await seed(FIGURES);
		await join("ana");

		let figure = content(page).getByRole("figure").first();
		await expect(figure).toBeVisible();
		let caption = figure.locator("figcaption");
		await expect(caption).toHaveText(
			"A working document keeps related material together, with code and a link.",
		);
		await expect(figure).toHaveAccessibleName(
			"A working document keeps related material together, with code and a link.",
		);
		await expect(caption.locator("code")).toHaveText("code");
		await expect(caption.getByRole("link", { name: "link" })).toHaveAttribute(
			"href",
			"https://example.com/more",
		);
		// The image keeps its own alternative text; the caption is the figure's.
		await expect(figure.getByRole("img", { name: "An open working document" })).toBeVisible();

		let image = figure.locator("img.plan-image");
		await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).complete)).toBe(true);
		let [imageBox, captionBox] = await Promise.all([image.boundingBox(), caption.boundingBox()]);
		expect(captionBox!.y).toBeGreaterThanOrEqual(imageBox!.y + imageBox!.height);

		let sizes = await caption.evaluate(node => ({
			caption: Number.parseFloat(getComputedStyle(node).fontSize),
			prose: Number.parseFloat(
				getComputedStyle(document.querySelector(".plan-content p")!).fontSize,
			),
			color: getComputedStyle(node).color,
			body: getComputedStyle(document.querySelector(".plan-content p")!).color,
		}));
		// A caption's size, a step below the prose's: about three quarters of it.
		expect(sizes.caption).toBeLessThan(sizes.prose * 0.8);
		expect(sizes.color).not.toBe(sizes.body);
		expect(captionBox!.y - (imageBox!.y + imageBox!.height)).toBeLessThan(12);

		// The caption is centred under its image, and the caption leaves the image where it would be
		// with none.
		let bare = content(page).locator(":scope > p img.plan-image");
		await expect.poll(() => bare.evaluate(node => (node as HTMLImageElement).complete)).toBe(true);
		let bareBox = await bare.boundingBox();
		expect(Math.abs(imageBox!.x - bareBox!.x)).toBeLessThan(1);
		expect(Math.abs(imageBox!.width - bareBox!.width)).toBeLessThan(1);
		expect(Math.abs(middle(await words(caption)) - middle(imageBox!))).toBeLessThan(2);

		let drawing = content(page).getByRole("figure").last();
		await expect(drawing.locator("figcaption")).toHaveText(
			"Every request is checked before anything is saved.",
		);
		let frame = drawing.locator(".planCode");
		await expect(frame).toHaveAttribute("data-plan-language", "mermaid");
		// A captioned drawing keeps the width an uncaptioned one has, its caption centred under it.
		let [frameBox, bareFrame] = await Promise.all([
			frame.boundingBox(),
			content(page).locator(":scope > .planCode[data-plan-language='mermaid']").boundingBox(),
		]);
		expect(Math.abs(frameBox!.x - bareFrame!.x)).toBeLessThan(1);
		expect(Math.abs(frameBox!.width - bareFrame!.width)).toBeLessThan(1);
		expect(Math.abs(middle(await words(drawing.locator("figcaption"))) - middle(frameBox!)))
			.toBeLessThan(2);

		await page.waitForTimeout(350);
		await page.screenshot({ path: testInfo.outputPath(`figures-${scheme}.png`), fullPage: true });
	});
}

test("a caption leaves a drawing, a sized image and a missing image where each is with no caption", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await images(page);
	await page.route("https://example.invalid/**", route => route.abort());
	await seed(OTHER_FIGURES);
	await join("ana");

	// A drawing draws a figure of its own inside its figure, so count the document's figures by class.
	let [drawing, sized, gone] = [0, 1, 2].map(index =>
		content(page).locator(".planFigure").nth(index)
	);
	let pairs: [Locator, Locator, Locator][] = [
		[
			drawing,
			drawing.locator(".planCode"),
			content(page).locator(":scope > .planCode[data-plan-language='seecode']"),
		],
		[
			sized,
			sized.locator(".plan-image-frame"),
			content(page).locator(":scope > p .plan-image-frame").first(),
		],
		[
			gone,
			gone.locator(".plan-image-missing"),
			content(page).locator(":scope > p .plan-image-missing"),
		],
	];
	await expect(drawing.locator("svg.sc-svg")).toBeVisible();
	await expect(gone.locator(".plan-image-missing")).toBeVisible();
	await expect(content(page).locator(":scope > p .plan-image-missing")).toBeVisible();
	for (let [figure, body, bare] of pairs) {
		let [captioned, alone] = await Promise.all([body.boundingBox(), bare.boundingBox()]);
		expect(Math.abs(captioned!.x - alone!.x)).toBeLessThan(1);
		expect(Math.abs(captioned!.width - alone!.width)).toBeLessThan(1);
		// The figure's own caption, not a drawing's status line inside it.
		let caption = figure.locator(":scope > figcaption");
		expect(Math.abs(middle(await words(caption)) - middle(captioned!))).toBeLessThan(2);
	}
});

test(
	"a caption is added from the block menu, typed, cleared and taken away, and reaches another reader",
	async ({ join, page, room, seed }, testInfo) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		await images(page);
		await seed(UNCAPTIONED);
		await join("ana");
		let reader = await join("bo", { viewport: { width: 1280, height: 900 } });

		let block = content(page).locator("p:has(img.plan-image)");
		await blockMenu(page, block);
		await page.screenshot({ path: testInfo.outputPath("block-menu.png") });
		await page.getByRole("menuitem", { name: "Add caption" }).click();
		let caption = content(page).locator("figure figcaption");
		await expect(caption).toBeVisible();
		// The placeholder is centred across the caption, where the caret is.
		let placeholder = await caption.evaluate(node => {
			let style = getComputedStyle(node, "::before");
			return { start: style.insetInlineStart, end: style.insetInlineEnd, align: style.textAlign };
		});
		expect(placeholder).toEqual({ start: "0px", end: "0px", align: "center" });
		await page.screenshot({ path: testInfo.outputPath("empty-caption.png") });
		// Nothing written yet: the figure is not saved until its caption says something.
		await written(page, room, /\n\n!\[An open working document\]\([^)]+\)\n\nAfter the image\.\n$/);

		await page.keyboard.type("A working document, ");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.type("kept together");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.type(".");
		await written(
			page,
			room,
			/<Figure>\n {2}!\[An open working document\]\([^)]+\)\n\n {2}<Caption>A working document, \*\*kept together\*\*\.<\/Caption>\n<\/Figure>\n\nAfter the image\.\n$/,
		);
		await expect(content(reader).locator("figure figcaption")).toHaveText(
			"A working document, kept together.",
		);
		// What is typed is centred under the image, as it reads.
		let picture = await content(page).locator("figure img.plan-image").boundingBox();
		expect(Math.abs(middle(await words(caption)) - middle(picture!))).toBeLessThan(2);
		await page.screenshot({ path: testInfo.outputPath("typed-caption.png") });

		// Enter leaves the caption for a line after the figure.
		await page.keyboard.press("Enter");
		await page.keyboard.type("Written after it.");
		await written(page, room, /<\/Figure>\n\nWritten after it\.\n\nAfter the image\.\n$/);

		// Clearing the caption leaves the figure unsaved; Backspace in the empty caption removes it.
		await caption.selectText();
		await page.keyboard.press("Backspace");
		await written(page, room, /\n\n!\[An open working document\]\([^)]+\)\n\nWritten after it\./);
		await expect(content(reader).locator("figure figcaption")).toHaveText("");
		// The placeholder an empty caption shows is no name for the figure.
		await expect(content(page).getByRole("figure", { name: "Write a caption…" })).toHaveCount(0);
		await page.keyboard.press("Backspace");
		await expect(content(page).locator("figure")).toHaveCount(0);
		await expect(content(reader).locator("figure")).toHaveCount(0);

		await page.keyboard.press("ControlOrMeta+z");
		await expect(content(page).locator("figure")).toHaveCount(1);
	},
);

test("Mod+/ captions a diagram, and Remove caption takes it away again", async ({ join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed("# Figures\n\nBefore.\n\n```mermaid\ngraph LR\n  A --> B\n```\n\nAfter.\n");
	await join("ana");

	let fence = content(page).locator(".planCode");
	await expect(fence).toHaveAttribute("data-plan-language", "mermaid");
	await fence.getByRole("button", { name: "Show source" }).click();
	await fence.locator("[data-plan-source]").getByText("graph LR").click();
	await page.keyboard.press("ControlOrMeta+/");
	await expect(page.getByRole("menu", { name: "Block" })).toBeVisible();
	await page.getByRole("menuitem", { name: "Add caption" }).click();
	await page.keyboard.type("A goes to B.");
	await written(
		page,
		room,
		/<Figure>\n {2}```mermaid\n {2}graph LR\n {4}A --> B\n {2}```\n\n {2}<Caption>A goes to B\.<\/Caption>\n<\/Figure>\n/,
	);

	await page.keyboard.press("ControlOrMeta+/");
	await page.getByRole("menuitem", { name: "Remove caption" }).click();
	await written(page, room, /Before\.\n\n```mermaid\ngraph LR\n {2}A --> B\n```\n\nAfter\.\n$/);
	await expect(content(page).locator("figure")).toHaveCount(0);
});

test("a phone reading the document sees each figure with its caption", async ({ join, seed }) => {
	await seed(FIGURES);
	let reader = await join("ana", {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	await expect(reader.locator(".plan[data-plan-reading]")).toBeAttached();
	let figures = reader.locator(".plan-content figure");
	await expect(figures).toHaveCount(2);
	await expect(figures.last().locator("figcaption")).toHaveText(
		"Every request is checked before anything is saved.",
	);
	await expect(figures.first()).toHaveAccessibleName(
		"A working document keeps related material together, with code and a link.",
	);
	expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
		true,
	);
});
