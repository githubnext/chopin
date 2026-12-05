import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

import { createChannel, seedChannelImage, testChannelPath } from "./database";
import { authenticate, expect, openIsolatedRoom, test } from "./room";

import type { BrowserContext, Locator, Page } from "@playwright/test";
import type { Chat } from "../packages/protocol/index";

const CAP = readFileSync(new URL("./fixtures/the-cap.webp", import.meta.url));
const APP_ICON = readFileSync(new URL("../apps/web/public/icons/icon-192.png", import.meta.url));
const RASTERS = (["avif", "bmp", "ico"] as const).map(extension => ({
	bytes: readFileSync(new URL(`./fixtures/raster-18x6.${extension}`, import.meta.url)),
	extension,
	type: { avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon" }[extension],
}));
const WRITE_BACK = readFileSync(new URL("./fixtures/option-write-back.png", import.meta.url));
const WRITE_THROUGH = readFileSync(new URL("./fixtures/option-write-through.png", import.meta.url));
const PHONE = { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } };
const NEVER = `/images/${"b".repeat(64)}.png`;

let CRC = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
	let body = new Uint8Array(4 + data.length);
	body.set(new TextEncoder().encode(type));
	body.set(data, 4);
	let crc = 0xffffffff;
	for (let byte of body) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	let out = new Uint8Array(12 + data.length);
	let view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(body, 4);
	view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
	return out;
}

function png(width: number, height: number, seed = 0): Uint8Array {
	let rows = new Uint8Array(height * (1 + width * 3));
	for (let y = 0; y < height; y++) {
		let at = y * (1 + width * 3);
		for (let x = 0; x < width; x++) {
			rows[at + 1 + x * 3] = (x * 255 / width + seed * 40) % 256;
			rows[at + 2 + x * 3] = y * 255 / height;
			rows[at + 3 + x * 3] = 160;
		}
	}
	let header = new Uint8Array(13);
	let view = new DataView(header.buffer);
	view.setUint32(0, width);
	view.setUint32(4, height);
	header.set([8, 2, 0, 0, 0], 8);
	let parts = [
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", new Uint8Array()),
	];
	let out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (let part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function port(baseURL: string | undefined): number {
	return Number(new URL(baseURL!).port);
}

function turn(
	images: Chat.Image[],
	text = "Here is what I drew.",
	refusedImages?: Chat.ImageRefusal[],
): Chat.Entry[] {
	let ts = 1_700_000_000_000;
	return [
		{
			id: "ask",
			author: { kind: "member", handle: "ana" },
			text: "@chopin draw it",
			to: "planner",
			ts,
		},
		{
			id: "drawn",
			author: { kind: "agent" },
			text,
			ts: ts + 1000,
			images,
			...(refusedImages ? { refusedImages } : {}),
		},
	];
}

function chat(page: Page): Locator {
	return page.getByRole("complementary", { includeHidden: true, name: "Chat" });
}

function figures(page: Page): Locator {
	return chat(page).locator("[data-chat-image]");
}

function layout(figure: Locator) {
	return figure.evaluate(element => {
		let body = element.closest(".chat-message-body")!.getBoundingClientRect();
		let box = element.getBoundingClientRect();
		let stack = element.closest("[data-chat-stack]")!.getBoundingClientRect();
		return {
			offset: box.top - body.top,
			height: box.height,
			width: box.width,
			stack: stack.height,
		};
	});
}

function settled(figure: Locator): Promise<void> {
	return figure.evaluate(async element => {
		await document.fonts.ready;
		let last = Number.NaN;
		let still = 0;
		while (still < 5) {
			await new Promise(requestAnimationFrame);
			let top = element.getBoundingClientRect().top;
			still = top === last ? still + 1 : 0;
			last = top;
		}
	});
}

function lightbox(page: Page): Locator {
	return page.locator("[data-image-viewer]");
}

async function openChat(page: Page): Promise<void> {
	let tab = page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: /^Chat/ });
	if (await tab.isVisible()) await tab.click();
	await expect(chat(page)).toBeVisible();
	// A phone's pane slides in from the side; measure it once it has arrived at the left edge.
	await expect.poll(async () => (await chat(page).boundingBox())?.x).toBe(0);
}

type Stored = { cap: string; back: string; through: string };

async function store(baseURL: string | undefined, room: string): Promise<Stored> {
	let at = port(baseURL);
	return {
		cap: await seedChannelImage(at, room, CAP, "image/webp"),
		back: await seedChannelImage(at, room, WRITE_BACK, "image/png"),
		through: await seedChannelImage(at, room, WRITE_THROUGH, "image/png"),
	};
}

function three(stored: Stored): Chat.Image[] {
	return [
		{
			src: stored.cap,
			alt: "The cap is a balance of 100.",
			width: 1536,
			height: 1024,
			generated: true,
		},
		{
			src: stored.back,
			alt: "Write-back: write, cache, then database later",
			caption: "Faster, and a crash can lose the last writes.",
			width: 960,
			height: 420,
			generated: true,
		},
		{
			src: stored.through,
			alt: "Write-through: write, cache, database",
			width: 960,
			height: 420,
			generated: true,
		},
	];
}

test("an image holds its shape while it loads, so nothing moves when it arrives", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	await page.route("**/images/**", async route => {
		await gate;
		await route.continue();
	});
	await seed("# Cache\n", { transcript: turn([three(stored)[0]!]) });
	await join("ana");

	let figure = figures(page).first();
	let frame = figure.locator("[data-chat-image-frame]");
	await expect(figure).toHaveAttribute("data-load", "loading");
	await expect(figure.locator('[data-slot="image-preview-loading"]')).toBeVisible();
	await expect(figure.getByText("The cap is a balance of 100.")).toBeVisible();
	await settled(figure);
	let before = (await figure.boundingBox())!;
	let inside = await layout(figure);
	let frameBefore = (await frame.boundingBox())!;
	expect(frameBefore.width / frameBefore.height).toBeCloseTo(1.5, 1);
	expect(frameBefore.width).toBeLessThanOrEqual(480.5);
	await expect(figure.getByRole("button", { name: "Copy image" })).toHaveCount(0);

	release();
	await expect(figure).toHaveAttribute("data-load", "shown");
	// It is drawn from Slack's 480px copy of the 1536px original, which keeps its shape.
	await expect.poll(() =>
		figure.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)
	).toBe(480);
	await expect.poll(() =>
		figure.locator("img").evaluate(image => (image as HTMLImageElement).naturalHeight)
	).toBe(320);
	let after = (await figure.boundingBox())!;
	expect(after.y).toBe(before.y);
	expect(after.height).toBe(before.height);
	expect(after.width).toBe(before.width);
	expect(await layout(figure)).toEqual(inside);
	await expect(figure.locator('[data-slot="image-preview-loading"]')).toHaveCount(0);
	await expect(figure.locator("img")).toHaveCSS("visibility", "visible");
});

test("a tall image is fitted to the height a message allows, whatever its shape", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let tall = await seedChannelImage(port(baseURL), room, png(300, 900), "image/png");
	await seed("# Tall\n", {
		transcript: turn([{ src: tall, alt: "A tall drawing", width: 300, height: 900 }]),
	});
	await join("ana");

	let frame = figures(page).first().locator("[data-chat-image-frame]");
	await expect(figures(page).first()).toHaveAttribute("data-load", "shown");
	let box = (await frame.boundingBox())!;
	// Slack's `thumb_360` height bounds an image in a message.
	expect(box.height).toBeCloseTo(360, 0);
	expect(box.width / box.height).toBeCloseTo(1 / 3, 2);
});

test("an image's alt text and caption are always on the page, and a missing alt is named", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Words\n", {
		transcript: [
			...turn([three(stored)[1]!], "One with a caption."),
			{
				id: "bare",
				author: { kind: "agent" },
				text: "",
				ts: 1_700_000_100_000,
				images: [{ src: stored.cap, width: 1536, height: 1024, generated: true }],
			},
			{
				id: "plain",
				author: { kind: "member", handle: "bo" },
				text: `A person's own ![](${stored.through})`,
				ts: 1_700_000_200_000,
			},
		],
	});
	await join("ana");

	let [captioned, bare, plain] = [figures(page).nth(0), figures(page).nth(1), figures(page).nth(2)];
	await expect(captioned.getByText("Write-back: write, cache, then database later")).toBeVisible();
	await expect(captioned.getByText("Faster, and a crash can lose the last writes.")).toBeVisible();
	await expect(captioned.getByText("Generated", { exact: true })).toBeVisible();
	await expect(bare.getByText("Generated image", { exact: true })).toBeVisible();
	await expect(bare.locator("img")).toHaveAttribute("alt", "Generated image");
	await expect(plain.getByText("Image", { exact: true })).toBeVisible();
	await expect(plain.locator("img")).toHaveAttribute("alt", "Image");
	await expect(plain.getByText("Generated")).toHaveCount(0);
});

test("an image that cannot be loaded says so in the place it would have been", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Broken\n", {
		transcript: [
			...turn([{
				src: NEVER,
				alt: "A picture that is gone",
				width: 960,
				height: 420,
				generated: true,
			}]),
			{
				id: "fine",
				author: { kind: "agent" },
				text: "This one is fine.",
				ts: 1_700_000_100_000,
				images: [three(stored)[2]!],
			},
		],
	});
	await join("ana");

	let broken = figures(page).first();
	await expect(broken).toHaveAttribute("data-load", "broken");
	await expect(broken.getByText("Couldn’t load image")).toBeVisible();
	await expect(broken.getByText("A picture that is gone")).toBeVisible();
	let frame = (await broken.locator("[data-chat-image-frame]").boundingBox())!;
	expect(frame.width / frame.height).toBeCloseTo(960 / 420, 1);
	await broken.hover();
	for (let name of ["Open image", "Copy image", "Download image"]) {
		await expect(broken.getByRole("button", { name })).toHaveCount(0);
	}
	await expect(figures(page).nth(1)).toHaveAttribute("data-load", "shown");
});

test("three images of one turn are Slack's grid of tile buttons with accessible names: one tall beside two", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Gallery\n", { transcript: turn(three(stored)) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles).toHaveCount(3);
	await expect(chat(page).locator('[data-chat-image="single"]')).toHaveCount(0);
	for (let [index, tile] of (await tiles.all()).entries()) {
		await expect(tile).toHaveAttribute("data-load", "shown");
		let box = (await tile.boundingBox())!;
		if (index > 0) expect(box.width / box.height).toBeCloseTo(1, 2);
		await expect(tile).toHaveAttribute("aria-label", `Open image: ${three(stored)[index]!.alt}`);
	}
	let first = (await tiles.nth(0).boundingBox())!;
	let second = (await tiles.nth(1).boundingBox())!;
	let third = (await tiles.nth(2).boundingBox())!;
	// Laid out in fractions of a pixel, the same edge can read a few thousandths apart.
	expect(second.y).toBeCloseTo(first.y, 1);
	expect(third.x).toBeCloseTo(second.x, 1);
	expect(first.height).toBeCloseTo(second.height + third.height + 4, 0);
});

test("a gallery tile holds its shape before the image arrives, and does not shift when it loads", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let at = port(baseURL);
	let sizes = [[300, 200], [400, 100], [90, 270]] as const;
	let images: Chat.Image[] = [];
	for (let [width, height] of sizes) {
		images.push({
			src: await seedChannelImage(at, room, png(width, height), "image/png"),
			alt: `${width} by ${height}`,
			width,
			height,
			generated: true,
		});
	}
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	await page.route("**/images/**", async route => {
		await gate;
		await route.continue();
	});
	await seed("# Shapes\n", { transcript: turn(images) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles).toHaveCount(3);
	for (let tile of await tiles.all()) await expect(tile).toHaveAttribute("data-load", "loading");
	await settled(tiles.first());
	let before = await tiles.evaluateAll(all =>
		all.map(tile => tile.getBoundingClientRect().toJSON())
	);
	// Slack's three: the first tall beside two squares, whatever shape the images are.
	for (let box of before.slice(1)) {
		expect(Math.abs(box.width / box.height - 1)).toBeLessThan(0.01);
	}
	expect(before[0]!.height).toBeCloseTo(before[1]!.height * 2 + 4, 0);

	release();
	for (let tile of await tiles.all()) await expect(tile).toHaveAttribute("data-load", "shown");
	let after = await tiles.evaluateAll(all =>
		all.map(tile => tile.getBoundingClientRect().toJSON())
	);
	expect(after).toEqual(before);
	for (let [index, tile] of (await tiles.all()).entries()) {
		let natural = await tile.locator("img").evaluate(image => ({
			height: (image as HTMLImageElement).naturalHeight,
			width: (image as HTMLImageElement).naturalWidth,
		}));
		// A tile is drawn from Slack's 360px copy, or the image itself where it is narrower.
		let [width, height] = sizes[index]!;
		let scale = Math.min(1, 360 / width);
		expect([natural.width, natural.height]).toEqual([
			Math.round(width * scale),
			Math.round(height * scale),
		]);
	}
});

test("more than four images show four tiles, as Slack does, and the lightbox reaches all of them", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let at = port(baseURL);
	let images: Chat.Image[] = [];
	for (let index = 0; index < 8; index++) {
		images.push({
			src: await seedChannelImage(at, room, png(160 + index, 120), "image/png"),
			alt: `Variant ${index + 1}`,
			width: 160 + index,
			height: 120,
			generated: true,
		});
	}
	await seed("# Many\n", { transcript: turn(images) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles).toHaveCount(4);
	await expect(tiles.nth(3)).toContainText("+4");
	await tiles.nth(3).click({ position: { x: 20, y: 60 } });
	let box = lightbox(page);
	await expect(box).toBeVisible();
	await expect(box.getByRole("img", { name: "Variant 4" })).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("4 of 8");
	for (let step = 0; step < 4; step++) await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("img", { name: "Variant 8" })).toBeVisible();
	await expect(box.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
});

test("the lightbox opens, steps and closes by mouse", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Mouse\n", { transcript: turn(three(stored)) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles.nth(1)).toHaveAttribute("data-load", "shown");
	await tiles.nth(1).click({ position: { x: 20, y: 20 } });
	let box = lightbox(page);
	await expect(box).toBeVisible();
	await expect(box.getByRole("img", { name: "Write-back: write, cache, then database later" }))
		.toBeVisible();
	await expect(box.getByText("Faster, and a crash can lose the last writes.")).toBeVisible();
	await expect(box.getByText("Generated", { exact: true })).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("2 of 3");

	await box.getByRole("button", { name: "Previous", exact: true }).click();
	await expect(box.getByRole("img", { name: "The cap is a balance of 100." })).toBeVisible();
	await expect(box.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
	await box.getByRole("button", { name: "Next", exact: true }).click();
	await box.getByRole("button", { name: "Next", exact: true }).click();
	await expect(box.getByRole("img", { name: "Write-through: write, cache, database" }))
		.toBeVisible();
	await expect(box.getByRole("button", { name: "Next", exact: true })).toBeDisabled();

	await box.getByRole("button", { name: "Close", exact: true }).click();
	await expect(box).toHaveCount(0);

	await tiles.nth(0).click({ position: { x: 20, y: 20 } });
	await expect(box).toBeVisible();
	// Pressing the dark ground around the image closes it, as Slack's viewer does.
	await lightbox(page).click({ position: { x: 6, y: 300 } });
	await expect(box).toHaveCount(0);
});

