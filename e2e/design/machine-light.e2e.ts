import { expect } from "@playwright/test";
import { drawTheme, plate, test } from "./fixture";

import type { Locator, Page } from "@playwright/test";

/**
 * The light on the edge of what waits for the document's machine, as the machine-light plate draws
 * it with the production composer, OS chip, session strip and Build card: in the brand's petrol in
 * both themes, once round every pass of the scribble while motion is allowed, still under reduced
 * motion, never moving anything, and following the server's phase, out the moment the machine is
 * ready or anything fails.
 */
const lights = (page: Page) => plate(page, "machine-light").locator(".machine-light");
const sample = (page: Page, name: string) =>
	plate(page, "machine-light").locator(`[data-machine-light-sample="${name}"]`);
const live = (page: Page) => plate(page, "machine-light").locator("[data-machine-light-live]");

/** Presses the phase the specimen's server says next. */
async function say(page: Page, phase: string) {
	await live(page).getByRole("button", { name: phase, exact: true }).click();
}

/** What a colour expression computes to, by asking the browser, so a token is exact. */
async function resolve(page: Page, expression: string): Promise<string> {
	return page.evaluate(value => {
		let probe = document.createElement("i");
		probe.style.color = value;
		document.body.append(probe);
		let result = getComputedStyle(probe).color;
		probe.remove();
		return result;
	}, expression);
}

/** Each animation running on `within`, its pseudo-elements and everything in it. */
function running(within: Locator) {
	return within.evaluateAll(nodes =>
		nodes.flatMap(node =>
			node.getAnimations({ subtree: true }).map(animation => {
				let timing = animation.effect!.getComputedTiming();
				return {
					name: (animation as CSSAnimation).animationName,
					on: (animation.effect as KeyframeEffect).pseudoElement ?? "",
					duration: timing.duration,
					iterations: timing.iterations,
					pageTime: animation.startTime === 0,
				};
			})
		)
	);
}

/**
 * Records every value of `data-light` the live specimen's edge takes from now on, and whether a
 * light was drawn at all, so a test sees a ring that came and went between two of its reads. The
 * animations the edge runs as it turns `ready` are read there and then, so how fast the page
 * goes on afterwards can't hide them.
 */
async function watchLight(page: Page) {
	await live(page).evaluate(root => {
		let seen: string[] = [];
		let ready: string[] = [];
		Object.assign(window, { lightSeen: seen, readyAnimations: ready });
		let note = () => {
			let edge = root.querySelector(".machine-light");
			let value = edge ? edge.getAttribute("data-light")! : "none";
			if (value === "ready" && !seen.includes("ready")) {
				for (let animation of edge!.getAnimations({ subtree: true })) {
					ready.push((animation as CSSAnimation).animationName);
				}
			}
			seen.push(value);
		};
		new MutationObserver(note).observe(root, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["data-light"],
		});
	});
}

async function lightSeen(page: Page): Promise<string[]> {
	return page.evaluate(() => (window as unknown as { lightSeen: string[] }).lightSeen);
}

test("every machine on its way draws its light, with the words of where it stands beside it", async ({ page }) => {
	await plate(page, "machine-light").scrollIntoViewIfNeeded();
	for (
		let [name, light, words] of [
			["waiting", "waiting", "Waiting for a machine, 2nd in line"],
			["starting", "starting", "Every Linux machine is busy"],
			["connecting", "connecting", "Starting on a machine"],
		] as const
	) {
		let composer = sample(page, name);
		await expect(composer.locator(`.composer-surface > .machine-light[data-light="${light}"]`))
			.toHaveCount(1);
		await expect(composer.locator(".machine-light")).toHaveAttribute("aria-hidden", "true");
		await expect(composer.locator("[data-session-status]")).toContainText(words);
		// The OS chip's mark glows with it, and its name stays the OS's own.
		await expect(composer.getByRole("button", { name: "Runs on Linux", exact: true }))
			.toHaveAttribute("data-lit", "");
	}
	// A queued build's card takes the same light, names no OS, and says where it waits in words.
	let card = sample(page, "queued-build");
	await expect(card.locator(".build-card > .machine-light")).toHaveCount(1);
	await expect(card).toContainText("Queued");
	await expect(card).toContainText("Waiting for a machine, 2nd in line");
	await expect(card).not.toContainText(/Linux|Windows/);
	// Waiting in line is the dimmer light.
	expect(
		await lights(page).evaluateAll(edges => edges.map(edge => getComputedStyle(edge).opacity)),
	).toEqual(["0.6", "1", "1", "1"]);
});

