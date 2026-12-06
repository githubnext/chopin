import { authenticate, content, edit, expect, openIsolatedRoom, ready, test } from "./room";
import { chatInput, expectChatValue } from "./chat-input";
import { expectInsideViewport, expectNoHorizontalOverflow, RESPONSIVE_SOURCE } from "./responsive";
import { installVisualViewport, setVisualViewport } from "./visual-viewport";
import { pauseClockNow } from "./page-clock";

import type { Browser, Locator, Page } from "@playwright/test";

async function emulatedVisualViewportPage(
	browser: Browser,
	baseURL: string,
	room: string,
): Promise<{ close: () => Promise<void>; page: Page }> {
	return openIsolatedRoom(browser, baseURL, room, "ana", {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	}, context =>
		installVisualViewport(context, {
			height: 844,
			offsetLeft: 0,
			offsetTop: 0,
			pageLeft: 0,
			pageTop: 0,
			scale: 1,
			width: 390,
		}));
}

/** A touch phone: full-bleed panes between a top bar and a bottom tab bar. */
async function expectPhoneWorkspaceChrome(page: Page): Promise<void> {
	let header = page.getByRole("banner");
	let nav = page.getByRole("navigation", { name: "Workspace view" });
	let frame = page.locator(".workspace-frame");
	let projects = header.getByRole("button", { name: "Documents", exact: true });
	let document = header.getByRole("button", { name: /^Actions for / });
	let destinations = nav.getByRole("button");

	await expect(header.getByRole("button", { name: /chat pane/ })).toHaveCount(0);
	await expect(page.getByRole("group", { name: "Document view" })).toHaveCount(0);
	await expect(page.getByRole("separator", { name: "Resize chat" })).toHaveCount(0);
	await expect(destinations).toHaveCount(4);
	await expect(destinations.nth(0)).toHaveAccessibleName(/^Chat/);
	await expect(destinations.nth(1)).toHaveAccessibleName("Document");
	await expect(destinations.nth(2)).toHaveAccessibleName(/^Decisions/);
	await expect(destinations.nth(3)).toHaveAccessibleName("Build");

	await expectInsideViewport(header);
	await expectInsideViewport(projects);
	await expectInsideViewport(document);
	await expectInsideViewport(nav);
	let surface = await frame.evaluate(element => {
		let style = getComputedStyle(element);
		let bounds = element.getBoundingClientRect();
		return {
			left: bounds.left,
			overflow: style.overflow,
			radius: style.borderRadius,
			right: innerWidth - bounds.right,
			shadow: style.boxShadow,
		};
	});
	expect(surface.left).toBe(0);
	expect(surface.right).toBe(0);
	expect(surface.radius).toBe("0px");
	expect(surface.overflow).toBe("hidden");
	let [navBox, frameBox] = await Promise.all([nav.boundingBox(), frame.boundingBox()]);
	// The tab bar floats over the bottom of the panes, in the thumb zone.
	expect(navBox!.y + navBox!.height).toBeLessThanOrEqual(frameBox!.y + frameBox!.height);
	expect(navBox!.y).toBeGreaterThan(frameBox!.y + frameBox!.height / 2);

	let heights = await destinations.evaluateAll(buttons =>
		buttons.map(button => button.getBoundingClientRect().height)
	);
	expect(heights.every(height => height >= 44)).toBe(true);
	await expectNoHorizontalOverflow(page);
}

function chatPane(page: Page) {
	return page.getByRole("complementary", { includeHidden: true, name: "Chat" });
}

test("viewport containment rejects absent and invisible targets", async ({ page }) => {
	await page.setContent(`
		<button hidden id="hidden" type="button">Hidden target</button>
		<button id="empty" style="border: 0; height: 0; padding: 0; width: 0" type="button"></button>
	`);
	for (let selector of ["#missing", "#hidden", "#empty"]) {
		await expect(expectInsideViewport(page.locator(selector))).rejects.toThrow();
	}
});