test("the lightbox opens, steps, traps focus and gives it back by keyboard", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Keys\n", { transcript: turn(three(stored)) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles.nth(1)).toHaveAttribute("data-load", "shown");
	let opener = tiles.nth(1);
	await opener.focus();
	await page.keyboard.press("Enter");
	let box = lightbox(page);
	await expect(box).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("2 of 3");

	await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("status")).toHaveText("3 of 3");
	await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("status")).toHaveText("3 of 3");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	await expect(box.getByRole("status")).toHaveText("1 of 3");
	await page.keyboard.press("ArrowLeft");
	await expect(box.getByRole("status")).toHaveText("1 of 3");

	let inside = () => page.evaluate(() => !!document.activeElement?.closest("[data-image-viewer]"));
	for (let step = 0; step < 7; step++) {
		await page.keyboard.press("Tab");
		await expect.poll(inside).toBe(true);
	}
	for (let step = 0; step < 7; step++) {
		await page.keyboard.press("Shift+Tab");
		await expect.poll(inside).toBe(true);
	}

	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
	await expect(opener).toBeFocused();
});

test("an image can be downloaded under the name of what it shows, and copied", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let stored = await store(baseURL, room);
	await seed("# Take it\n", { transcript: turn([three(stored)[0]!]) });
	await join("ana");

	let figure = figures(page).first();
	await expect(figure).toHaveAttribute("data-load", "shown");
	await figure.hover();
	await expect(figure.locator('[data-slot="image-actions"]')).toBeVisible();
	let [download] = await Promise.all([
		page.waitForEvent("download"),
		figure.getByRole("button", { name: "Download image" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("the-cap-is-a-balance-of-100.webp");
	expect(readFileSync((await download.path())!).equals(CAP)).toBe(true);
	await expect(lightbox(page)).toHaveCount(0);

	await figure.getByRole("button", { name: "Copy image" }).click();
	await expect(figure.getByRole("button", { name: "Copied image" })).toBeVisible();
	// A browser lets a page copy a PNG: the stored WebP is redrawn as one.
	let signature = await page.evaluate(async () => {
		let [item] = await navigator.clipboard.read();
		let blob = await item!.getType("image/png");
		return Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 4));
	});
	expect(signature).toEqual([0x89, 0x50, 0x4e, 0x47]);
	await expect(figure.getByRole("button", { name: "Copy image" })).toBeVisible();
	await expect(lightbox(page)).toHaveCount(0);
});

test("the lightbox downloads what it shows, from Download alone at its bottom end", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Out\n", { transcript: turn(three(stored)) });
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image="tile"]');
	await expect(tiles.nth(0)).toHaveAttribute("data-load", "shown");
	await tiles.nth(0).click({ position: { x: 20, y: 40 } });
	let box = lightbox(page);
	let [download] = await Promise.all([
		page.waitForEvent("download"),
		box.getByRole("button", { name: "Download image" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("the-cap-is-a-balance-of-100.webp");
	await box.getByRole("button", { name: "Next", exact: true }).click();
	await expect(box.getByRole("button", { name: "Download image" })).toBeVisible();
	// Copy stays on the image in the message; the viewer keeps Slack's single Download.
	await expect(box.getByRole("button", { name: "Copy image" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
});

test("an image from another site can be opened, copied and saved where its host allows it, and says so where it does not", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	await page.route("https://example.invalid/open/**", route =>
		route.fulfill({
			contentType: "image/png",
			headers: { "access-control-allow-origin": "*" },
			body: Buffer.from(png(40, 30)),
		}));
	// Playwright adds CORS headers to a fulfilled response, so a host's refusal is a failed fetch.
	await page.route(
		"https://example.invalid/closed/**",
		route =>
			route.request().resourceType() === "fetch"
				? route.abort()
				: route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) }),
	);
	let reads = 0;
	await page.route(
		"https://example.invalid/flaky/**",
		route =>
			route.request().resourceType() === "fetch"
				? reads++ === 0
					? route.fulfill({
						contentType: "image/png",
						headers: { "access-control-allow-origin": "*" },
						body: Buffer.from(png(40, 30)),
					})
					: route.abort()
				: route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) }),
	);
	await seed("# Out\n", {
		transcript: [
			{
				id: "far",
				author: { kind: "member", handle: "bo" },
				text:
					"![far away](https://example.invalid/open/far.png)\n\nAnd:\n\n![shut away](https://example.invalid/closed/near.png)",
				ts: 1_700_000_900_000,
			},
			{
				id: "flaky",
				author: { kind: "member", handle: "bo" },
				text: "![out of reach](https://example.invalid/flaky/reach.png)",
				ts: 1_700_000_950_000,
			},
		],
	});
	await join("ana");

	let [open, closed, flaky] = [figures(page).nth(0), figures(page).nth(1), figures(page).nth(2)];
	await expect(open).toHaveAttribute("data-load", "shown");
	await expect(closed).toHaveAttribute("data-load", "shown");
	await expect(flaky).toHaveAttribute("data-load", "shown");

	await open.hover();
	for (let name of ["Open image", "Copy image", "Download image"]) {
		await expect(open.getByRole("button", { name, exact: true })).toHaveCount(1);
	}
	await expect(open.getByRole("link", { name: "Open image in a new tab" })).toHaveAttribute(
		"href",
		"https://example.invalid/open/far.png",
	);
	let [download] = await Promise.all([
		page.waitForEvent("download"),
		open.getByRole("button", { name: "Download image" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("far-away.png");
	await open.getByRole("button", { name: "Copy image" }).click();
	await expect(open.getByRole("button", { name: "Copied image" })).toBeVisible();

	// Its host does not allow a page to read it, so a copy and a save say they could not.
	await flaky.hover();
	await flaky.getByRole("button", { name: "Copy image" }).click();
	await expect(flaky.getByRole("button", { name: "Couldn’t copy image" })).toBeVisible();
	await flaky.getByRole("button", { name: "Download image" }).click();
	await expect(flaky.getByRole("button", { name: "Couldn’t download image" })).toBeVisible();
	await expect(flaky.getByRole("link", { name: "Open image in a new tab" })).toHaveAttribute(
		"href",
		"https://example.invalid/flaky/reach.png",
	);

	let near = "https://example.invalid/closed/near.png";
	await closed.hover();
	await expect(closed.getByRole("button", { name: "Copy link" })).toBeVisible();
	for (let name of ["Copy image", "Download image"]) {
		await expect(closed.getByRole("button", { name })).toHaveCount(0);
	}
	await closed.getByRole("button", { name: "Copy link" }).click();
	await expect(closed.getByRole("button", { name: "Copied link" })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(near);
	await expect(closed.getByRole("link", { name: "Open image in a new tab" })).toHaveAttribute(
		"href",
		near,
	);
	let original = closed.getByRole("link", { name: "Open image", exact: true });
	await expect(original).toHaveAttribute("href", near);
	await expect(original).toHaveAttribute("target", "_blank");
	await expect(original).toHaveAttribute("rel", "noopener noreferrer");
	await page.context().route(
		near,
		route => route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) }),
	);
	let [popup] = await Promise.all([page.waitForEvent("popup"), original.click()]);
	await popup.waitForLoadState();
	expect(popup.url()).toBe(near);
	expect(await popup.evaluate(() => window.opener)).toBeNull();
	await popup.close();

	await closed.getByRole("button", { name: "Open image", exact: true }).click();
	let box = lightbox(page);
	await expect(box.getByRole("status")).toHaveText("2 of 2");
	// Its host refuses the read, so Download opens it in a new tab, without opener or referrer.
	await expect(box.getByRole("link")).toHaveCount(0);
	let [opened] = await Promise.all([
		page.waitForEvent("popup"),
		box.getByRole("button", { name: "Download image" }).click(),
	]);
	await opened.waitForLoadState();
	expect(opened.url()).toBe(near);
	expect(await opened.evaluate(() => window.opener)).toBeNull();
	await opened.close();
	await expect(box.locator("[data-image-viewer-said]")).toHaveText(
		"Opened the image in a new tab.",
	);
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);

	await flaky.getByRole("button", { name: "Open image", exact: true }).click();
	await expect(box.getByRole("button", { name: "Download image" })).toBeVisible();
	await expect(box.getByRole("link")).toHaveCount(0);
});

test("an image from another site offers its link while the page learns whether it can read it, and copy and download once it can", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	let probes: Array<Record<string, string>> = [];
	await page.route("https://example.invalid/slow/**", async route => {
		if (route.request().resourceType() !== "fetch") {
			return route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) });
		}
		probes.push(await route.request().allHeaders());
		await gate;
		await route.fulfill({
			contentType: "image/png",
			headers: { "access-control-allow-origin": "*" },
			body: Buffer.from(png(40, 30)),
		});
	});
	await page.route("https://example.invalid/silent/**", async route => {
		if (route.request().resourceType() !== "fetch") {
			return route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) });
		}
		await gate;
		await route.abort();
	});
	await seed("# Probe\n", {
		transcript: [
			{
				id: "slow",
				author: { kind: "member", handle: "bo" },
				text: "![slow to answer](https://example.invalid/slow/a.png)",
				ts: 1_700_000_900_000,
			},
			{
				id: "silent",
				author: { kind: "member", handle: "bo" },
				text: "![never readable](https://example.invalid/silent/b.png)",
				ts: 1_700_000_950_000,
			},
		],
	});
	await join("ana");

	let [slow, silent] = [figures(page).nth(0), figures(page).nth(1)];
	await expect(slow).toHaveAttribute("data-load", "shown");
	await expect(silent).toHaveAttribute("data-load", "shown");
	await slow.hover();
	let address = "https://example.invalid/slow/a.png";
	await expect(slow.getByRole("button", { name: "Copy link" })).toBeVisible();
	await expect(slow.getByRole("link", { name: "Open image", exact: true })).toHaveAttribute(
		"href",
		address,
	);
	for (let name of ["Copy image", "Download image"]) {
		await expect(slow.getByRole("button", { name })).toHaveCount(0);
	}
	await slow.getByRole("button", { name: "Copy link" }).click();
	await expect(slow.getByRole("button", { name: "Copied link" })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
	expect(probes).toHaveLength(1);
	expect(probes[0]!["referer"]).toBeUndefined();
	expect(probes[0]!["cookie"]).toBeUndefined();

	release();
	for (let name of ["Copy image", "Download image"]) {
		await expect(slow.getByRole("button", { name })).toHaveCount(1);
	}
	await expect(slow.getByRole("button", { name: "Copy link" })).toHaveCount(0);
	await expect(slow.getByRole("link", { name: "Open image", exact: true })).toHaveCount(0);
	expect(probes).toHaveLength(1);
	await slow.getByRole("button", { name: "Copy image" }).click();
	await expect(slow.getByRole("button", { name: "Copied image" })).toBeVisible();

	await silent.hover();
	await expect(silent.getByRole("button", { name: "Copy link" })).toBeVisible();
	await expect(silent.getByRole("link", { name: "Open image", exact: true })).toHaveCount(1);
	await expect(silent.getByRole("button", { name: "Copy image" })).toHaveCount(0);
});

test("a person without access to the document is refused its images", async ({ baseURL, browser, join, page, room, seed }) => {
	let stored = await store(baseURL, room);
	await seed("# Private\n", { transcript: turn(three(stored)) });
	await join("ana");
	let url = `${stored.cap}?document=${encodeURIComponent(room)}`;

	let reader = await page.request.get(url);
	expect(reader.status()).toBe(200);
	expect(reader.headers()["content-type"]).toBe("image/webp");
	expect(reader.headers()["x-content-type-options"]).toBe("nosniff");

	let stranger = await browser.newContext({ baseURL });
	try {
		let strangerPage = await stranger.newPage();
		await authenticate(strangerPage, `score-outsider-${crypto.randomUUID()}`, baseURL!);
		let refused = await stranger.request.get(url);
		expect(refused.status()).toBe(404);
		expect(await refused.text()).toBe("image not found");
		await strangerPage.goto(testChannelPath(room));
		await expect(strangerPage.locator("[data-chat-image]")).toHaveCount(0);
	} finally {
		await stranger.close();
	}
	let anonymous = await fetch(new URL(url, baseURL));
	expect(anonymous.status).toBe(404);
});