for (let mode of ["light", "dark"] as const) {
	test(`the still light is Chopin's petrol, in ${mode}`, async ({ page }) => {
		await drawTheme(page, mode);
		let held = await resolve(page, "color-mix(in oklch, var(--color-brand) 70%, transparent)");
		let painted = await lights(page).evaluateAll(edges =>
			edges.map(edge => {
				let style = getComputedStyle(edge, "::before");
				return { color: style.backgroundColor, head: style.maskImage.includes("conic-gradient(") };
			})
		);
		// The whole edge, with no head.
		expect(painted).toEqual(Array(4).fill({ color: held, head: false }));
	});

	test.describe("with motion allowed", () => {
		test.use({ contextOptions: { reducedMotion: "no-preference" } });

		test(`the moving light's head is Chopin's petrol, in ${mode}`, async ({ page }) => {
			await drawTheme(page, mode);
			let brand = await resolve(page, "var(--color-brand)");
			let painted = await lights(page).evaluateAll(edges =>
				edges.map(edge => {
					let style = getComputedStyle(edge, "::before");
					return {
						color: style.backgroundColor,
						head: style.maskImage.startsWith("conic-gradient("),
					};
				})
			);
			expect(painted).toEqual(Array(4).fill({ color: brand, head: true }));
		});
	});
}

test("under reduced motion nothing runs round and the chip's wash holds still", async ({ page }) => {
	await plate(page, "machine-light").scrollIntoViewIfNeeded();
	expect(await running(lights(page))).toEqual([]);
	let chips = plate(page, "machine-light").locator(".composer-os-chip[data-lit] .composer-os-mark");
	await expect(chips).toHaveCount(3);
	expect(await running(chips)).toEqual([]);
	// The still light is drawn: a petrol edge, not nothing.
	for (
		let opacity of await lights(page).evaluateAll(edges =>
			edges.map(edge => Number(getComputedStyle(edge, "::after").opacity))
		)
	) {
		expect(opacity).toBeGreaterThan(0);
	}
});

test("under reduced motion the light goes out at once when the machine is ready, with no ring", async ({ page }) => {
	await live(page).scrollIntoViewIfNeeded();
	await say(page, "Starting");
	await expect(live(page).locator('.machine-light[data-light="starting"]')).toHaveCount(1);
	await watchLight(page);
	await say(page, "Ready");
	await expect(live(page).locator(".machine-light")).toHaveCount(0, { timeout: 100 });
	await page.waitForTimeout(800);
	expect(await lightSeen(page)).not.toContain("ready");
});