test("a representative compact phone exposes one mounted destination at a time", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { hasTouch: true, viewport: { width: 390, height: 844 } });
	let nav = page.getByRole("navigation", { name: "Workspace view" });
	await expectPhoneWorkspaceChrome(page);
	let projects = page.getByRole("button", { name: "Documents", exact: true });
	await projects.click();
	let drawer = page.getByRole("dialog", { name: "Documents" });
	await expect(drawer).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(projects).toBeFocused();
	await expect(nav.getByRole("button", { name: "Document" })).toBeVisible();
	await nav.getByRole("button", { name: /Chat/ }).click();
	await expect(chatPane(page)).toBeVisible();
	await expect(page.locator('[aria-label="editable markdown"]')).toBeHidden();
	await expect(page.locator("main")).toHaveAttribute("inert", "");
	await nav.getByRole("button", { name: /^Decisions/ }).click();
	await expect(page.locator('[data-document-view="decisions"]')).toBeVisible();
	await expect(chatPane(page)).toBeHidden();
	await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeFocused();
	// Build stays off until the plan is built; implementation-launcher covers it on a phone.
	await expect(nav.getByRole("button", { name: "Build", exact: true })).toBeDisabled();
	await expect(page.getByRole("dialog", { name: "Implementation", exact: true })).toHaveCount(0);
	await nav.getByRole("button", { name: "Document", exact: true }).click();
	await expect(content(page)).toBeVisible();
	await edit(page);
	await expectNoHorizontalOverflow(page);
});

test(
	"the 700px frame boundary preserves mounted panes, drafts, and keyboard controls",
	async ({ join, seed }) => {
		await seed(RESPONSIVE_SOURCE);
		let page = await join("ana", { viewport: { width: 900, height: 850 } });
		let editor = content(page);
		let chat = chatPane(page);
		let draft = chatInput(chat);
		await draft.fill("An unfinished thought across layouts");
		await page.evaluate(() => {
			let saved = window as typeof window & {
				__workspaceEditor?: Element | null;
				__workspaceChat?: Element | null;
			};
			saved.__workspaceEditor = document.querySelector('[aria-label="editable markdown"]');
			saved.__workspaceChat = document.querySelector(".workspace-chat-panel");
		});

		let fromCompactChat = false;
		for (let width of [724, 723, 724]) {
			await page.setViewportSize({ width, height: 850 });
			let split = width >= 724;
			await expect(page.locator("[data-workspace-mode]")).toHaveAttribute(
				"data-workspace-mode",
				split ? "split" : "compact",
			);
			if (split) {
				await expect(chat).toBeVisible();
				await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
				await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
				let views = page.getByRole("group", { name: "Document view" });
				await expect(views).toBeVisible();
				if (width === 724 && fromCompactChat) {
					await page.getByRole("button", { name: "Expand document" }).click();
					await expect(chat).toBeHidden();
					let showChat = page.getByRole("button", { name: "Show chat" });
					await expect(showChat).toBeFocused();
					await showChat.click();
					await expect(chat).toBeVisible();
					await expect(page.getByRole("heading", { name: "Chat", exact: true })).toBeFocused();
					fromCompactChat = false;
				}
				if (width === 724) {
					let decisions = views.getByRole("button", { name: /^Decisions/ });
					let documentButton = views.getByRole("button", { name: "Document" });
					await documentButton.focus();
					await documentButton.press("Tab");
					await expect(decisions).toBeFocused();
					await expectInsideViewport(decisions);
					let toolbarBounds = (await page.locator("[data-document-toolbar]").boundingBox())!;
					let decisionBounds = (await decisions.boundingBox())!;
					expect(decisionBounds.x).toBeGreaterThanOrEqual(toolbarBounds.x);
					expect(decisionBounds.x + decisionBounds.width)
						.toBeLessThanOrEqual(toolbarBounds.x + toolbarBounds.width);
					await decisions.press("Enter");
					await expect(page.locator('[data-document-view="decisions"]')).toBeVisible();
					await documentButton.focus();
					await expectInsideViewport(documentButton);
					await documentButton.press("Enter");
					await expect(editor).toBeEditable();
				}
			} else {
				let nav = page.getByRole("navigation", { name: "Workspace view" });
				await expect(nav).toBeVisible();
				await expect(page.getByRole("separator", { name: "Resize chat" })).toHaveCount(0);
				await nav.getByRole("button", { name: /^Chat/ }).click();
				await expect(chat).toBeVisible();
				await expectChatValue(draft, "An unfinished thought across layouts");
				await nav.getByRole("button", { name: "Document" }).click();
				await expect(editor).toBeEditable();
				if (width === 723) {
					await nav.getByRole("button", { name: /^Chat/ }).click();
					fromCompactChat = true;
				}
			}
			expect(
				await page.evaluate(() => {
					let saved = window as typeof window & {
						__workspaceEditor?: Element | null;
						__workspaceChat?: Element | null;
					};
					return saved.__workspaceEditor
							=== document.querySelector('[aria-label="editable markdown"]')
						&& saved.__workspaceChat === document.querySelector(".workspace-chat-panel");
				}),
			).toBe(true);
			await expectChatValue(draft, "An unfinished thought across layouts");
			await expectNoHorizontalOverflow(page);
		}

		await page.setViewportSize({ width: 900, height: 850 });
		let handle = page.getByRole("separator", { name: "Resize chat" });
		await expect.poll(async () => {
			let frame = await page.locator(".workspace-frame").boundingBox();
			return Number(await handle.getAttribute("aria-valuemax")) - (frame!.width - 450);
		}).toBeCloseTo(0, 0);
		let preferredWidth = Number(await handle.getAttribute("aria-valuemax"));
		await handle.press("End");
		await expect.poll(async () => (await chat.boundingBox())!.width)
			.toBeCloseTo(preferredWidth, 0);
		await page.setViewportSize({ width: 724, height: 850 });
		let main = page.locator(".workspace-frame main");
		await expect.poll(async () => (await main.boundingBox())!.width).toBeGreaterThan(0);
		let views = page.getByRole("group", { name: "Document view" });
		let documentButton = views.getByRole("button", { name: "Document" });
		let decisions = views.getByRole("button", { name: /^Decisions/ });
		await documentButton.focus();
		await documentButton.press("Tab");
		await expect(decisions).toBeFocused();
		await expectInsideViewport(decisions);
		let toolbarBounds = (await page.locator("[data-document-toolbar]").boundingBox())!;
		let decisionBounds = (await decisions.boundingBox())!;
		expect(decisionBounds.x).toBeGreaterThanOrEqual(toolbarBounds.x);
		expect(decisionBounds.x + decisionBounds.width)
			.toBeLessThanOrEqual(toolbarBounds.x + toolbarBounds.width);
		await page.setViewportSize({ width: 900, height: 850 });
		await expect.poll(async () => (await chat.boundingBox())!.width).toBeCloseTo(preferredWidth, 0);
		await expect.poll(() => page.evaluate(() => localStorage.getItem("chopin:pane:chat")))
			.toBe(String(preferredWidth));
	},
);