test("every image a person writes in Markdown is drawn where they wrote it", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	let dot = `data:image/png;base64,${Buffer.from(png(6, 4)).toString("base64")}`;
	let requested: string[] = [];
	await page.route("https://example.invalid/**", async route => {
		requested.push(`${route.request().url()} referer=${route.request().headers()["referer"]}`);
		await route.fulfill({ contentType: "image/png", body: Buffer.from(png(40, 30)) });
	});
	await page.route("**/auth/logout", async route => {
		requested.push(route.request().url());
		await route.abort();
	});
	await seed("# Written\n", {
		transcript: [{
			id: "written",
			author: { kind: "member", handle: "bo" },
			text: [
				"First ![the cap](" + stored.cap + ") then ![a remote one](https://example.invalid/a.png).",
				"",
				"Again ![the cap](" + stored.cap
				+ ") and ![a request](/auth/logout) and ![](images/x.png)"
				+ ` and ![a dot](${dot}).`,
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(6);
	await expect(all.nth(0).locator("img")).toHaveAttribute("alt", "the cap");
	await expect(all.nth(1).locator("img")).toHaveAttribute("alt", "a remote one");
	await expect(all.nth(2).locator("img")).toHaveAttribute("alt", "the cap");
	await expect(all.nth(0)).toHaveAttribute("data-load", "shown");
	await expect(all.nth(1)).toHaveAttribute("data-load", "shown");
	await expect(all.nth(3).getByText("Image can’t be shown")).toBeVisible();
	await expect(all.nth(3).getByText("a request")).toBeVisible();
	await expect(all.nth(4)).toHaveAttribute("data-load", "broken");
	await expect(all.nth(4).getByText("Couldn’t load image")).toBeVisible();
	await expect(all.nth(4).getByText("Image", { exact: true })).toBeVisible();
	expect(requested.filter(item => item.includes("/auth/logout"))).toEqual([]);
	await expect(all.nth(5)).toHaveAttribute("data-load", "shown");
	await expect(all.nth(5).locator("img")).toHaveAttribute("src", dot);
	await all.nth(5).hover();
	for (let name of ["Open image", "Copy image", "Download image"]) {
		await expect(all.nth(5).getByRole("button", { name, exact: true })).toHaveCount(1);
	}
	expect(requested.filter(item => item.includes("/a.png"))).toEqual([
		"https://example.invalid/a.png referer=undefined",
	]);

	await all.nth(1).getByRole("button", { name: "Open image", exact: true }).click();
	let box = lightbox(page);
	await expect(box.getByRole("status")).toHaveText("2 of 4");
	await expect(box.getByRole("img", { name: "a remote one" })).toBeVisible();
	await expect(box.getByRole("button", { name: "Download image" })).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
	for (let name of ["Copy image", "Download image"]) {
		await expect(all.nth(1).getByRole("button", { name })).toHaveCount(1);
	}
	await expect(all.nth(1).getByRole("link", { name: "Open image in a new tab" })).toHaveCount(1);
});

function dataPng(width: number, height: number, seed = 0): string {
	return `data:image/png;base64,${Buffer.from(png(width, height, seed)).toString("base64")}`;
}

function galleryOf(page: Page, index: number): Locator {
	return chat(page).locator("[data-chat-image-gallery]").nth(index);
}

test("images written side by side in a message are one compact gallery in the order written, and the words around them stay where they were", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let [wide, tall, square] = [dataPng(36, 24, 1), dataPng(24, 32, 2), dataPng(24, 24, 3)];
	await seed("# Written\n", {
		transcript: [{
			id: "written",
			author: { kind: "agent" },
			text: [
				`Here are the options. ![Wide](${wide}) ![Tall](${tall})`,
				`![Wide](${wide}) ![Square](${square}) That is all of them.`,
				"",
				`Then ![Alone](${square}) and ![Apart](${tall}) stay as they were.`,
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	let gallery = chat(page).locator("[data-chat-image-gallery]");
	let tiles = gallery.locator('[data-chat-image="tile"]');
	let singles = chat(page).locator('[data-chat-image="single"]');
	await expect(gallery).toHaveCount(1);
	await expect(tiles).toHaveCount(4);
	await expect(singles).toHaveCount(2);
	for (let figure of await chat(page).locator("[data-chat-image]").all()) {
		await expect(figure).toHaveAttribute("data-load", "shown");
	}
	for (let [index, name] of ["Wide", "Tall", "Wide", "Square"].entries()) {
		await expect(tiles.nth(index)).toHaveAttribute("aria-label", `Open image: ${name}`);
		let frame = (await tiles.nth(index).boundingBox())!;
		expect(frame.width / frame.height, `tile ${index + 1}`).toBeCloseTo(1, 1);
	}
	await expect(singles.locator(".chat-image-alt")).toHaveText(["Alone", "Apart"]);

	let box = (await gallery.boundingBox())!;
	let [first, second] = [(await tiles.nth(0).boundingBox())!, (await tiles.nth(1).boundingBox())!];
	expect(box.width).toBeLessThanOrEqual(448.5);
	expect(second.y).toBe(first.y);
	expect(first.width).toBeLessThan((await singles.nth(0).boundingBox())!.width);

	let text = await chat(page).locator("[data-chat-markdown]").innerText();
	let at = [
		"Here are the options.",
		"That is all of them.",
		"Then",
		"Alone",
		"Apart",
		"stay as they were.",
	].map(words => text.indexOf(words));
	expect(at.every(position => position >= 0), text).toBe(true);
	expect(at).toEqual([...at].sort((a, b) => a - b));
});

test("images in paragraphs of their own are one gallery, and the message's lightbox steps by mouse through them and the image written apart from them", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Blocks\n", {
		transcript: [
			{
				id: "blocks",
				author: { kind: "agent" },
				text: [
					`![The cap](${stored.cap})`,
					`![Write-back](${stored.back})`,
					`![A dot](${dataPng(30, 20, 1)})`,
					"Between the two.",
					`![Apart](${dataPng(20, 30, 2)})`,
				].join("\n\n"),
				ts: 1_700_000_000_000,
			},
			{
				id: "other",
				author: { kind: "agent" },
				text: `![In another message](${dataPng(24, 24, 3)})`,
				ts: 1_700_000_001_000,
			},
		],
	});
	await join("ana");

	let tiles = galleryOf(page, 0).locator('[data-chat-image="tile"]');
	await expect(chat(page).locator("[data-chat-image-gallery]")).toHaveCount(1);
	await expect(tiles).toHaveCount(3);
	for (let [index, name] of ["The cap", "Write-back", "A dot"].entries()) {
		await expect(tiles.nth(index)).toHaveAttribute("aria-label", `Open image: ${name}`);
	}
	await expect(chat(page).locator('[data-chat-image="single"] .chat-image-alt')).toHaveText([
		"Apart",
		"In another message",
	]);
	for (let figure of await chat(page).locator("[data-chat-image]").all()) {
		await expect(figure).toHaveAttribute("data-load", "shown");
	}

	await tiles.nth(1).click({ position: { x: 20, y: 20 } });
	let box = lightbox(page);
	await expect(box).toBeVisible();
	await expect(box.getByRole("img", { name: "Write-back" })).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("2 of 4");
	await box.getByRole("button", { name: "Next", exact: true }).click();
	await expect(box.getByRole("img", { name: "A dot" })).toBeVisible();
	await box.getByRole("button", { name: "Next", exact: true }).click();
	await expect(box.getByRole("img", { name: "Apart" })).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("4 of 4");
	await expect(box.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
	await box.getByRole("button", { name: "Previous", exact: true }).click();
	await box.getByRole("button", { name: "Previous", exact: true }).click();
	await box.getByRole("button", { name: "Previous", exact: true }).click();
	await expect(box.getByRole("img", { name: "The cap" })).toBeVisible();
	await expect(box.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
	await box.getByRole("button", { name: "Close", exact: true }).click();
	await expect(box).toHaveCount(0);

	let apart = chat(page).locator('[data-chat-image="single"]').nth(0);
	// It is drawn at its own 20 by 30, never larger, so it is pressed in its middle.
	await apart.locator("[data-chat-image-frame]").click();
	await expect(box.getByRole("status")).toHaveText("4 of 4");
	await box.getByRole("button", { name: "Previous", exact: true }).click();
	await expect(box.getByRole("img", { name: "A dot" })).toBeVisible();
	// Pressing the dark ground around the image closes it, as Slack's viewer does.
	await lightbox(page).click({ position: { x: 6, y: 300 } });
	await expect(box).toHaveCount(0);

	let other = chat(page).locator('[data-chat-image="single"]').nth(1);
	await other.locator("[data-chat-image-frame]").click({ position: { x: 20, y: 20 } });
	await expect(box.getByRole("img", { name: "In another message" })).toBeVisible();
	await expect(box.getByRole("status")).toHaveCount(0);
});

test("the lightbox of a Markdown gallery opens, steps, traps focus and gives it back by keyboard, however the images were written", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let [one, two] = [dataPng(30, 20, 1), dataPng(20, 30, 2)];
	await seed("# Keys\n", {
		transcript: [
			{
				id: "paragraph",
				author: { kind: "agent" },
				text: `![One](${one}) ![Two](${two})\n![One](${one})`,
				ts: 1_700_000_000_000,
			},
			{
				id: "blocks",
				author: { kind: "agent" },
				text: [`![Uno](${one})`, `![Dos](${two})`, `![Uno](${one})`].join("\n\n"),
				ts: 1_700_000_001_000,
			},
		],
	});
	await join("ana");

	await expect(chat(page).locator("[data-chat-image-gallery]")).toHaveCount(2);
	for (let [index, names] of [["One", "Two", "One"], ["Uno", "Dos", "Uno"]].entries()) {
		let tiles = galleryOf(page, index).locator('[data-chat-image="tile"]');
		await expect(tiles).toHaveCount(3);
		for (let [tileIndex, name] of names.entries()) {
			await expect(tiles.nth(tileIndex)).toHaveAttribute("aria-label", `Open image: ${name}`);
		}
		for (let tile of await tiles.all()) await expect(tile).toHaveAttribute("data-load", "shown");
		let opener = tiles.nth(1);
		await opener.focus();
		await page.keyboard.press("Enter");
		let box = lightbox(page);
		await expect(box).toBeVisible();
		await expect(box.getByRole("status")).toHaveText("2 of 3");
		await expect(box.getByRole("img", { name: names[1]! })).toBeVisible();

		await page.keyboard.press("ArrowRight");
		await expect(box.getByRole("status")).toHaveText("3 of 3");
		await expect(box.getByRole("img", { name: names[2]! })).toBeVisible();
		await page.keyboard.press("ArrowRight");
		await expect(box.getByRole("status")).toHaveText("3 of 3");
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("ArrowLeft");
		await expect(box.getByRole("status")).toHaveText("1 of 3");
		await expect(box.getByRole("img", { name: names[0]! })).toBeVisible();
		await page.keyboard.press("ArrowLeft");
		await expect(box.getByRole("status")).toHaveText("1 of 3");

		let inside = () =>
			page.evaluate(() => !!document.activeElement?.closest("[data-image-viewer]"));
		for (let step = 0; step < 7; step++) {
			await page.keyboard.press("Tab");
			await expect.poll(inside, { message: `${names[0]} Tab ${step}` }).toBe(true);
		}
		for (let step = 0; step < 7; step++) {
			await page.keyboard.press("Shift+Tab");
			await expect.poll(inside, { message: `${names[0]} Shift+Tab ${step}` }).toBe(true);
		}

		await page.keyboard.press("Escape");
		await expect(box).toHaveCount(0);
		await expect(opener).toBeFocused();
	}
});

test("on a phone a Markdown gallery stays inside the chat, and a tap opens the message's lightbox", async ({ baseURL, join, room, seed }) => {
	let stored = await store(baseURL, room);
	await seed("# Phone\n", {
		transcript: [{
			id: "phone",
			author: { kind: "agent" },
			text: `Two options:\n\n![The cap](${stored.cap}) ![Write-back](${stored.back})\n\n![A dot](${
				dataPng(30, 20, 1)
			})`,
			ts: 1_700_000_000_000,
		}],
	});
	let phone = await join("ana", PHONE);
	await openChat(phone);

	let tiles = galleryOf(phone, 0).locator('[data-chat-image="tile"]');
	await expect(chat(phone).locator("[data-chat-image-gallery]")).toHaveCount(1);
	await expect(tiles).toHaveCount(3);
	await expect(tiles.nth(2)).toHaveAttribute("data-load", "shown");
	for (let tile of await tiles.all()) {
		let box = (await tile.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(390);
	}
	expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await tiles.nth(1).tap({ position: { x: 20, y: 40 } });
	let box = lightbox(phone);
	await expect(box).toBeVisible();
	await expect(box.getByRole("status")).toHaveText("2 of 3");
	await box.getByRole("button", { name: "Next", exact: true }).tap();
	await expect(box.getByRole("img", { name: "A dot" })).toBeVisible();
	await box.getByRole("button", { name: "Close", exact: true }).tap();
	await expect(box).toHaveCount(0);
});

type Sent = { cookie: string | undefined; path: string; search: string; type: string };

function watch(page: Page, prefixes: string[]): { sent: Sent[]; settle: () => Promise<void> } {
	let sent: Sent[] = [];
	let pending: Promise<void>[] = [];
	page.on("request", request => {
		let { pathname, search } = new URL(request.url());
		if (!prefixes.some(prefix => pathname.startsWith(prefix))) return;
		pending.push(
			request.allHeaders().then(headers => {
				sent.push({
					cookie: headers["cookie"],
					path: pathname,
					search,
					type: request.resourceType(),
				});
			}),
		);
	});
	return { sent, settle: () => Promise.all(pending).then(() => undefined) };
}

test("an image on this site that is not an upload is drawn, read without the reader's session", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let { sent, settle } = watch(page, ["/icons/"]);
	await seed("# Local\n", {
		transcript: [{
			id: "local",
			author: { kind: "member", handle: "bo" },
			text: [
				"![the app icon](/icons/icon-192.png)",
				"",
				`![from the root](icons/icon-192.png) then ![a dot path](./icons/icon-192.png?size=big) and ![absolute](${baseURL}/icons/icon-192.png)`,
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");
	expect((await page.context().cookies()).some(cookie => cookie.name === "chopin_session")).toBe(
		true,
	);

	let all = figures(page);
	await expect(all).toHaveCount(4);
	for (let [index, alt] of ["the app icon", "from the root", "a dot path", "absolute"].entries()) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "shown");
		await expect(all.nth(index).locator("img")).toHaveAttribute("alt", alt);
		await expect(all.nth(index).getByText(alt, { exact: true })).toBeVisible();
		expect(
			await all.nth(index).locator("img").evaluate(async node => {
				let image = node as HTMLImageElement;
				let drawn = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
				return { drawn: [...drawn], src: image.src.split(":")[0], width: image.naturalWidth };
			}).then(({ drawn, src, width }) => ({
				same: Buffer.from(drawn).equals(APP_ICON),
				src,
				width,
			})),
			alt,
		).toEqual({ same: true, src: "blob", width: 192 });
	}

	await settle();
	expect(sent.map(item => item.path)).toEqual(Array(4).fill("/icons/icon-192.png"));
	for (let item of sent) {
		expect(item.type).toBe("fetch");
		expect(item.cookie).toBeUndefined();
	}

	await all.nth(0).hover();
	for (let name of ["Open image", "Copy image", "Download image"]) {
		await expect(all.nth(0).getByRole("button", { name, exact: true })).toHaveCount(1);
	}
	await expect(all.nth(0).getByRole("link", { name: "Open image in a new tab" })).toHaveCount(0);
	let [download] = await Promise.all([
		page.waitForEvent("download"),
		all.nth(0).getByRole("button", { name: "Download image" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("the-app-icon.png");
	await all.nth(0).getByRole("button", { name: "Copy image" }).click();
	await expect(all.nth(0).getByRole("button", { name: "Copied image" })).toBeVisible();

	await all.nth(2).getByRole("button", { name: "Open image", exact: true }).click();
	let box = lightbox(page);
	await expect(box.getByRole("status")).toHaveText("3 of 4");
	await expect(box.getByRole("img", { name: "a dot path" })).toBeVisible();
	await expect(box.getByRole("button", { name: "Download image" })).toBeVisible();
	await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("img", { name: "absolute" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
});

test("a raster image of any format is drawn, from this site or written into the message, and SVG written into it is not", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	for (let { bytes, extension, type } of RASTERS) {
		await page.route(
			`**/inline/raster.${extension}`,
			route => route.fulfill({ body: bytes, contentType: type }),
		);
	}
	let svg = "data:image/svg+xml;base64,"
		+ Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgRan = 1"><script>window.__svgRan = 1</script></svg>',
		).toString("base64");
	let { sent, settle } = watch(page, ["/inline/"]);
	await seed("# Rasters\n", {
		transcript: [{
			id: "rasters",
			author: { kind: "member", handle: "bo" },
			text: [
				...RASTERS.map(({ extension }) =>
					`![on this site, ${extension}](/inline/raster.${extension})`
				),
				...RASTERS.map(({ bytes, extension, type }) =>
					`![written, ${extension}](data:${type};base64,${bytes.toString("base64")})`
				),
				`![written, svg](${svg})`,
				// Words between them keep each its own image, rather than Slack's grid of four.
			].join("\n\nAnd:\n\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(7);
	for (let [index, { extension }] of RASTERS.entries()) {
		for (
			let [offset, scheme, label] of [[0, "blob", "on this site"], [3, "data", "written"]] as const
		) {
			let figure = all.nth(offset + index);
			await expect(figure).toHaveAttribute("data-load", "shown");
			await expect(figure.locator("img")).toHaveAttribute("alt", `${label}, ${extension}`);
			expect(
				await figure.locator("img").evaluate(node => ({
					scheme: (node as HTMLImageElement).src.split(":")[0],
					width: (node as HTMLImageElement).naturalWidth,
				})),
				`${label}, ${extension}`,
			).toEqual({ scheme, width: 18 });
		}
	}
	await expect(all.nth(6).getByText("Image can’t be shown")).toBeVisible();
	await expect(all.nth(6).getByText("written, svg", { exact: true })).toBeVisible();
	await expect(all.nth(6).locator("img")).toHaveCount(0);
	await settle();
	expect(sent.map(item => item.path).sort()).toEqual(
		RASTERS.map(({ extension }) => `/inline/raster.${extension}`).sort(),
	);
	for (let item of sent) expect(item.cookie, item.path).toBeUndefined();
	expect(await page.evaluate(() => (window as { __svgRan?: number }).__svgRan)).toBeUndefined();
});

const WRITTEN_TYPES = {
	avif: "image/avif",
	bmp: "image/bmp",
	gif: "image/gif",
	ico: "image/x-icon",
	jpg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
} as const;

function fixture(name: string): Buffer {
	return readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
}

function written(
	name: string,
	type: string = WRITTEN_TYPES[name.split(".").pop() as keyof typeof WRITTEN_TYPES],
): string {
	return `data:${type};base64,${fixture(name).toString("base64")}`;
}

async function holdDecodingOfWrittenImages(page: Page) {
	await page.addInitScript(() => {
		let held: HTMLImageElement[] = [];
		let open = false;
		document.addEventListener("load", event => {
			let image = event.target;
			if (open || !(image instanceof HTMLImageElement) || !image.src.startsWith("data:")) return;
			event.stopImmediatePropagation();
			held.push(image);
		}, true);
		let firstSeen = new Map<
			string,
			{ height: number; load: string | null; ratio: number; width: number }
		>();
		new MutationObserver(() => {
			for (let figure of document.querySelectorAll("[data-chat-image]")) {
				let key = figure.querySelector(".chat-image-alt")?.textContent ?? "";
				let frame = figure.querySelector("[data-chat-image-frame]");
				if (!frame || firstSeen.has(key)) continue;
				let box = frame.getBoundingClientRect();
				firstSeen.set(key, {
					height: box.height,
					load: figure.getAttribute("data-load"),
					ratio: box.width / box.height,
					width: box.width,
				});
			}
		}).observe(document, { childList: true, subtree: true });
		Object.assign(window, {
			__firstSeen: () => Object.fromEntries(firstSeen),
			__release: () => {
				open = true;
				for (let image of held.splice(0)) image.dispatchEvent(new Event("load"));
			},
		});
	});
	return {
		firstSeen: () =>
			page.evaluate(() =>
				(window as any).__firstSeen() as Record<
					string,
					{ height: number; load: string | null; ratio: number; width: number }
				>
			),
		release: () => page.evaluate(() => (window as any).__release()),
	};
}

async function naturalSize(figure: Locator) {
	return figure.locator("img").evaluate(image => ({
		height: (image as HTMLImageElement).naturalHeight,
		width: (image as HTMLImageElement).naturalWidth,
	}));
}

async function figureBox(figure: Locator) {
	let frame = (await figure.locator("[data-chat-image-frame]").boundingBox())!;
	return { ...(await layout(figure)), frame: { height: frame.height, width: frame.width } };
}

/** Slack's quiet box for an image whose shape is not known yet: 360 by 240 at most. */
const NEUTRAL_BOX = 240;

async function ownShape(figure: Locator, name: string) {
	let natural = await naturalSize(figure);
	let { frame } = await figureBox(figure);
	expect(
		Math.abs(frame.height - frame.width * natural.height / natural.width),
		`${name}: the box is within a pixel of the image's own shape`,
	).toBeLessThanOrEqual(1);
	expect(frame.width, name).toBeLessThanOrEqual(480.5);
	expect(frame.height, name).toBeLessThanOrEqual(448.5);
	expect(await figure.locator("img").boundingBox(), `${name}: the image fills the box`).toEqual(
		await figure.locator("[data-chat-image-frame]").boundingBox(),
	);
	let gap = await figure.locator("img").evaluate(node => {
		let image = node as HTMLImageElement;
		let scale = Math.min(
			image.clientWidth / image.naturalWidth,
			image.clientHeight / image.naturalHeight,
		);
		return {
			fit: getComputedStyle(image).objectFit,
			x: image.clientWidth - image.naturalWidth * scale,
			y: image.clientHeight - image.naturalHeight * scale,
		};
	});
	expect(gap.fit, name).toBe("contain");
	expect(Math.max(gap.x, gap.y), `${name}: nothing is left empty beside the image`)
		.toBeLessThanOrEqual(1);
}

function oneMessageEachLine(text: string): Chat.Entry[] {
	return text.split("\n").map((line, index): Chat.Entry => ({
		id: `written-${index}`,
		author: { kind: "member", handle: "bo" },
		text: line,
		ts: 1_700_000_000_000 + index * 1000,
	}));
}

test("an image written into a message holds the shape its own bytes give from the first paint, whatever its format and way up, so nothing moves when it is decoded", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let decoding = await holdDecodingOfWrittenImages(page);
	let percent = [...fixture("raster-18x6.png")].map(byte =>
		`%${byte.toString(16).padStart(2, "0")}`
	).join("");
	let cases: Array<{ name: string; src: string; ratio: number }> = [];
	for (let extension of Object.keys(WRITTEN_TYPES)) {
		cases.push(
			{ name: `${extension}, landscape`, src: written(`raster-18x6.${extension}`), ratio: 3 },
			{ name: `${extension}, portrait`, src: written(`raster-6x18.${extension}`), ratio: 1 / 3 },
		);
	}
	cases.push(
		{
			name: "jpg, turned by its EXIF orientation",
			src: written("raster-18x6-turned.jpg"),
			ratio: 1 / 3,
		},
		{ name: "png, turned by its eXIf chunk", src: written("raster-18x6-turned.png"), ratio: 1 / 3 },
		{ name: "avif, turned by its rotation", src: written("raster-18x6-turned.avif"), ratio: 1 / 3 },
		{ name: "ico, of two sizes", src: written("raster-18x6-two-sizes.ico"), ratio: 3 },
		{ name: "jpg named as a png", src: written("raster-18x6.jpg", "image/png"), ratio: 3 },
		{
			name: "jpg with two EXIF blocks, the second turning it",
			src: written("raster-18x6-two-exif.jpg"),
			ratio: 3,
		},
		{
			name: "jpg whose orientation is not a SHORT",
			src: written("raster-18x6-exif-long.jpg"),
			ratio: 3,
		},
		{
			name: "png whose orientation is not a SHORT",
			src: written("raster-18x6-exif-long.png"),
			ratio: 3,
		},
		{
			name: "png with a charset parameter",
			src: written("raster-18x6.png").replace("data:image/png;", "data:image/png;charset=utf-8;"),
			ratio: 3,
		},
		{ name: "png with percent escapes", src: `data:image/png,${percent}`, ratio: 3 },
	);
	await seed("# Written\n", {
		transcript: oneMessageEachLine(cases.map(({ name, src }) => `![${name}](${src})`).join("\n")),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(cases.length);
	for (let figure of await all.all()) await figure.scrollIntoViewIfNeeded();
	await expect.poll(() =>
		all.locator("img").evaluateAll(images =>
			images.filter(image => !(image as HTMLImageElement).naturalWidth).map(image =>
				(image as HTMLImageElement).alt
			)
		)
	).toEqual([]);
	for (let figure of await all.all()) await expect(figure).toHaveAttribute("data-load", "loading");
	await settled(all.last());

	let before = await Promise.all((await all.all()).map(figureBox));
	let firstSeen = await decoding.firstSeen();
	for (let [index, { name, ratio, src }] of cases.entries()) {
		let figure = all.nth(index);
		let natural = await naturalSize(figure);
		let frame = before[index]!.frame;
		expect(natural.width / natural.height, name).toBeCloseTo(ratio, 5);
		expect(Math.abs(frame.width / frame.height / ratio - 1), `${name} while it loads`).toBeLessThan(
			0.01,
		);
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(Math.abs(firstSeen[name]!.ratio / ratio - 1), `${name} at the first paint`).toBeLessThan(
			0.01,
		);
		await expect(figure.locator('[data-slot="image-preview-loading"]')).toBeVisible();
		await expect(figure.locator("img")).toHaveAttribute("src", src);
		await expect(figure.locator("img")).toHaveAttribute("alt", name);
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
	}

	await decoding.release();
	for (let figure of await all.all()) await expect(figure).toHaveAttribute("data-load", "shown");
	await settled(all.last());
	let after = await Promise.all((await all.all()).map(figureBox));
	expect(after).toEqual(before);
	for (let [index, { name, ratio }] of cases.entries()) {
		let natural = await naturalSize(all.nth(index));
		expect(natural.width / natural.height, name).toBeCloseTo(ratio, 5);
		expect(Math.abs(after[index]!.frame.width / after[index]!.frame.height / ratio - 1), name)
			.toBeLessThan(0.01);
	}
});

test("an image written into a message whose shape is not read from its bytes is a neutral loading box until it has loaded, then has its own shape, and is drawn or reported as before", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let decoding = await holdDecodingOfWrittenImages(page);
	let cases = [
		{ name: "not a PNG", src: "data:image/png;base64,AAAA", unsized: true, broken: true },
		{ name: "no payload", src: "data:image/png;base64,", unsized: true, broken: true },
		{ name: "cut short", src: "data:image/webp,RIFF", unsized: true, broken: true },
		{
			name: "icon of two shapes",
			src: written("raster-18x6-and-6x18.ico"),
			unsized: true,
			broken: false,
		},
		{
			name: "avif cropped by its clean aperture",
			src: written("raster-18x6-cropped.avif"),
			unsized: true,
			broken: false,
		},
		{
			name: "png that cannot be decoded",
			src: `data:image/png;base64,${
				Buffer.from(fixture("raster-18x6.png")).fill(0, 29, 33).toString("base64")
			}`,
			unsized: false,
			broken: true,
		},
		{
			name: "jpg whose EXIF density Chromium applies",
			src: written("raster-18x6-density.jpg"),
			unsized: true,
			broken: false,
		},
	];
	await seed("# Fallback\n", {
		transcript: oneMessageEachLine(cases.map(({ name, src }) => `![${name}](${src})`).join("\n")),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(cases.length);
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	for (let [index, { broken, name, src, unsized }] of cases.entries()) {
		let figure = all.nth(index);
		let ratio = firstSeen[name]!.ratio;
		expect(firstSeen[name]!.load, name).toBe("loading");
		if (unsized) {
			expect(firstSeen[name]!.height, `${name} at the first paint`).toBe(NEUTRAL_BOX);
			await expect(figure).not.toHaveAttribute("data-sized");
		} else {
			expect(Math.abs(ratio / 3 - 1), `${name} at the first paint`).toBeLessThan(0.01);
		}
		if (broken) {
			await expect(figure).toHaveAttribute("data-load", "broken");
			await expect(figure.getByText("Couldn’t load image")).toBeVisible();
			await expect(figure.getByRole("button")).toHaveCount(0);
		}
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		if (!broken) await expect(figure.locator("img")).toHaveAttribute("src", src);
	}
	let cut = await figureBox(
		all.nth(cases.findIndex(({ name }) => name === "png that cannot be decoded")),
	);
	expect(Math.abs(cut.frame.width / cut.frame.height / 3 - 1)).toBeLessThan(0.01);
	let valid = cases.flatMap(({ broken }, index) => broken ? [] : [all.nth(index)]);
	let before = [];
	for (let figure of valid) {
		await expect.poll(async () => (await naturalSize(figure)).width).toBeGreaterThan(0);
		await expect(figure).toHaveAttribute("data-load", "loading");
		let held = await figureBox(figure);
		expect(held.frame.height, "a neutral loading box while the browser has not told the page").toBe(
			NEUTRAL_BOX,
		);
		await expect(figure.locator('[data-slot="image-preview-loading"]')).toBeVisible();
		before.push(held);
	}
	await decoding.release();
	for (let [index, figure] of valid.entries()) {
		await expect(figure).toHaveAttribute("data-load", "shown");
		await expect(figure).toHaveAttribute("data-sized", "");
		await settled(figure);
		await ownShape(figure, cases.filter(({ broken }) => !broken)[index]!.name);
	}
});

const UNSIZED = [
	{ name: "far and wide", src: "https://example.invalid/unsized/raster-18x6.png" },
	{ name: "far and tall", src: "https://example.invalid/unsized/raster-6x18.png" },
	{ name: "here and wide", src: "/inline/unsized/raster-18x6.png" },
	{ name: "here and tall", src: "/inline/unsized/raster-6x18.png" },
];

async function holdUnsized(target: BrowserContext | Page, gate: Promise<void>): Promise<void> {
	for (let pattern of ["https://example.invalid/unsized/**", "**/inline/unsized/**"]) {
		await target.route(pattern, async route => {
			await gate;
			await route.fulfill({
				body: fixture(new URL(route.request().url()).pathname.split("/").pop()!),
				contentType: "image/png",
			});
		});
	}
}

test("an image whose shape is not known before it arrives, from another site or this one, is a neutral loading box at the first paint, and has its own shape, whole, once it has loaded", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let decoding = await holdDecodingOfWrittenImages(page);
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	await holdUnsized(page, gate);
	await seed("# Unsized\n", {
		transcript: oneMessageEachLine(UNSIZED.map(({ name, src }) => `![${name}](${src})`).join("\n")),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(UNSIZED.length);
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	for (let [index, { name }] of UNSIZED.entries()) {
		let figure = all.nth(index);
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(firstSeen[name]!.height, `${name} at the first paint`).toBe(NEUTRAL_BOX);
		// Slack's quiet box of 360 by 240, the same for every image whose shape is not known.
		expect(firstSeen[name]!.width, `${name} at the first paint`).toBe(360);
		await expect(figure).toHaveAttribute("data-load", "loading");
		await expect(figure).not.toHaveAttribute("data-sized");
		await expect(figure.locator('[data-slot="image-preview-loading"]')).toBeVisible();
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		let held = await figureBox(figure);
		expect(held.frame.height, name).toBe(NEUTRAL_BOX);
		expect(held.frame.width, name).toBe(360);
		await expect(figure.getByRole("button", { name: "Open image" })).toHaveCount(0);
	}

	release();
	for (let [index, { name }] of UNSIZED.entries()) {
		let figure = all.nth(index);
		await expect(figure).toHaveAttribute("data-load", "shown");
		await expect(figure).toHaveAttribute("data-sized", "");
		await expect(figure.locator('[data-slot="image-preview-loading"]')).toHaveCount(0);
		await expect(figure.locator("img")).toHaveCSS("visibility", "visible");
		await settled(figure);
		await ownShape(figure, name);
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
	}
	let wide = await naturalSize(all.nth(0));
	expect(wide.width / wide.height).toBe(3);
});

test("an image whose shape is not known before it arrives is a neutral loading box, then its own shape, on a phone, with nothing overflowing", async ({ baseURL, browser, room, seed }) => {
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	await seed("# Unsized\n", {
		transcript: oneMessageEachLine(UNSIZED.map(({ name, src }) => `![${name}](${src})`).join("\n")),
	});
	let phone = await openIsolatedRoom(
		browser,
		baseURL!,
		room,
		"ana",
		PHONE,
		context => holdUnsized(context, gate),
	);
	try {
		await openChat(phone.page);
		let all = figures(phone.page);
		await expect(all).toHaveCount(UNSIZED.length);
		await settled(all.last());
		for (let [index, { name }] of UNSIZED.entries()) {
			let figure = all.nth(index);
			await expect(figure).toHaveAttribute("data-load", "loading");
			let held = await figureBox(figure);
			expect(held.frame.height, name).toBe(NEUTRAL_BOX);
			expect(held.frame.width, name).toBeLessThanOrEqual(390);
			await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		}
		release();
		for (let [index, { name }] of UNSIZED.entries()) {
			let figure = all.nth(index);
			await expect(figure).toHaveAttribute("data-load", "shown");
			await settled(figure);
			await ownShape(figure, name);
			let box = (await figure.boundingBox())!;
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(390);
		}
		expect(await phone.page.evaluate(() => document.documentElement.scrollWidth))
			.toBeLessThanOrEqual(390);
	} finally {
		release();
		await phone.close();
	}
});

test("a data address whose parameters run long is drawn at its own shape from the first paint, and one that never reaches a comma is not drawn", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let decoding = await holdDecodingOfWrittenImages(page);
	let long = `data:image/png${";name=a.png".repeat(40)};base64,${
		fixture("raster-18x6.png").toString("base64")
	}`;
	let malformed = `data:image/png${" ;".repeat(20_000)}`;
	await seed("# Parameters\n", {
		transcript: oneMessageEachLine(
			[`![many parameters](${long})`, `![never a comma](<${malformed}>)`].join("\n"),
		),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(2);
	await expect(all.nth(1).getByText("Image can’t be shown")).toBeVisible();
	await expect(all.nth(1).locator(".chat-image-alt")).toHaveText("never a comma");
	let figure = all.nth(0);
	await expect(figure.locator("img")).toHaveAttribute("src", long);
	await expect.poll(async () => (await naturalSize(figure)).width).toBe(18);
	await expect(figure).toHaveAttribute("data-load", "loading");
	await settled(figure);
	let firstSeen = await decoding.firstSeen();
	expect(Math.abs(firstSeen["many parameters"]!.ratio / 3 - 1)).toBeLessThan(0.01);
	let before = await figureBox(figure);
	expect(Math.abs(before.frame.width / before.frame.height / 3 - 1)).toBeLessThan(0.01);
	await decoding.release();
	await expect(figure).toHaveAttribute("data-load", "shown");
	await settled(figure);
	expect(await figureBox(figure)).toEqual(before);
});

function base64Of(markup: string): string {
	return Buffer.from(markup).toString("base64");
}

test("a raster data address whose type Markdown has followed with a space or tab is drawn as Markdown encoded it, at its own shape from the first paint, and one a browser cannot decode or that is not a raster image is not", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let decoding = await holdDecodingOfWrittenImages(page);
	let base64 = fixture("raster-18x6.png").toString("base64");
	let drawn = [
		{
			name: "space before the parameter",
			written: `data:image/png ;base64,${base64}`,
			src: `data:image/png%20;base64,${base64}`,
		},
		{
			name: "tab before the parameter",
			written: `data:image/png\t;base64,${base64}`,
			src: `data:image/png%09;base64,${base64}`,
		},
		{
			name: "capitals and two spaces",
			written: `DATA:IMAGE/PNG  ;BASE64,${base64}`,
			src: `DATA:IMAGE/PNG%20%20;BASE64,${base64}`,
		},
	];
	let undecodable = [
		{ name: "space after the marker", written: `data:image/png;base64 ,${base64}` },
		{
			name: "marker before another parameter",
			written: `data:image/png;base64;charset=utf-8,${base64}`,
		},
	];
	let refused = [
		{
			name: "svg after a space",
			written: `data:image/svg+xml ;base64,${
				base64Of(
					'<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgRan = 1"><script>window.__svgRan = 1</script></svg>',
				)
			}`,
		},
		{
			name: "html after a space",
			written: `data:text/html ;base64,${base64Of("<script>window.__svgRan = 1</script>")}`,
		},
	];
	await seed("# Spaces\n", {
		transcript: oneMessageEachLine(
			[...drawn, ...undecodable, ...refused].map(({ name, written }) => `![${name}](<${written}>)`)
				.join("\n"),
		),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(drawn.length + undecodable.length + refused.length);
	for (let [index, { name }] of refused.entries()) {
		let figure = all.nth(drawn.length + undecodable.length + index);
		await expect(figure.getByText("Image can’t be shown")).toBeVisible();
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect(figure.locator("img")).toHaveCount(0);
	}
	for (let [index, { name, src }] of drawn.entries()) {
		let figure = all.nth(index);
		await expect(figure.locator("img")).toHaveAttribute("src", src);
		await expect(figure.locator("img")).toHaveAttribute("alt", name);
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect.poll(async () => (await naturalSize(figure)).width, name).toBe(18);
		await expect(figure).toHaveAttribute("data-load", "loading");
	}
	for (let [index, { name }] of undecodable.entries()) {
		let figure = all.nth(drawn.length + index);
		await expect(figure).toHaveAttribute("data-load", "broken");
		await expect(figure.getByText("Couldn’t load image")).toBeVisible();
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
	}
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	for (let { name } of drawn) {
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(Math.abs(firstSeen[name]!.ratio / 3 - 1), `${name} at the first paint`).toBeLessThan(
			0.01,
		);
	}
	for (let { name } of undecodable) {
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(firstSeen[name]!.height, `${name} at the first paint`).toBe(NEUTRAL_BOX);
	}
	let before = await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))));
	for (let [index, { frame }] of before.entries()) {
		expect(Math.abs(frame.width / frame.height / 3 - 1), `${drawn[index]!.name} while it loads`)
			.toBeLessThan(0.01);
	}

	await decoding.release();
	for (let index of drawn.keys()) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "shown");
	}
	await settled(all.last());
	expect(await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))))).toEqual(before);

	let figure = all.nth(0);
	await figure.hover();
	let [download] = await Promise.all([
		page.waitForEvent("download"),
		figure.getByRole("button", { name: "Download image" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("space-before-the-parameter.png");
	expect(readFileSync((await download.path())!).equals(fixture("raster-18x6.png"))).toBe(true);
	await figure.getByRole("button", { name: "Copy image" }).click();
	await expect(figure.getByRole("button", { name: "Copied image" })).toBeVisible();
	expect(
		await page.evaluate(async () => {
			let [item] = await navigator.clipboard.read();
			let blob = await item!.getType("image/png");
			return Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 4));
		}),
	).toEqual([0x89, 0x50, 0x4e, 0x47]);
	expect(await page.evaluate(() => (window as { __svgRan?: number }).__svgRan)).toBeUndefined();
});

test("a raster data address with white space before its type, or with no type, is drawn as Markdown made it, at its own shape from the first paint, and SVG or HTML written the same way is not", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let decoding = await holdDecodingOfWrittenImages(page);
	let png = fixture("raster-18x6.png");
	let jpg = fixture("raster-18x6.jpg");
	let pngBase64 = png.toString("base64");
	let jpgBase64 = jpg.toString("base64");
	let percent = [...png].map(byte => `%${byte.toString(16).padStart(2, "0")}`).join("");
	let drawn = [
		{
			name: "space before the type",
			written: `data: image/png;base64,${pngBase64}`,
			src: `data:%20image/png;base64,${pngBase64}`,
			file: "space-before-the-type.png",
			bytes: png,
		},
		{
			name: "tab before the type, space after",
			written: `data:\timage/png ;base64,${pngBase64}`,
			src: `data:%09image/png%20;base64,${pngBase64}`,
			file: "tab-before-the-type-space-after.png",
			bytes: png,
		},
		{
			name: "no type",
			written: `data:;base64,${pngBase64}`,
			src: `data:;base64,${pngBase64}`,
			file: "no-type.png",
			bytes: png,
		},
		{
			name: "no type, a charset",
			written: `data:;charset=utf-8;base64,${pngBase64}`,
			src: `data:;charset=utf-8;base64,${pngBase64}`,
			file: "no-type-a-charset.png",
			bytes: png,
		},
		{
			name: "a space for a type",
			written: `data: ;base64,${pngBase64}`,
			src: `data:%20;base64,${pngBase64}`,
			file: "a-space-for-a-type.png",
			bytes: png,
		},
		{
			name: "no type, percent-encoded bytes",
			written: `data:,${percent}`,
			src: `data:,${percent}`,
			file: "no-type-percent-encoded-bytes.png",
			bytes: png,
		},
		{
			name: "jpeg after a space",
			written: `data: image/jpeg;base64,${jpgBase64}`,
			src: `data:%20image/jpeg;base64,${jpgBase64}`,
			file: "jpeg-after-a-space.jpg",
			bytes: jpg,
		},
		{
			name: "jpeg with no type",
			written: `data:;base64,${jpgBase64}`,
			src: `data:;base64,${jpgBase64}`,
			file: "jpeg-with-no-type.jpg",
			bytes: jpg,
		},
	];
	let scripted =
		'<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgRan = 1"><script>window.__svgRan = 1</script></svg>';
	let script = "<script>window.__svgRan = 1</script>";
	let refused = [
		{ name: "svg after a space", written: `data: image/svg+xml;base64,${base64Of(scripted)}` },
		{ name: "svg with no type", written: `data:;base64,${base64Of(scripted)}` },
		{ name: "html with no type", written: `data:;base64,${base64Of(script)}` },
		{ name: "markup with no type", written: `data:,${encodeURIComponent(script)}` },
		{ name: "no type, bytes of no image", written: "data:;base64,AAAA" },
	];
	await seed("# Types\n", {
		transcript: oneMessageEachLine(
			[...drawn, ...refused].map(({ name, written }) => `![${name}](<${written}>)`).join("\n"),
		),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(drawn.length + refused.length);
	for (let [index, { name }] of refused.entries()) {
		let figure = all.nth(drawn.length + index);
		await expect(figure.getByText("Image can’t be shown")).toBeVisible();
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect(figure.locator("img")).toHaveCount(0);
	}
	for (let figure of await all.all()) await figure.scrollIntoViewIfNeeded();
	await expect.poll(() =>
		all.locator("img").evaluateAll(images =>
			images.filter(image => !(image as HTMLImageElement).naturalWidth).map(image =>
				(image as HTMLImageElement).alt
			)
		)
	).toEqual([]);
	for (let [index, { name, src }] of drawn.entries()) {
		let figure = all.nth(index);
		await expect(figure.locator("img")).toHaveAttribute("src", src);
		await expect(figure.locator("img")).toHaveAttribute("alt", name);
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect(figure).toHaveAttribute("data-load", "loading");
		expect(await naturalSize(figure), name).toEqual({ height: 6, width: 18 });
	}
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	let before = await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))));
	for (let [index, { name }] of drawn.entries()) {
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(Math.abs(firstSeen[name]!.ratio / 3 - 1), `${name} at the first paint`).toBeLessThan(
			0.01,
		);
		expect(
			Math.abs(before[index]!.frame.width / before[index]!.frame.height / 3 - 1),
			`${name} while it loads`,
		).toBeLessThan(0.01);
	}

	await decoding.release();
	for (let index of drawn.keys()) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "shown");
	}
	await settled(all.last());
	expect(await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))))).toEqual(before);

	for (let [index, { bytes, file, name }] of drawn.entries()) {
		let figure = all.nth(index);
		await figure.hover();
		let [download] = await Promise.all([
			page.waitForEvent("download"),
			figure.getByRole("button", { name: "Download image" }).click(),
		]);
		expect(download.suggestedFilename(), name).toBe(file);
		expect(readFileSync((await download.path())!).equals(bytes), name).toBe(true);
	}
	for (let index of [0, 2]) {
		let figure = all.nth(index);
		await figure.hover();
		await figure.getByRole("button", { name: "Copy image" }).click();
		await expect(figure.getByRole("button", { name: "Copied image" })).toBeVisible();
		expect(
			await page.evaluate(async () => {
				let [item] = await navigator.clipboard.read();
				let blob = await item!.getType("image/png");
				return Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 4));
			}),
		).toEqual([0x89, 0x50, 0x4e, 0x47]);
	}
	expect(await page.evaluate(() => (window as { __svgRan?: number }).__svgRan)).toBeUndefined();
});

test("a raster data address with no type is drawn as Markdown made it however much white space starts its base64, and SVG or HTML after the same white space is not", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: new URL(baseURL!).origin,
	});
	let decoding = await holdDecodingOfWrittenImages(page);
	let png = fixture("raster-18x6.png");
	let base64 = png.toString("base64");
	let spaced = (white: string, run: number, encoded: string) => ({
		written: `data:;base64,${white.repeat(run)}${base64}`,
		src: `data:;base64,${encoded.repeat(run)}${base64}`,
	});
	let drawn = [
		{ name: "no type, 90 spaces", ...spaced(" ", 90, "%20") },
		{ name: "no type, 300 spaces", ...spaced(" ", 300, "%20") },
		{ name: "no type, 300 tabs", ...spaced("\t", 300, "%09") },
		{ name: "no type, 5,000 spaces", ...spaced(" ", 5_000, "%20") },
		{
			name: "no type, a space between every four",
			written: `data:;base64,${" ".repeat(300)}${base64.replace(/(.{4})/g, "$1 ")}`,
			src: `data:;base64,${"%20".repeat(300)}${base64.replace(/(.{4})/g, "$1%20")}`,
		},
		{ name: "no type, 40,000 spaces", ...spaced(" ", 40_000, "%20") },
	];
	let scripted =
		'<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgRan = 1"><script>window.__svgRan = 1</script></svg>';
	let script = "<script>window.__svgRan = 1</script>";
	let refused = [
		{
			name: "svg after 300 spaces",
			written: `data:;base64,${" ".repeat(300)}${base64Of(scripted)}`,
		},
		{
			name: "html after 300 spaces",
			written: `data:;base64,${" ".repeat(300)}${base64Of(script)}`,
		},
		{ name: "only 300 spaces", written: `data:;base64,${" ".repeat(300)}` },
		{ name: "300 spaces, bytes of no image", written: `data:;base64,${" ".repeat(300)}AAAA` },
		{ name: "300 spaces, a cut signature", written: `data:;base64,${" ".repeat(300)}iVBORw0K` },
	];
	for (let { written } of [...drawn, ...refused]) {
		expect(Buffer.byteLength(written)).toBeLessThan(64 * 1024);
	}
	await seed("# Spaces\n", {
		transcript: oneMessageEachLine(
			[...drawn, ...refused].map(({ name, written }) => `![${name}](<${written}>)`).join("\n"),
		),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(drawn.length + refused.length);
	for (let [index, { name }] of refused.entries()) {
		let figure = all.nth(drawn.length + index);
		await expect(figure.getByText("Image can’t be shown")).toBeVisible();
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect(figure.locator("img")).toHaveCount(0);
	}
	for (let figure of await all.all()) await figure.scrollIntoViewIfNeeded();
	for (let [index, { name, src }] of drawn.entries()) {
		let figure = all.nth(index);
		await expect(figure.locator("img"), name).toHaveAttribute("src", src);
		await expect(figure.locator("img")).toHaveAttribute("alt", name);
		await expect(figure.locator(".chat-image-alt")).toHaveText(name);
		await expect(figure).toHaveAttribute("data-load", "loading");
		await expect.poll(async () => (await naturalSize(figure)).width, name).toBe(18);
	}
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	let before = await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))));
	for (let [index, { name }] of drawn.entries()) {
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(Math.abs(firstSeen[name]!.ratio / 3 - 1), `${name} at the first paint`).toBeLessThan(
			0.01,
		);
		expect(
			Math.abs(before[index]!.frame.width / before[index]!.frame.height / 3 - 1),
			`${name} while it loads`,
		).toBeLessThan(0.01);
	}

	await decoding.release();
	for (let index of drawn.keys()) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "shown");
	}
	await settled(all.last());
	expect(await Promise.all(drawn.map((_, index) => figureBox(all.nth(index))))).toEqual(before);

	for (let index of [0, drawn.length - 1]) {
		let figure = all.nth(index);
		await figure.hover();
		let [download] = await Promise.all([
			page.waitForEvent("download"),
			figure.getByRole("button", { name: "Download image" }).click(),
		]);
		expect(download.suggestedFilename(), drawn[index]!.name).toBe(
			`${drawn[index]!.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}.png`,
		);
		expect(readFileSync((await download.path())!).equals(png), drawn[index]!.name).toBe(true);
	}
	expect(await page.evaluate(() => (window as { __svgRan?: number }).__svgRan)).toBeUndefined();
});