test.describe("with motion allowed", () => {
	test.use({ contextOptions: { reducedMotion: "no-preference" } });

	test("the light goes round once every 2.4 s on the page's clock, and the chip's wash breathes with it", async ({ page }) => {
		await plate(page, "machine-light").scrollIntoViewIfNeeded();
		let passes = (await running(lights(page))).filter(item => item.name === "machine-light-pass");
		// Both layers of each of the four lights, the light and its glow.
		expect(passes).toHaveLength(8);
		for (let pass of passes) {
			expect(pass).toMatchObject({ duration: 2400, iterations: Infinity, pageTime: true });
		}
		expect(passes.map(pass => pass.on).sort()).toEqual([
			...Array(4).fill("::after"),
			...Array(4).fill("::before"),
		]);
		let breaths = await running(
			plate(page, "machine-light").locator(".composer-os-chip[data-lit] .composer-os-mark"),
		);
		expect(
			breaths.map(({ name, duration, iterations, on }) => ({ name, duration, iterations, on })),
		)
			.toEqual(
				Array(3).fill({
					name: "composer-os-breathe",
					duration: 2400,
					iterations: Infinity,
					on: "::before",
				}),
			);
		// The queued glyph holds still beside the card's light: one motion on the card.
		expect(
			(await running(sample(page, "queued-build").locator(".build-card-spin"))).length,
		).toBe(0);
	});

	test("nothing in or around a lit composer or card moves while the light goes round", async ({ page }) => {
		await plate(page, "machine-light").scrollIntoViewIfNeeded();
		let watched = [
			sample(page, "starting").locator(".composer-surface"),
			sample(page, "starting").locator(".composer-row"),
			sample(page, "starting").locator(".composer-os-chip"),
			sample(page, "starting").locator("[data-session-status]"),
			sample(page, "queued-build").locator(".build-card"),
			sample(page, "queued-build").locator(".build-card-top"),
		];
		let handles = await Promise.all(watched.map(target => target.elementHandle()));
		let frames = await page.evaluate(async elements => {
			let seen = new Set<string>();
			let end = performance.now() + 2_600;
			while (performance.now() < end) {
				seen.add(JSON.stringify(elements.map(element => {
					let rect = element!.getBoundingClientRect();
					return [rect.x, rect.y, rect.width, rect.height];
				})));
				await new Promise(resolve => requestAnimationFrame(resolve));
			}
			return seen.size;
		}, handles);
		expect(frames).toBe(1);
	});

	test("the composer is laid out the same with the light as without it", async ({ page }) => {
		await live(page).scrollIntoViewIfNeeded();
		let parts = [".composer-surface", ".composer-row", ".composer-os-chip", ".composer-field"];
		let boxes = () =>
			Promise.all(parts.map(part => live(page).locator(part).first().boundingBox()));
		// With the same strip drawn either way, so only the light differs: Couldn't start has none.
		await say(page, "Starting");
		await expect(live(page).locator(".machine-light")).toHaveCount(1);
		let lit = await boxes();
		await say(page, "No work");
		await expect(live(page).locator(".machine-light")).toHaveCount(0);
		let dark = await boxes();
		// The strip above moves the box down by its height; the box itself and what is in it keep their size.
		for (let [index, box] of lit.entries()) {
			expect(box!.width, parts[index]).toBe(dark[index]!.width);
			expect(box!.height, parts[index]).toBe(dark[index]!.height);
			expect(box!.x, parts[index]).toBe(dark[index]!.x);
		}
	});

	test("the light follows the server's phase and closes into one ring when the machine is ready", async ({ page }) => {
		await live(page).scrollIntoViewIfNeeded();
		let edge = live(page).locator(".machine-light");
		await expect(edge).toHaveCount(0);
		for (
			let [phase, light] of [
				["Waiting", "waiting"],
				["Starting", "starting"],
				["Connecting", "connecting"],
			] as const
		) {
			await say(page, phase);
			await expect(edge).toHaveAttribute("data-light", light);
			await expect(live(page).locator("[data-session-status]")).toBeVisible();
		}
		await watchLight(page);
		await say(page, "Ready");
		// The ring settles once, the chip stops glowing at once, and the edge is gone within its fade.
		await expect(live(page).locator(".composer-os-chip")).not.toHaveAttribute("data-lit", "");
		await expect(edge).toHaveCount(0, { timeout: 2_000 });
		expect(await lightSeen(page)).toEqual(["ready", "none"]);
		// As it turned ready: the ring's fade on the light and on its glow, and no pass round the edge.
		let ready = await page.evaluate(() =>
			(window as unknown as { readyAnimations: string[] }).readyAnimations
		);
		expect(ready.filter(name => name === "machine-light-ready")).toHaveLength(2);
		expect(ready).not.toContain("machine-light-pass");
	});

	test("the light goes out at once when the room loses its connection, with no ring, though the strip stays", async ({ page }) => {
		await live(page).scrollIntoViewIfNeeded();
		await say(page, "Connecting");
		await expect(live(page).locator('.machine-light[data-light="connecting"]')).toHaveCount(1);
		await watchLight(page);
		await say(page, "Connection lost");
		await expect(live(page).locator(".machine-light")).toHaveCount(0, { timeout: 100 });
		await expect(live(page).locator("[data-session-status]")).toContainText(
			"Starting on a machine",
		);
		await page.waitForTimeout(800);
		expect(await lightSeen(page)).toEqual(["none"]);
	});

	test("a machine starting that the person didn't ask for from this page draws no light", async ({ page }) => {
		await live(page).scrollIntoViewIfNeeded();
		await watchLight(page);
		await say(page, "Not asked here");
		await expect(live(page).locator("[data-session-status]")).toContainText(
			"Every Linux machine is busy",
		);
		await page.waitForTimeout(800);
		await expect(live(page).locator(".machine-light")).toHaveCount(0);
		// The strip changing is all that moved: no light was drawn, not even for a moment.
		expect((await lightSeen(page)).filter(value => value !== "none")).toEqual([]);
	});

	test("the light goes out at once when the session can't start, with no ring", async ({ page }) => {
		await live(page).scrollIntoViewIfNeeded();
		await say(page, "Connecting");
		await expect(live(page).locator('.machine-light[data-light="connecting"]')).toHaveCount(1);
		await watchLight(page);
		await say(page, "Couldn't start");
		await expect(live(page).locator(".machine-light")).toHaveCount(0, { timeout: 100 });
		await expect(live(page).locator('[data-session-status][data-tone="danger"]')).toBeVisible();
		await page.waitForTimeout(800);
		expect(await lightSeen(page)).toEqual(["none"]);
	});
});