/**
 * Watches the layers of `stack` from now on, as each change lands: how many it shows at once, how
 * many of those are exposed to assistive technology, whether one was leaving, and whether any was
 * made inert. `layersSeen` reads what was watched.
 */
function watchLayers(stack: Locator): Promise<void> {
	return stack.evaluate(element => {
		let range = () => ({ most: 0, fewest: Number.POSITIVE_INFINITY });
		let seen = { shown: range(), exposed: range(), outgoing: false, inert: false };
		let count = (into: { most: number; fewest: number }, value: number) => {
			into.most = Math.max(into.most, value);
			into.fewest = Math.min(into.fewest, value);
		};
		let look = () => {
			let layers = [...element.querySelectorAll<HTMLElement>(":scope > [data-content-swap-state]")];
			let shown = layers.filter(layer => layer.dataset.contentSwapState !== "closed");
			count(seen.shown, shown.length);
			count(seen.exposed, shown.filter(layer => !layer.hasAttribute("aria-hidden")).length);
			seen.outgoing ||= shown.some(layer => layer.dataset.contentSwapState === "outgoing");
			seen.inert ||= layers.some(layer => layer.hasAttribute("inert"));
		};
		let watched = element as HTMLElement & { watching?: MutationObserver; seen?: typeof seen };
		watched.watching?.disconnect();
		watched.seen = seen;
		watched.watching = new MutationObserver(look);
		watched.watching.observe(element, {
			attributeFilter: ["data-content-swap-state", "aria-hidden", "inert"],
			childList: true,
			subtree: true,
		});
		look();
	});
}

function layersSeen(stack: Locator) {
	return stack.evaluate(element =>
		(element as HTMLElement & {
			seen: {
				shown: { most: number; fewest: number };
				exposed: { most: number; fewest: number };
				outgoing: boolean;
				inert: boolean;
			};
		}).seen
	);
}