test("a raster data address whose base64 starts with white space that Markdown made longer than 96 KiB is drawn at its own shape from the first paint", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let decoding = await holdDecodingOfWrittenImages(page);
	let base64 = fixture("raster-18x6.png").toString("base64");
	let cases = [
		{ name: "image/png, 40,000 spaces", head: "data:image/png;base64," },
	].map(({ head, name }) => ({
		name,
		written: `${head}${" ".repeat(40_000)}${base64}`,
		src: `${head}${"%20".repeat(40_000)}${base64}`,
	}));
	for (let { src, written } of cases) {
		expect(Buffer.byteLength(written)).toBeLessThan(64 * 1024);
		expect(src.length).toBeGreaterThan(96 * 1024);
	}
	await seed("# Long\n", {
		transcript: oneMessageEachLine(
			cases.map(({ name, written }) => `![${name}](<${written}>)`).join("\n"),
		),
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(cases.length);
	for (let [index, { name, src }] of cases.entries()) {
		let figure = all.nth(index);
		await expect(figure.locator("img"), name).toHaveAttribute("src", src);
		await expect(figure).toHaveAttribute("data-load", "loading");
		await expect.poll(async () => (await naturalSize(figure)).width, name).toBe(18);
	}
	await settled(all.last());
	let firstSeen = await decoding.firstSeen();
	let before = await Promise.all(cases.map((_, index) => figureBox(all.nth(index))));
	for (let [index, { name }] of cases.entries()) {
		expect(firstSeen[name]?.load, name).toBe("loading");
		expect(Math.abs(firstSeen[name]!.ratio / 3 - 1), `${name} at the first paint`).toBeLessThan(
			0.01,
		);
		expect(
			Math.abs(before[index]!.frame.width / before[index]!.frame.height / 3 - 1),
			`${name} while it loads`,
		).toBeLessThan(0.01);
	}
	await decoding.release();
	for (let index of cases.keys()) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "shown");
	}
	await settled(all.last());
	expect(await Promise.all(cases.map((_, index) => figureBox(all.nth(index))))).toEqual(before);
});