test("content swaps retain one interactive destination across pointer and immediate paths", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { hasTouch: true, viewport: { width: 390, height: 844 } });
	let nav = page.getByRole("navigation", { name: "Workspace view" });
	let stack = page.locator("[data-workspace-document-swap]");
	// A closed view stays in the page, skipped (`retain`), so it is told by its state, not `hidden`.
	let visible = stack.locator(
		':scope > [data-content-swap-state]:not([data-content-swap-state="closed"])',
	);
	let outgoing = stack.locator(':scope > [data-content-swap-state="outgoing"]');
	let decisions = nav.getByRole("button", { name: /^Decisions/ });
	let document = nav.getByRole("button", { name: "Document", exact: true });

	// A switch's middle lasts a few hundred milliseconds, so what the stack shows is watched as it
	// changes, not read after it, which a busy runner can do once the switch is over.
	await watchLayers(stack);
	await decisions.click();
	await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeFocused();
	await expect(visible).toHaveCount(1);
	// The leaving view showed beside the coming one, never neither, and only the coming one was
	// exposed: the leaving one takes no pointer and is hidden from assistive technology. No view is
	// made inert: making a large one inert restyled all of it on each switch.
	expect(await layersSeen(stack)).toEqual({
		shown: { most: 2, fewest: 1 },
		exposed: { most: 1, fewest: 1 },
		outgoing: true,
		inert: false,
	});

	await document.focus();
	await page.keyboard.press("Enter");
	await expect(visible).toHaveCount(1);
	await expect(outgoing).toHaveCount(0);

	await page.emulateMedia({ reducedMotion: "reduce" });
	await decisions.click();
	await expect(visible).toHaveCount(1);
	await expect(outgoing).toHaveCount(0);

	// The page's clock stands still, so the switch is still under way when motion is reduced, and
	// only reducing it can end the switch: its own timer never runs.
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await pauseClockNow(page);
	await document.click();
	await expect(visible).toHaveCount(2);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(visible).toHaveCount(1);
	await page.clock.resume();

	await watchLayers(stack);
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await decisions.click();
	await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeFocused();
	await document.click();
	await expect(visible).toHaveCount(1);
	await expect(page.locator('[data-document-view="plan"]')).toBeVisible();
	expect((await layersSeen(stack)).shown.most).toBe(2);
});

test("a pointer-dismissed Projects drawer becomes inert while it exits", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	// A narrow window without touch keeps the drawer; phones open the documents sheet instead.
	let page = await join("ana", { viewport: { width: 390, height: 844 } });
	let opener = page.getByRole("button", { name: "Show sidebar" });
	await opener.click();
	let drawer = page.getByRole("dialog", { includeHidden: true, name: "Projects" }).locator("../..");
	await page.getByRole("button", { name: "Close Projects sidebar" }).click({
		position: { x: 382, y: 422 },
	});

	await expect(drawer).toHaveAttribute("aria-hidden", "true");
	await expect(drawer).toHaveAttribute("inert", "");
	await expect(opener).toBeFocused();
	await expect(drawer).toHaveCount(0);
});

test("enabling reduced motion settles an active drawer exit", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 390, height: 844 } });
	await page.emulateMedia({ reducedMotion: "no-preference" });
	let time = new Date("2026-01-01T00:00:00Z");
	await page.clock.install({ time });
	await page.getByRole("button", { name: "Show sidebar" }).click();
	let drawer = page.getByRole("dialog", { includeHidden: true, name: "Projects" }).locator("../..");
	await expect(drawer).toHaveClass(/\bis-open\b/);
	// Hold the exit fallback timer: removal must come from the media change.
	await page.clock.pauseAt(new Date(time.getTime() + 60_000));
	await page.getByRole("button", { name: "Close Projects sidebar" }).click({
		position: { x: 382, y: 422 },
	});
	await expect(drawer).toHaveAttribute("aria-hidden", "true");
	await expect(drawer).toHaveAttribute("inert", "");

	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(drawer).toHaveCount(0);
});

test("a shifted visual viewport keeps workspace controls in the exposed rectangle", async ({ browser, baseURL, room, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let context = await browser.newContext({
		baseURL,
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	try {
		await installVisualViewport(context, {
			height: 844,
			offsetLeft: 0,
			offsetTop: 0,
			pageLeft: 0,
			pageTop: 0,
			scale: 1,
			width: 390,
		});
		let page = await context.newPage();
		await authenticate(page, "ana", baseURL!);
		await page.goto(`/channels/${room}`);
		await ready(page);
		await setVisualViewport(page, {
			event: "resize",
			height: 506,
			offsetLeft: 12,
			offsetTop: 22,
			width: 320,
		});

		let sidebarButton = page.getByRole("button", { name: "Documents", exact: true });
		await expect(sidebarButton).toBeVisible();
		await expectInsideViewport(sidebarButton);
		// A keyboard-sized cover hides the phone tab bar rather than squeezing it above the keys.
		await expect(page.getByRole("navigation", { name: "Workspace view" })).toBeHidden();
	} finally {
		await context.close();
	}
});

test("the document surface leaves the top navigation unobstructed", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 390, height: 844 } });
	let nav = page.getByRole("navigation", { name: "Workspace view" });
	let [mainBox, navBox, buttonBox] = await Promise.all([
		page.locator("main").boundingBox(),
		nav.boundingBox(),
		nav.getByRole("button").first().boundingBox(),
	]);
	expect(mainBox).toBeTruthy();
	expect(navBox).toBeTruthy();
	expect(buttonBox).toBeTruthy();
	let hitInsideNavigation = await nav.evaluate(
		(element, box) =>
			element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
		buttonBox!,
	);
	expect(navBox!.y + navBox!.height).toBeLessThanOrEqual(mainBox!.y);
	expect(hitInsideNavigation).toBe(true);
});

test("the safe area shell contains nonzero top and bottom insets on a 430px phone", async ({ join, page, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	await page.setViewportSize({ width: 430, height: 932 });
	let cdp = await page.context().newCDPSession(page);
	let safeArea = { bottom: 24, left: 0, right: 0, top: 20 };
	await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: safeArea });
	page = await join("ana");
	let [headerControl, navigationControl, viewport] = await Promise.all([
		page.getByRole("banner").getByRole("button").first().boundingBox(),
		page.getByRole("navigation", { name: "Workspace view" }).getByRole("button").first()
			.boundingBox(),
		page.evaluate(() => visualViewport!.height),
	]);
	expect(headerControl).toBeTruthy();
	expect(navigationControl).toBeTruthy();
	expect(headerControl!.y).toBeGreaterThanOrEqual(safeArea.top);
	expect(navigationControl!.y + navigationControl!.height)
		.toBeLessThanOrEqual(viewport - safeArea.bottom);
	await expectInsideViewport(page.getByRole("banner"));
	await expectInsideViewport(page.getByRole("navigation", { name: "Workspace view" }));
	await expectNoHorizontalOverflow(page);
});

test("landscape split controls respect inline safe areas", async ({ join, page, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	await page.setViewportSize({ width: 844, height: 390 });
	let cdp = await page.context().newCDPSession(page);
	let safeArea = { bottom: 0, left: 32, right: 24, top: 0 };
	await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: safeArea });
	page = await join("ana");
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
	let header = page.getByRole("group", { name: /^Document: / });
	let headerControls = header.getByRole("button");
	let chatToggle = page.getByRole("button", { name: "Expand document" });
	let viewControls = page.getByRole("group", { name: "Document view" }).getByRole("button");
	let [headerFirst, headerLast, chatButton, viewFirst, viewLast] = await Promise.all([
		headerControls.first().boundingBox(),
		headerControls.last().boundingBox(),
		chatToggle.boundingBox(),
		viewControls.first().boundingBox(),
		viewControls.last().boundingBox(),
	]);
	expect(headerFirst).toBeTruthy();
	expect(headerLast).toBeTruthy();
	expect(chatButton).toBeTruthy();
	expect(viewFirst).toBeTruthy();
	expect(viewLast).toBeTruthy();
	let viewportWidth = await page.evaluate(() => visualViewport!.width);
	expect(headerFirst!.x).toBeGreaterThanOrEqual(safeArea.left);
	expect(headerLast!.x + headerLast!.width).toBeLessThanOrEqual(
		viewportWidth - safeArea.right,
	);
	expect(chatButton!.x).toBeGreaterThanOrEqual(safeArea.left);
	expect(viewFirst!.x).toBeGreaterThanOrEqual(safeArea.left);
	expect(viewLast!.x + viewLast!.width).toBeLessThanOrEqual(viewportWidth - safeArea.right);
	await expectInsideViewport(chatToggle);
	await expectInsideViewport(viewControls.last());
	await expectNoHorizontalOverflow(page);
});