test("an address on this site that is not a raster image is never drawn or run, and is read without the reader's session", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let script =
		'<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgRan = 1"><script>window.__svgRan = 1</script></svg>';
	for (
		let [path, contentType] of [["/inline/active.svg", "image/svg+xml"], [
			"/inline/disguised.png",
			"image/png",
		]]
	) {
		await page.route(`**${path}`, route => route.fulfill({ body: script, contentType }));
	}
	await page.context().addCookies([{
		name: "chopin_oauth_state",
		url: baseURL!,
		value: "in-flight-sign-in",
	}]);
	let { sent, settle } = watch(page, ["/inline/", "/icons/favicon.svg", "/docs/", "/auth/"]);
	await seed("# Not images\n", {
		transcript: [{
			id: "not-images",
			author: { kind: "member", handle: "bo" },
			text: [
				"![an active svg](/inline/active.svg)",
				"![a disguised one](/inline/disguised.png)",
				"![the favicon](/icons/favicon.svg)",
				"![a page](docs/diagram.png)",
				"![sign in](/auth/github)",
				"![sign out](auth/logout)",
				// Words between them keep each its own image, rather than Slack's grid of four.
			].join("\n\nAnd:\n\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");
	let opened = page.url();

	let all = figures(page);
	await expect(all).toHaveCount(6);
	for (
		let [index, alt] of ["an active svg", "a disguised one", "the favicon", "a page"].entries()
	) {
		await expect(all.nth(index)).toHaveAttribute("data-load", "broken");
		await expect(all.nth(index).getByText("Couldn’t load image")).toBeVisible();
		await expect(all.nth(index).getByText(alt, { exact: true })).toBeVisible();
		await expect(all.nth(index).locator("img")).toHaveCount(0);
	}
	for (let [index, alt] of ["sign in", "sign out"].entries()) {
		await expect(all.nth(4 + index).getByText("Image can’t be shown")).toBeVisible();
		await expect(all.nth(4 + index).getByText(alt, { exact: true })).toBeVisible();
		await expect(all.nth(4 + index).locator("img")).toHaveCount(0);
	}
	await settle();
	expect(new Set(sent.map(item => item.path))).toEqual(
		new Set([
			"/inline/active.svg",
			"/inline/disguised.png",
			"/icons/favicon.svg",
			"/docs/diagram.png",
		]),
	);
	for (let item of sent) {
		expect(item.type, item.path).toBe("fetch");
		expect(item.cookie, item.path).toBeUndefined();
	}
	expect(await page.evaluate(() => (window as { __svgRan?: number }).__svgRan)).toBeUndefined();
	expect(
		(await page.context().cookies()).find(cookie => cookie.name === "chopin_oauth_state")?.value,
	).toBe("in-flight-sign-in");
	expect(page.url()).toBe(opened);
});

test("raw HTML in a message is never drawn or run, an image tag with a handler included", async ({ baseURL, join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let { sent, settle } = watch(page, ["/icons/"]);
	await seed("# Raw\n", {
		transcript: [{
			id: "raw",
			author: { kind: "member", handle: "bo" },
			text: [
				'<img src="/icons/icon-192.png" alt="raw" onerror="window.__raw = 1" onload="window.__raw = 1">',
				'<svg onload="window.__raw = 1"><script>window.__raw = 1</script></svg>',
				"<script>window.__raw = 1</script>",
				`<iframe src="${baseURL}/icons/favicon.svg"></iframe>`,
				"",
				"After the markup.",
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	await expect(page.getByText("After the markup.")).toBeVisible();
	await expect(figures(page)).toHaveCount(0);
	await expect(page.locator("[data-chat-markdown]").locator("img, script, iframe, svg[onload]"))
		.toHaveCount(0);
	await settle();
	expect(sent).toEqual([]);
	expect(await page.evaluate(() => (window as { __raw?: number }).__raw)).toBeUndefined();
});

test("an upload of another document is not drawn in this one, whatever its address says", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let other = crypto.randomUUID();
	await createChannel(port(baseURL), other);
	let theirs = await seedChannelImage(port(baseURL), other, WRITE_BACK, "image/png");
	let ours = await seedChannelImage(port(baseURL), room, CAP, "image/webp");
	let { sent, settle } = watch(page, ["/images/"]);
	await seed("# Mine\n", {
		transcript: [{
			id: "reach",
			author: { kind: "member", handle: "bo" },
			text:
				`![theirs](${theirs}?document=${other}) and ![theirs, unscoped](${theirs}) and ![ours](${ours})`,
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(3);
	await expect(all.nth(0)).toHaveAttribute("data-load", "broken");
	await expect(all.nth(1)).toHaveAttribute("data-load", "broken");
	await expect(all.nth(2)).toHaveAttribute("data-load", "shown");
	await settle();
	expect(new Set(sent.map(item => item.path))).toEqual(new Set([theirs, ours]));
	for (let item of sent) {
		expect(new URLSearchParams(item.search).get("document"), item.path).toBe(room);
		expect(item.cookie, item.path).toContain("chopin_session=");
	}
});

test("on a phone the actions are always there, nothing overflows, and the lightbox fits", async ({ baseURL, join, room, seed }) => {
	let stored = await store(baseURL, room);
	await seed("# Phone\n", {
		transcript: [
			...turn(three(stored)),
			{
				id: "solo",
				author: { kind: "agent" },
				text: "And on its own.",
				ts: 1_700_000_500_000,
				images: [three(stored)[0]!],
			},
		],
	});
	let phone = await join("ana", PHONE);
	await openChat(phone);

	let tiles = chat(phone).locator('[data-chat-image="tile"]');
	await expect(tiles).toHaveCount(3);
	await expect(tiles.nth(0)).toHaveAttribute("data-load", "shown");
	await expect(tiles.nth(0).locator('[data-slot="image-actions"]')).toHaveCount(0);
	await expect(
		chat(phone).locator('[data-chat-image="single"] [data-slot="image-actions"]'),
	).toBeVisible();
	for (let tile of await tiles.all()) {
		let box = (await tile.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(390);
	}
	expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await tiles.nth(0).tap({ position: { x: 20, y: 40 } });
	let box = lightbox(phone);
	await expect(box).toBeVisible();
	await settled(box);
	await expect(box.getByRole("button", { name: "Download image" })).toBeVisible();
	let dialogBox = (await box.boundingBox())!;
	expect(dialogBox.x).toBeGreaterThanOrEqual(0);
	expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(390);
	expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(844);
	for (let name of ["Previous", "Next", "Close"]) {
		let target = (await box.getByRole("button", { name, exact: true }).boundingBox())!;
		expect(target.width).toBeGreaterThanOrEqual(44);
		expect(target.height).toBeGreaterThanOrEqual(44);
	}
	await box.getByRole("button", { name: "Next", exact: true }).tap();
	await expect(box.getByRole("status")).toHaveText("2 of 3");
	await box.getByRole("button", { name: "Close", exact: true }).tap();
	await expect(box).toHaveCount(0);

	let solo = chat(phone).locator('[data-chat-image="single"]');
	await expect(solo).toHaveCount(1);
	let message = (await solo.locator("xpath=ancestor::div[contains(@class,'chat-message-body')]")
		.boundingBox())!;
	let width = (await solo.boundingBox())!.width;
	expect(width).toBeLessThanOrEqual(384.5);
	expect(width).toBeLessThanOrEqual(message.width + 0.5);
});

test("reduced motion leaves no animation on a loading image or the lightbox", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	let stored = await store(baseURL, room);
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	await page.route("**/images/**", async route => {
		await gate;
		await route.continue();
	});
	await seed("# Still\n", { transcript: turn([three(stored)[0]!]) });
	await join("ana");

	let figure = figures(page).first();
	await expect(figure.locator('[data-slot="image-preview-loading"]')).toBeVisible();
	await expect(figure.locator('[data-slot="image-preview-loading"] svg')).toHaveCSS(
		"animation-name",
		"none",
	);
	release();
	await expect(figure).toHaveAttribute("data-load", "shown");
	await expect(figure.locator("img")).toHaveCSS("transition-duration", "0s");
	await figure.hover();
	await figure.getByRole("button", { name: "Open image", exact: true }).click();
	await expect(lightbox(page)).toBeVisible();
	await expect(lightbox(page)).toHaveCSS("animation-name", "none");
});

test("the images in Chat, and the open lightbox, pass an accessibility check", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Checked\n", {
		transcript: [
			...turn(three(stored)),
			{
				id: "mine",
				author: { kind: "member", handle: "bo" },
				text: `Also ![my picture](${stored.cap}) and ![gone](${NEVER})`,
				ts: 1_700_000_300_000,
			},
		],
	});
	await join("ana");
	await expect(figures(page).nth(0)).toHaveAttribute("data-load", "shown");
	await expect(figures(page).nth(4)).toHaveAttribute("data-load", "broken");

	let found = await new AxeBuilder({ page }).include("[data-chat-scroll]").analyze();
	expect(
		found.violations.map(item => `${item.id}: ${item.nodes.map(node => node.target).join(" ")}`),
	)
		.toEqual([]);

	await figures(page).nth(1).click();
	await expect(lightbox(page)).toBeVisible();
	let open = await new AxeBuilder({ page }).include("[data-image-viewer]").analyze();
	expect(
		open.violations.map(item => `${item.id}: ${item.nodes.map(node => node.target).join(" ")}`),
	)
		.toEqual([]);
});

const REASONS = {
	empty: "Image couldn't be shown: its block has no base64 data or no type.",
	large:
		"Image couldn't be shown: it is 2.3 MiB, which did not fit in one agent connection message (2 MiB at most).",
	type:
		"Image couldn't be shown: its type image/svg+xml isn't one Chat shows (PNG, JPEG, WebP, GIF, AVIF, BMP or ICO).",
	base64: "Image couldn't be shown: its data isn't valid base64.",
	other: "Image couldn't be shown: its bytes are JPEG data, not PNG as its type says.",
	bytes: "Image couldn't be shown: its bytes aren't PNG data, as its type says.",
	header:
		"Image couldn't be shown: its PNG header can't be read, so the image is cut short or damaged.",
	store: "Image couldn't be shown: Chopin couldn't store it.",
};

function placed(message: Locator): Promise<string[]> {
	return message.locator("[data-chat-image-refused], [data-chat-image]").evaluateAll(elements =>
		elements.map(element =>
			element.hasAttribute("data-chat-image-refused")
				? element.textContent ?? ""
				: `${element.getAttribute("data-chat-image")} ${
					element.querySelector("img")?.getAttribute("alt") ?? ""
				}`
		)
	);
}

test("an image of a turn that was not shown is said so in the message, where it would have been, and every one is kept", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	let [cap, back, through] = three(stored);
	await seed("# Refused\n", {
		transcript: turn(three(stored), "Here is what I drew.", [
			{ before: 0, reason: REASONS.type },
			{ before: 1, reason: REASONS.bytes },
			{ before: 1, reason: REASONS.bytes },
			{ before: 3, reason: REASONS.store },
		]),
	});
	await join("ana");

	let message = chat(page).locator('[data-chat-message-id="drawn"]');
	await expect(message.locator("[data-chat-image]").first()).toHaveAttribute("data-load", "shown");
	await expect.poll(() => placed(message)).toEqual([
		REASONS.type,
		`tile ${cap.alt}`,
		REASONS.bytes,
		REASONS.bytes,
		`tile ${back.alt}`,
		`tile ${through.alt}`,
		REASONS.store,
	]);
	await expect(message.locator("[data-chat-image-gallery]")).toHaveCount(1);
	await expect(message.locator("[data-chat-image-gallery] [data-chat-image-refused]")).toHaveCount(
		4,
	);
	await expect(message.locator('[data-chat-image="single"]')).toHaveCount(0);
	for (let reason of [REASONS.type, REASONS.bytes, REASONS.store]) {
		await expect(message.getByText(reason, { exact: true }).first()).toBeVisible();
	}
	await expect(message.getByText(REASONS.bytes, { exact: true })).toHaveCount(2);
	await expect(message).toContainText("Here is what I drew.");

	await message.locator('[data-chat-image="tile"]').first().click();
	await expect(lightbox(page).getByRole("status")).toHaveText("1 of 3");
});

test("two images with a refusal between them are still one gallery in the order they came, and one lightbox", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	let [cap, back] = three(stored);
	await seed("# Between\n", {
		transcript: turn([cap!, back!], "Here is what I drew.", [{ before: 1, reason: REASONS.bytes }]),
	});
	await join("ana");

	let message = chat(page).locator('[data-chat-message-id="drawn"]');
	let tiles = message.locator('[data-chat-image="tile"]');
	await expect(tiles).toHaveCount(2);
	await expect(tiles.first()).toHaveAttribute("data-load", "shown");
	await expect(tiles.last()).toHaveAttribute("data-load", "shown");
	await expect.poll(() => placed(message)).toEqual([
		`tile ${cap!.alt}`,
		REASONS.bytes,
		`tile ${back!.alt}`,
	]);
	await expect(message.locator("[data-chat-image-gallery]")).toHaveCount(1);
	await expect(message.locator('[data-chat-image="single"]')).toHaveCount(0);
	let grids = await message.locator("[data-chat-image], [data-chat-image-refused]").evaluateAll(
		items => items.map(item => item.parentElement?.className),
	);
	expect(new Set(grids).size).toBe(1);
	let grid = (await message.locator('[data-slot="image-gallery"] > div').boundingBox())!;
	let line = (await message.locator("[data-chat-image-refused]").boundingBox())!;
	expect(line.width).toBeCloseTo(grid.width, 0);

	await tiles.first().click();
	let box = lightbox(page);
	await expect(box.getByRole("status")).toHaveText("1 of 2");
	await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("status")).toHaveText("2 of 2");
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
});

test("one image with refusals around it is a single image with each reason as a line where it came", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	let [cap] = three(stored);
	await seed("# One\n", {
		transcript: turn([cap!], "Here is what I drew.", [
			{ before: 0, reason: REASONS.empty },
			{ before: 1, reason: REASONS.base64 },
		]),
	});
	await join("ana");

	let message = chat(page).locator('[data-chat-message-id="drawn"]');
	await expect(message.locator('[data-chat-image="single"]')).toHaveAttribute("data-load", "shown");
	await expect.poll(() => placed(message)).toEqual([
		REASONS.empty,
		`single ${cap!.alt}`,
		REASONS.base64,
	]);
	await expect(message.locator("[data-chat-image-refused]")).toHaveCount(2);
	await expect(message.locator("[data-chat-image-gallery]")).toHaveCount(0);
});

test("a message with no image to show says why, for every reason a tool's image is refused", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let ts = 1_700_000_000_000;
	let reasons = Object.values(REASONS);
	await seed("# None\n", {
		transcript: reasons.map((reason, index) => ({
			id: `none-${index}`,
			author: { kind: "agent" as const },
			text: index % 2 ? "" : "I tried to draw it.",
			ts: ts + index * 1000,
			refusedImages: [{ before: 0, reason }],
		})),
	});
	await join("ana");

	for (let [index, reason] of reasons.entries()) {
		let message = chat(page).locator(`[data-chat-message-id="none-${index}"]`);
		await expect(message.getByText(reason, { exact: true })).toBeVisible();
		await expect(message.locator("[data-chat-image-refused]")).toHaveCount(1);
		await expect(message.locator("[data-chat-image]")).toHaveCount(0);
	}
	await expect(chat(page).locator("[data-chat-image]")).toHaveCount(0);
});

test("a stored Planner upload with an unreadable header shows its reason and accessible alt", async ({ join, page, seed }) => {
	let reason = `${REASONS.header} Alt: Floor plan of the ground floor`;
	await seed("# Damaged upload\n", {
		transcript: turn([], "Here is my upload.", [{ before: 0, reason }]),
	});
	await join("ana");
	let message = chat(page).locator('[data-chat-message-id="drawn"]');
	await expect(message.getByText(reason, { exact: true })).toBeVisible();
	await expect(message.getByRole("img", { name: reason, exact: true })).toBeVisible();
	await page.reload();
	await expect(message.getByRole("img", { name: reason, exact: true })).toBeVisible();
});

test("a refusal's reason is on the page whole on a phone, and nothing overflows", async ({ baseURL, join, room, seed }) => {
	let stored = await store(baseURL, room);
	await seed("# Phone\n", {
		transcript: turn(three(stored), "Here is what I drew.", [
			{ before: 1, reason: REASONS.type },
			{ before: 3, reason: REASONS.large },
		]),
	});
	let phone = await join("ana", PHONE);
	await openChat(phone);

	for (let reason of [REASONS.type, REASONS.large]) {
		let line = chat(phone).locator("[data-chat-image-refused]", { hasText: reason });
		await expect(line).toBeVisible();
		await expect(line).toHaveText(reason);
		let box = (await line.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(390);
		expect(
			await line.evaluate(element =>
				element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
			),
		).toBe(true);
	}
	expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("the reasons images were not shown pass an accessibility check", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Checked\n", {
		transcript: turn(three(stored), "Here is what I drew.", [
			{ before: 0, reason: REASONS.large },
			{ before: 2, reason: REASONS.header },
		]),
	});
	await join("ana");
	await expect(figures(page).first()).toHaveAttribute("data-load", "shown");
	await expect(page.locator("[data-chat-image-refused]")).toHaveCount(2);

	let found = await new AxeBuilder({ page }).include("[data-chat-scroll]").analyze();
	expect(
		found.violations.map(item => `${item.id}: ${item.nodes.map(node => node.target).join(" ")}`),
	)
		.toEqual([]);
});

test("an image that cannot be shown or loaded still gives its alt text to a screen reader, once, in a single image and in a tile", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let stored = await store(baseURL, room);
	await seed("# Named\n", {
		transcript: [
			{
				id: "singles",
				author: { kind: "member", handle: "bo" },
				text: [
					"Unsupported: ![Bar chart of weekly signups](ftp://example.invalid/a.png)",
					"",
					`Gone: ![Chart of monthly churn](${NEVER})`,
					"",
					`Fine: ![The cap](${stored.cap})`,
				].join("\n"),
				ts: 1_700_000_000_000,
			},
			{
				id: "tiles",
				author: { kind: "member", handle: "bo" },
				text:
					`![Tile that cannot be shown](ftp://example.invalid/b.png) ![Tile that is gone](${NEVER}) ![Tile that is fine](${stored.back})`,
				ts: 1_700_000_100_000,
			},
		],
	});
	await join("ana");

	let all = figures(page);
	await expect(all).toHaveCount(6);
	await expect(all.nth(1)).toHaveAttribute("data-load", "broken");
	await expect(all.nth(2)).toHaveAttribute("data-load", "shown");
	await expect(all.nth(4)).toHaveAttribute("data-load", "broken");
	await expect(all.nth(5)).toHaveAttribute("data-load", "shown");

	for (
		let name of [
			"Image can’t be shown: Bar chart of weekly signups",
			"Couldn’t load image: Chart of monthly churn",
			"The cap",
			"Image can’t be shown: Tile that cannot be shown",
			"Couldn’t load image: Tile that is gone",
		]
	) {
		await expect(chat(page).getByRole("img", { name, exact: true }), name).toHaveCount(1);
	}
	await expect(
		chat(page).getByRole("button", { name: "Open image: Tile that is fine", exact: true }),
	).toHaveCount(1);
	await expect(chat(page).getByRole("img", { name: /Bar chart of weekly signups/ })).toHaveCount(1);
	await expect(chat(page).getByRole("img", { name: /Tile that is gone/ })).toHaveCount(1);

	let found = await new AxeBuilder({ page }).include("[data-chat-scroll]").analyze();
	expect(
		found.violations.map(item => `${item.id}: ${item.nodes.map(node => node.target).join(" ")}`),
	)
		.toEqual([]);
});

const LONG_ALT =
	"A chart of weekly signups by plan, region and channel across the whole of last year, with each quarter's best week marked and the three outliers explained";
const LONG_CAPTION =
	"Signups doubled after the March launch and held through the summer, then fell back in the last two weeks of December when the campaign ended.";

function longTurns(stored: Stored): Chat.Entry[] {
	let ts = 1_700_000_000_000;
	return [
		...turn([
			{
				src: stored.cap,
				alt: LONG_ALT,
				caption: LONG_CAPTION,
				width: 1536,
				height: 1024,
				generated: true,
			},
			{ src: stored.back, alt: "Short", width: 960, height: 420, generated: true },
			{
				src: stored.through,
				alt: `${LONG_ALT}, second`,
				width: 960,
				height: 420,
				generated: true,
			},
		]),
		{
			id: "solo",
			author: { kind: "agent" },
			text: "On its own.",
			ts: ts + 2000,
			images: [{
				src: stored.cap,
				alt: `${LONG_ALT}, alone`,
				caption: LONG_CAPTION,
				width: 1536,
				height: 1024,
				generated: true,
			}],
		},
		{
			id: "unshown",
			author: { kind: "member", handle: "bo" },
			text: `Not shown: ![${LONG_ALT}, unshown](ftp://example.invalid/c.png)`,
			ts: ts + 3000,
		},
	];
}

async function readWhole(page: Page, width: number): Promise<void> {
	let all = figures(page);
	await expect(all).toHaveCount(5);
	await expect(all.nth(0)).toHaveAttribute("data-load", "shown");
	await expect(all.nth(3)).toHaveAttribute("data-load", "shown");
	let tiles = chat(page).locator('[data-chat-image="tile"]');
	for (let [index, alt] of [LONG_ALT, "Short", `${LONG_ALT}, second`].entries()) {
		await expect(tiles.nth(index)).toHaveAttribute("aria-label", `Open image: ${alt}`);
	}
	await expect(chat(page).locator(".chat-image-alt")).toHaveText([
		`${LONG_ALT}, alone`,
		`${LONG_ALT}, unshown`,
	]);
	await expect(chat(page).locator(".chat-image-text")).toHaveText([LONG_CAPTION]);

	let clipped = await chat(page).locator(".chat-image-alt, .chat-image-text").evaluateAll(
		elements =>
			elements.flatMap(element => {
				let range = document.createRange();
				range.selectNodeContents(element);
				let text = range.getBoundingClientRect();
				let box = element.getBoundingClientRect();
				let hidden = element.scrollHeight > element.clientHeight + 1
					|| text.bottom > box.bottom + 1 || text.right > box.right + 1 || text.left < box.left - 1;
				return hidden ? [element.textContent ?? ""] : [];
			}),
	);
	expect(clipped).toEqual([]);

	// The caption is centred under its picture's frame, and no wider than it.
	let captioned = chat(page).locator('[data-chat-image="single"]:has(.chat-image-text)');
	let [frame, caption] = await Promise.all([
		captioned.locator(".chat-image-stage").boundingBox(),
		captioned.locator(".chat-image-text").evaluate(node => {
			let range = document.createRange();
			range.selectNodeContents(node);
			let words = range.getBoundingClientRect();
			let { x, width } = node.getBoundingClientRect();
			return { box: { x, width }, middle: words.x + words.width / 2 };
		}),
	]);
	expect(caption.box.x).toBeGreaterThanOrEqual(frame!.x - 1);
	expect(caption.box.x + caption.box.width).toBeLessThanOrEqual(frame!.x + frame!.width + 1);
	expect(Math.abs(caption.middle - (frame!.x + frame!.width / 2))).toBeLessThan(2);

	let rem = await page.evaluate(() =>
		parseFloat(getComputedStyle(document.documentElement).fontSize)
	);
	let gallery = (await chat(page).locator("[data-chat-image-gallery]").boundingBox())!;
	// Slack's grid of three: one tall tile beside two squares, inside its 480px.
	for (let [index, tile] of (await tiles.all()).entries()) {
		let box = (await tile.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(gallery.x - 0.5);
		expect(box.x + box.width).toBeLessThanOrEqual(gallery.x + gallery.width + 0.5);
		expect(box.height).toBeLessThanOrEqual(30 * rem + 1);
		if (index > 0) expect(box.width / box.height).toBeCloseTo(1, 1);
	}
	for (let figure of await all.all()) {
		let box = (await figure.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(width);
	}
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
		width,
	);
}

test("the whole of an alt text and a caption is on the page, in a tile, a single image and one that is not shown", async ({ baseURL, join, page, room, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed("# Long\n", { transcript: longTurns(await store(baseURL, room)) });
	await join("ana");

	await readWhole(page, 1280);
});

test("on a phone the whole of an alt text and a caption is on the page, and nothing overflows", async ({ baseURL, join, room, seed }) => {
	await seed("# Long\n", { transcript: longTurns(await store(baseURL, room)) });
	let phone = await join("ana", PHONE);
	await openChat(phone);

	await readWhole(phone, 390);
});

/** Small pictures at three sizes, each with a short caption, a long one and none. */
const SMALL_SIZES = [36, 102, 158];
const SHORT_CAPTION = "A";
const LONG_CAPTION_SMALL = "The swatch at its own size, beside the two larger ones.";

function smallTurns(): Chat.Entry[] {
	let ts = 1_700_000_000_000;
	return SMALL_SIZES.flatMap((width, row) =>
		[SHORT_CAPTION, LONG_CAPTION_SMALL, undefined].map((caption, column) => ({
			id: `small-${width}-${column}`,
			author: { kind: "member" as const, handle: "bo" },
			text: `![Swatch ${width}](https://example.invalid/small/${width}-${column}.png${
				caption ? ` "${caption}"` : ""
			})`,
			ts: ts + (row * 3 + column) * 1000,
		}))
	);
}

/**
 * Every small picture in either direction: a caption's words centred under the frame within 2px;
 * each toolbar action, shown by focus, inside the message and the window, over neither the picture
 * nor its caption, and the element a pointer finds at its middle.
 */
async function smallPictures(
	page: Page,
	width: number,
	count = SMALL_SIZES.length * 3,
): Promise<void> {
	let all = figures(page);
	await expect(all).toHaveCount(count);
	for (let figure of await all.all()) await expect(figure).toHaveAttribute("data-load", "shown");
	for (let direction of ["ltr", "rtl"]) {
		for (let figure of await all.all()) {
			await figure.evaluate((element, direction) => {
				element.closest(".chat-message-body")!.setAttribute("dir", direction);
			}, direction);
			// A row far from the reader isn't laid out until it comes near.
			await figure.evaluate(element =>
				element.closest("[data-chat-entry]")!.scrollIntoView({
					block: "center",
					behavior: "instant",
				})
			);
			await expect(figure).toBeVisible();
			await figure.locator('[data-chat-image-action="open"]').focus();
			let actions = figure.locator('[data-slot="image-actions"] > :is(button, a)');
			await expect(actions).toHaveCount(4);
			for (let action of await actions.all()) {
				let place = await action.evaluate(element => {
					element.scrollIntoView({ block: "nearest", behavior: "instant" });
					let figure = element.closest(".chat-image")!;
					let rect = (node: Element | null) => node?.getBoundingClientRect().toJSON();
					let words = (node: Element | null) => {
						if (!node) return undefined;
						let range = document.createRange();
						range.selectNodeContents(node);
						return range.getBoundingClientRect().toJSON();
					};
					let box = element.getBoundingClientRect();
					let found = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
					return {
						box: box.toJSON(),
						frame: rect(figure.querySelector("[data-chat-image-frame]")),
						caption: words(figure.querySelector(".chat-image-text")),
						body: rect(figure.closest(".chat-message-body")),
						hit: !!found && element.contains(found),
					};
				});
				let { box, frame, caption, body, hit } = place;
				let apart = (other: { left: number; right: number; top: number; bottom: number }) =>
					box.right <= other.left || box.left >= other.right || box.bottom <= other.top
					|| box.top >= other.bottom;
				expect({ direction, ...place, hit }).toMatchObject({ hit: true });
				expect(box.left).toBeGreaterThanOrEqual(Math.max(0, body!.left - 1));
				expect(box.right).toBeLessThanOrEqual(Math.min(width, body!.right + 1));
				expect(apart(frame!)).toBe(true);
				if (caption) expect(apart(caption)).toBe(true);
			}
			let centred = await figure.evaluate(element => {
				let caption = element.querySelector(".chat-image-text");
				if (!caption) return undefined;
				let range = document.createRange();
				range.selectNodeContents(caption);
				let words = range.getBoundingClientRect();
				let frame = element.querySelector("[data-chat-image-frame]")!.getBoundingClientRect();
				return Math.abs(words.left + words.width / 2 - (frame.left + frame.width / 2));
			});
			if (centred !== undefined) expect(centred).toBeLessThan(2);
			await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		}
	}
}

/** A picture of the 36px image with a long caption and its toolbar shown, for a person to look at. */
async function shoot(page: Page, path: string): Promise<void> {
	let figure = figures(page).nth(1);
	await figure.evaluate(element =>
		element.closest("[data-chat-entry]")!.scrollIntoView({ block: "center", behavior: "instant" })
	);
	await figure.locator('[data-chat-image-action="open"]').focus();
	await page.screenshot({ path });
}

async function routeSmall(page: Page): Promise<void> {
	await page.route("https://example.invalid/small/**", route => {
		let width = Number(new URL(route.request().url()).pathname.split("/").at(-1)!.split("-")[0]);
		return route.fulfill({
			contentType: "image/png",
			headers: { "access-control-allow-origin": "*" },
			body: Buffer.from(png(width, 24)),
		});
	});
}

test(
	"a small picture's caption is centred under it, and its toolbar covers nothing and stays in the message, on a desktop",
	async ({ join, page, seed }, testInfo) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		await routeSmall(page);
		await seed("# Small\n", { transcript: smallTurns() });
		await join("ana");

		await smallPictures(page, 1280);
		await shoot(page, testInfo.outputPath("small-pictures-1280.png"));
	},
);

test(
	"a small picture's caption is centred under it, and its toolbar covers nothing and stays in the message, in a narrow window at twice the text size",
	async ({ join, page, seed }, testInfo) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await routeSmall(page);
		await seed("# Small\n", { transcript: smallTurns() });
		await join("ana");
		// A narrow window with a mouse shows Chat as a view of its own.
		let tab = page.getByRole("navigation", { name: "Workspace view" }).getByRole("button", {
			name: /^Chat/,
		});
		if (await tab.isVisible()) await tab.click();
		await expect(chat(page)).toBeVisible();
		// Large text, as a reader who needs it sets it.
		await page.evaluate(() => document.documentElement.style.setProperty("font-size", "200%"));

		await smallPictures(page, 390);
		await shoot(page, testInfo.outputPath("small-pictures-390.png"));
	},
);

test("a large picture squeezed into a narrow message keeps its caption centred and every toolbar action in reach, at 320px and twice the text size", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 320, height: 800 });
	await routeSmall(page);
	let ts = 1_700_000_000_000;
	await seed("# Large\n", {
		transcript: [LONG_CAPTION_SMALL, undefined].map((caption, index) => ({
			id: `large-${index}`,
			author: { kind: "member" as const, handle: "bo" },
			text: `![Swatch 400](https://example.invalid/small/400-${index}.png${
				caption ? ` "${caption}"` : ""
			})`,
			ts: ts + index * 1000,
		})),
	});
	await join("ana");
	// A narrow window with a mouse shows Chat as a view of its own.
	let tab = page.getByRole("navigation", { name: "Workspace view" }).getByRole("button", {
		name: /^Chat/,
	});
	if (await tab.isVisible()) await tab.click();
	await expect(chat(page)).toBeVisible();
	await page.evaluate(() => document.documentElement.style.setProperty("font-size", "200%"));

	await smallPictures(page, 320, 2);
});

test("a small picture's toolbar keeps to the message where its gap beside the picture grows with the text", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 478, height: 900 });
	await routeSmall(page);
	await seed("# Small\n", { transcript: smallTurns() });
	await join("ana");
	let tab = page.getByRole("navigation", { name: "Workspace view" }).getByRole("button", {
		name: /^Chat/,
	});
	if (await tab.isVisible()) await tab.click();
	await expect(chat(page)).toBeVisible();
	await page.evaluate(() => document.documentElement.style.setProperty("font-size", "200%"));
	// The 36px picture with no caption: its frame, its toolbar on one line, and its message.
	let bare = figures(page).nth(2);
	await expect(bare).toHaveAttribute("data-load", "shown");
	let { frame, toolbar, message } = await bare.evaluate(element => {
		let actions = element.querySelector('[data-slot="image-actions"]')!;
		let one = actions.firstElementChild!.getBoundingClientRect().width;
		let style = getComputedStyle(actions);
		return {
			frame: element.querySelector(".chat-image-frame")!.getBoundingClientRect().width,
			toolbar: one * actions.children.length + parseFloat(style.paddingInlineStart)
				+ parseFloat(style.paddingInlineEnd),
			message: element.getBoundingClientRect().width,
		};
	});
	// Narrow the window until the message fits the toolbar beside the frame with 12px between them:
	// room enough for an 8px gap, too little for the 16px the stylesheet draws at this text size.
	let width = Math.round(478 + frame + 12 + toolbar - message);
	await page.setViewportSize({ width, height: 900 });

	await smallPictures(page, width);
});
test("opening a long Chat measures no image, and a picture far up is placed when the reader reaches it", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await routeSmall(page);
	// Every read of an image frame's or toolbar's geometry by the page, from before it loads.
	await page.addInitScript(() => {
		let reads = { count: 0 };
		let loops: string[] = [];
		Object.assign(window, { imageGeometryReads: reads, resizeLoops: loops });
		// A placement made while sizes are being delivered would leave other sizes undelivered.
		addEventListener("error", (event: ErrorEvent) => {
			if (/ResizeObserver loop/.test(event.message)) loops.push(event.message);
		});
		let read = Element.prototype.getBoundingClientRect;
		Element.prototype.getBoundingClientRect = function(this: Element) {
			if (this.closest('.chat-image-frame, [data-slot="image-actions"]')) reads.count++;
			return read.call(this);
		};
	});
	let ts = 1_700_000_000_000;
	await seed("# Long\n", {
		transcript: Array.from({ length: 60 }, (_, index) => ({
			id: `long-${index}`,
			author: { kind: "member" as const, handle: "bo" },
			text:
				`![Swatch 36](https://example.invalid/small/36-${index}.png "Swatch ${index}, at its own size.")`,
			ts: ts + index * 1000,
		})),
	});
	await join("ana");
	let all = figures(page);
	await expect(all.last()).toHaveAttribute("data-load", "shown");
	await expect(all.last()).toHaveAttribute("data-toolbar", "row");
	expect(
		await page.evaluate(() =>
			(window as { imageGeometryReads?: { count: number } }).imageGeometryReads!.count
		),
	)
		.toBe(0);
	expect(await page.evaluate(() => (window as { resizeLoops?: string[] }).resizeLoops)).toEqual([]);

	// The first picture, far up and not yet laid out, is placed as the reader reaches it.
	let first = all.first();
	// Scrolled up the way a reader does, a wheel step at a time, until it is in view.
	let transcript = chat(page).locator("[data-chat-scroll]").first();
	let box = (await transcript.boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await expect.poll(async () => {
		await page.mouse.wheel(0, -2000);
		return first.evaluate(element => {
			let { top, bottom } = element.getBoundingClientRect();
			return top >= 0 && bottom <= innerHeight;
		});
	}, { timeout: 30_000 }).toBe(true);
	// It loads as it comes near (`loading="lazy"`), and is placed once its frame is drawn.
	await expect(first).toHaveAttribute("data-load", "shown", { timeout: 20_000 });
	await expect(first).toHaveAttribute("data-toolbar", "row");
	await first.locator('[data-chat-image-action="open"]').focus();
	let hit = await first.locator('[data-chat-image-action="open"]').evaluate(element => {
		let box = element.getBoundingClientRect();
		let found = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
		return !!found && element.contains(found);
	});
	expect(hit).toBe(true);
	expect(await page.evaluate(() => (window as { resizeLoops?: string[] }).resizeLoops)).toEqual([]);
});