test("an 844px landscape viewport keeps the split workspace", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 844, height: 390 } });
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
	await expect(page.getByRole("complementary", { name: "Chat" })).toBeVisible();
	await expect(page.getByRole("dialog", { name: "Chat" })).toHaveCount(0);
	await expect(content(page)).toBeEditable();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test("the Projects drawer below 1198px keeps the split workspace", async ({ join, seed }) => {
	let viewport = { width: 1197, height: 964 };
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport });
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
	let projects = page.getByRole("button", { name: "Show sidebar" });
	await expect(projects).toBeVisible();
	await projects.click();
	let drawer = page.getByRole("dialog", { name: "Projects" });
	await expect(drawer).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(projects).toBeFocused();
	await expect(page.getByRole("group", { name: "Document view" })).toBeVisible();
	let chat = page.getByRole("complementary", { name: "Chat" });
	await expect(chat).toBeVisible();
	await expect(page.getByRole("dialog", { name: "Chat" })).toHaveCount(0);
	await expect(content(page)).toBeEditable();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	await page.getByRole("button", { name: "Expand document" }).click();
	await expect(chat).toBeHidden();
	let opener = page.getByRole("button", { name: "Show chat" });
	await expect(opener).toBeFocused();
	await opener.click();
	await expect(chat).toBeVisible();
	await expect(page.getByRole("heading", { name: "Chat", exact: true })).toBeFocused();
	await chatInput(chat).press("Escape");
	await expect(chat).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test("the wide Projects sidebar leaves the workspace unobstructed", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 1198, height: 768 } });
	let projects = page.getByRole("complementary", { includeHidden: true, name: "Projects" });
	let opener = page.getByRole("button", { name: "Show sidebar" });
	let track = projects.locator("../..");
	await expect(projects).toBeVisible();
	await expect(opener).toHaveCount(0);
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
	await expect(chatPane(page)).toBeVisible();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	let documentView = page.getByRole("group", { name: "Document view" });
	await expect(documentView).toBeVisible();
	let content = page.locator(".navigation-content");
	let sidebarBounds = (await track.boundingBox())!;
	let contentBounds = (await content.boundingBox())!;
	expect(sidebarBounds.x + sidebarBounds.width).toBeLessThanOrEqual(contentBounds.x);
	await expect(documentView.getByRole("button", { name: "Tasks & Progress" })).toHaveCount(0);
	await expect(documentView.getByRole("button", { name: "Background Work" })).toHaveCount(0);

	await page.getByRole("button", { name: "Hide sidebar" }).click();
	await expect(track).toHaveAttribute("aria-hidden", "true");
	await expect(track).toHaveAttribute("inert", "");
	await expect(opener).toBeFocused();
	await expect(track).toHaveCount(0);

	await opener.click();
	await expect(projects).toBeVisible();
	sidebarBounds = (await track.boundingBox())!;
	contentBounds = (await content.boundingBox())!;
	expect(sidebarBounds.x + sidebarBounds.width).toBeLessThanOrEqual(contentBounds.x);
	await page.getByRole("button", { name: "Hide sidebar" }).click();
	await expect(track).toHaveAttribute("aria-hidden", "true");
	await opener.click();
	await expect(track).not.toHaveAttribute("aria-hidden", "true");
	await expect(track).not.toHaveAttribute("inert", "");
	await expect(track).toHaveCount(1);
	await expect(projects).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test("a representative desktop retains the split Chat layout", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 1440, height: 900 } });
	await expect(chatPane(page)).toBeVisible();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Expand document" })).toBeVisible();
	await expect(page.getByRole("group", { name: "Document view" })).toBeVisible();
	await expect(content(page)).toBeEditable();
});

test("a pinch zoom magnifies the desktop layout instead of reflowing it", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 1440, height: 900 } });
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	let cdp = await page.context().newCDPSession(page);
	await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
	await expect.poll(() => page.evaluate(() => window.visualViewport!.scale)).toBeGreaterThan(1.5);
	let root = await page.evaluate(() => {
		let box = document.getElementById("root")!.getBoundingClientRect();
		return { height: box.height, left: box.left, top: box.top, width: box.width };
	});
	expect(root).toEqual({ height: 900, left: 0, top: 0, width: 1440 });
	await expect(page.getByRole("separator", { name: "Resize chat" })).toBeVisible();
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toHaveCount(0);
});

test("200% zoom at 640 CSS pixels uses compact controls without clipping", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", {
		screen: { width: 1280, height: 900 },
		viewport: { width: 640, height: 450 },
	});
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toBeVisible();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toHaveCount(0);
	await expect(content(page)).toBeEditable();
	await expectNoHorizontalOverflow(page);
	await page.setViewportSize({ width: 480, height: 450 });
	await expect(page.getByRole("navigation", { name: "Workspace view" })).toBeVisible();
	await expect(page.getByRole("separator", { name: "Resize chat" })).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
});

test("Chromium visual viewport emulation keeps Chat controls above the keyboard", async ({ baseURL, browser, room, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let emulation = await emulatedVisualViewportPage(browser, baseURL!, room);
	try {
		let nav = emulation.page.getByRole("navigation", { name: "Workspace view" });
		await nav.getByRole("button", { name: /Chat/ }).click();
		let chat = emulation.page.getByRole("complementary");
		// Phone destinations slide in; measure once the pane has arrived.
		await chat.evaluate(element =>
			Promise.all(element.getAnimations().map(animation => animation.finished))
		);
		let textarea = chatInput(chat);
		await textarea.focus();
		await setVisualViewport(emulation.page, {
			event: "scroll",
			height: 506,
			offsetTop: 22,
		});
		await expectInsideViewport(textarea);
		await expectInsideViewport(
			chat.getByRole("button", { name: "Send message" }),
		);
	} finally {
		await emulation.close();
	}
});

test("Chromium visual viewport emulation keeps document editing above the keyboard", async ({ baseURL, browser, room, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let emulation = await emulatedVisualViewportPage(browser, baseURL!, room);
	try {
		let editor = content(emulation.page);
		await edit(emulation.page);
		await editor.focus();
		await setVisualViewport(emulation.page, {
			event: "resize",
			height: 506,
			offsetTop: 0,
		});
		await expectInsideViewport(editor.locator(":scope > p").first());
		// A phone gives the keyboard the bottom edge: its tab bar steps aside.
		await expect(emulation.page.getByRole("navigation", { name: "Workspace view" })).toBeHidden();
	} finally {
		await emulation.close();
	}
});

test("a touch comment sheet keeps its composer above the visual keyboard", async ({ baseURL, browser, room, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let emulation = await emulatedVisualViewportPage(browser, baseURL!, room);
	try {
		let marker = emulation.page.getByRole("button", { name: /Comment on “/ }).first();
		await marker.tap();
		let sheet = emulation.page.getByRole("dialog", { name: "Comment thread" });
		await expect(sheet.getByRole("button", { name: "Close comment" })).toBeFocused();
		let composer = sheet.getByPlaceholder("Reply", { exact: true });
		await composer.focus();
		await setVisualViewport(emulation.page, {
			event: "resize",
			height: 506,
			offsetTop: 0,
		});
		await expect(async () => {
			await expectInsideViewport(composer);
			await expectInsideViewport(sheet.getByRole("button", { name: "Send reply" }));
			await expectInsideViewport(sheet.getByRole("checkbox", { name: "Send to chopin" }));
		}).toPass();
	} finally {
		await emulation.close();
	}
});

test("layout resize moves focus out of a hidden Chat pane", async ({ join, seed }) => {
	await seed(RESPONSIVE_SOURCE);
	let page = await join("ana", { viewport: { width: 960, height: 850 } });
	await chatInput(chatPane(page)).focus();
	await page.setViewportSize({ width: 640, height: 850 });
	await expect(chatPane(page)).toBeHidden();
	await expect.poll(() =>
		page.evaluate(() => {
			let active = document.activeElement;
			return active !== document.body && !active?.closest("[hidden], [inert]");
		})
	).toBe(true);
});

test("the obsolete auto-saved Chat key does not hide Chat or persist a new choice", async ({ join, seed, page }) => {
	await seed(RESPONSIVE_SOURCE);
	await page.setViewportSize({ width: 960, height: 850 });
	await page.addInitScript(() => localStorage.setItem("chopin:pane:chat:open", "false"));
	await join("ana");
	await expect(chatPane(page)).toBeVisible();
	expect(await page.evaluate(() => localStorage.getItem("chopin:pane:chat:choice"))).toBeNull();
	await page.getByRole("button", { name: "Expand document" }).click();
	await expect.poll(() => page.evaluate(() => localStorage.getItem("chopin:pane:chat:choice")))
		.toBe("false");
});