test("a placeholder's caption is centred under it, in either direction", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await seed("# Gone\n", {
		transcript: turn([{
			src: NEVER,
			alt: "A chart",
			caption: "The chart that was here.",
			width: 36,
			height: 24,
		}]),
	});
	await join("ana");
	let figure = figures(page).first();
	await expect(figure).toHaveAttribute("data-load", "broken");
	for (let direction of ["ltr", "rtl"]) {
		let { frame, words } = await figure.evaluate((element, direction) => {
			element.closest(".chat-message-body")!.setAttribute("dir", direction);
			let range = document.createRange();
			range.selectNodeContents(element.querySelector(".chat-image-text")!);
			let words = range.getBoundingClientRect();
			let frame = element.querySelector(".chat-image-stage")!.getBoundingClientRect();
			return {
				frame: frame.left + frame.width / 2,
				words: words.left + words.width / 2,
			};
		}, direction);
		expect(Math.abs(words - frame)).toBeLessThan(2);
	}
});
test("images written as references and in line are one compact gallery in the order written, and a title is the caption under its tile and in the lightbox", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let [wide, tall, square] = [dataPng(36, 24, 1), dataPng(24, 32, 2), dataPng(24, 24, 3)];
	await seed("# References\n", {
		transcript: [{
			id: "references",
			author: { kind: "member", handle: "bo" },
			text: [
				`![One][a] ![Two][b] ![Three](${square} "Third title")`,
				"",
				`[a]: ${wide}`,
				`[b]: ${tall} "Second title"`,
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");

	let tiles = chat(page).locator('[data-chat-image-gallery] [data-chat-image="tile"]');
	await expect(chat(page).locator("[data-chat-image-gallery]")).toHaveCount(1);
	await expect(chat(page).locator('[data-chat-image="single"]')).toHaveCount(0);
	await expect(tiles).toHaveCount(3);
	for (let tile of await tiles.all()) await expect(tile).toHaveAttribute("data-load", "shown");
	for (let [index, name] of ["One", "Two", "Three"].entries()) {
		await expect(tiles.nth(index)).toHaveAttribute("aria-label", `Open image: ${name}`);
	}

	await tiles.nth(1).click();
	let box = lightbox(page);
	await expect(box.getByRole("status")).toHaveText("2 of 3");
	await expect(box.getByRole("img", { name: "Two", exact: true })).toBeVisible();
	await expect(box.getByText("Second title", { exact: true })).toBeVisible();
	await page.keyboard.press("ArrowRight");
	await expect(box.getByRole("status")).toHaveText("3 of 3");
	await expect(box.getByText("Third title", { exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(box).toHaveCount(0);
});

test("an image written inside a link is drawn where it was written among the link's words and outside every link, and its picture opens the lightbox rather than the link", async ({ join, page, seed }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	let [wide, tall, square] = [dataPng(36, 24, 1), dataPng(24, 32, 2), dataPng(24, 24, 3)];
	await seed("# Linked\n", {
		transcript: [{
			id: "linked",
			author: { kind: "member", handle: "bo" },
			text: [
				`Read [Before ![between](${wide}) after](https://example.com/t) now.`,
				"",
				`[**![nested](${tall})**](https://example.com/n)`,
				"",
				`[![reference linked](${square})][target]`,
				"",
				"[target]: https://example.com/r",
			].join("\n"),
			ts: 1_700_000_000_000,
		}],
	});
	await join("ana");
	let popups: string[] = [];
	page.context().on("page", opened => popups.push(opened.url()));

	let all = figures(page);
	await expect(all).toHaveCount(3);
	for (let figure of await all.all()) await expect(figure).toHaveAttribute("data-load", "shown");
	await expect(chat(page).locator("a:has([data-chat-image])")).toHaveCount(0);
	await expect(chat(page).locator("a button, a [data-chat-image-frame]")).toHaveCount(0);

	let before = chat(page).getByRole("link", { name: "Before", exact: true });
	let after = chat(page).getByRole("link", { name: "after", exact: true });
	await expect(before).toHaveAttribute("href", "https://example.com/t");
	await expect(after).toHaveAttribute("href", "https://example.com/t");
	let [first, between, last] = [
		(await before.boundingBox())!,
		(await all.nth(0).boundingBox())!,
		(await after.boundingBox())!,
	];
	expect(first.y + first.height).toBeLessThanOrEqual(between.y + 0.5);
	expect(between.y + between.height).toBeLessThanOrEqual(last.y + 0.5);
	await expect(chat(page).getByRole("link", { name: "nested", exact: true })).toHaveAttribute(
		"href",
		"https://example.com/n",
	);
	await expect(chat(page).getByRole("link", { name: "reference linked", exact: true }))
		.toHaveAttribute("href", "https://example.com/r");

	for (let [index, name] of ["between", "nested", "reference linked"].entries()) {
		await all.nth(index).locator("[data-chat-image-frame]").click();
		await expect(lightbox(page).getByRole("img", { name, exact: true }), name).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(lightbox(page)).toHaveCount(0);
	}
	expect(popups).toEqual([]);
});
