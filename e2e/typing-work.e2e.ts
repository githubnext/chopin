/**
 * Typing in a long document costs what the keystroke changed. Counted, not timed, so that a busy
 * machine cannot fail it and a regression cannot pass: a keystroke in a paragraph renders none of
 * the views the document draws for its blocks (code blocks' controls, callouts' pickers, decision
 * cards), where every keystroke once rendered all of them again, because the plugins that draw them
 * walked the whole document and handed React new objects for every block, and the room handed the
 * decision cards new callbacks whenever it rendered.
 *
 * React reports each commit to a DevTools hook installed before it loads. A subtree React did not
 * visit keeps the child list of its last render, so the count walks only what each commit touched.
 * It counts the components that rendered inside a portal into the document, which is where each of
 * those views is drawn; the rest of the page is not this test's business.
 */

import { content, expect, test } from "./room";

import type { Page } from "@playwright/test";

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

const SECTIONS = 40;

/** A one-question decision card, its ids numbered from `index`. */
function decision(index: number): string {
	let n = String(index).padStart(3, "0");
	return `<Questionnaire id="01K0N4TR8K7JGM4R1J7PW4R${n}">\n`
		+ `<Question id="01K0N4V4E7Y6P4MJ5WD8XZF${n}" header="Rollout" `
		+ `prompt="How should we **deploy** step ${index}?" multiple="false">\n`
		+ `<Option id="01K0N4W3B7P27CBAEC7A8C8${n}" label="Canary" />\n`
		+ `<Option id="01K0N4W3B7P27CBAEC7A8D8${n}" label="All at once" />\n`
		+ "</Question>\n</Questionnaire>\n\n";
}

function document(): string {
	let sections = Array.from(
		{ length: SECTIONS },
		(_, index) =>
			`## Section ${index}\n\nThe gateway renews the lease every few seconds, and the store keeps `
			+ "it until the holder goes away. Each team signs off before the next one begins.\n\n"
			+ "```ts\nexport function renew(lease: Lease) {\n  return store.extend(lease.id);\n}\n```\n\n"
			+ (index % 4 === 0
				? `<Callout id="01M8SPWZ3Q418WZQNERD0NF${String(index).padStart(3, "0")}" type="warning" `
					+ `title="Lease ${index}">\n  The holder must renew in time.\n</Callout>\n\n`
				: "")
			+ (index % 8 === 0 ? decision(index) : "")
			+ "- one step\n- the next step\n- the last step\n",
	);
	return `# Typing work\n\n${sections.join("\n")}`;
}

/** Counts the components each commit rendered inside the document's portals. */
async function countRenders(page: Page) {
	await page.addInitScript(() => {
		type Fiber = {
			tag: number;
			type: unknown;
			flags: number;
			stateNode: { containerInfo?: Element } | null;
			child: Fiber | null;
			sibling: Fiber | null;
			alternate: Fiber | null;
		};
		// React's tag for a portal, and its flag for a component that ran in this commit.
		const PORTAL = 4;
		const PERFORMED = 1;
		let rendered = 0;
		let walk = (first: Fiber | null, inside: boolean) => {
			for (let fiber = first; fiber; fiber = fiber.sibling) {
				let within = inside
					|| fiber.tag === PORTAL && !!fiber.stateNode?.containerInfo?.closest?.(".plan-content");
				if (within && fiber.type && typeof fiber.type !== "string" && fiber.flags & PERFORMED) {
					rendered++;
				}
				if (fiber.child && fiber.child !== fiber.alternate?.child) walk(fiber.child, within);
			}
		};
		Object.defineProperty(window, "__rendered", { get: () => rendered });
		Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
			value: {
				supportsFiber: true,
				renderers: new Map(),
				inject: () => 1,
				onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current, false),
				onCommitFiberUnmount() {},
				onPostCommitFiberRoot() {},
				checkDCE() {},
			},
		});
	});
}

const rendered = (page: Page) =>
	page.evaluate(() => (window as unknown as { __rendered: number }).__rendered);

/** Two frames and a pause, so that what the last keystroke scheduled has rendered. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)))
		)
	);
}

test("typing in a long document renders none of the views drawn for its blocks", async ({ join, page, seed }) => {
	await countRenders(page);
	await seed(document());
	await join("ana");
	await expect(content(page).getByRole("heading", { name: `Section ${SECTIONS - 1}` }))
		.toBeAttached();
	await expect(content(page).locator(".plan-code-chrome")).toHaveCount(SECTIONS);
	await expect(content(page).locator(".plan-callout-heading")).toHaveCount(SECTIONS / 4);
	await expect(content(page).locator("[data-plan-sidecar-questionnaire]")).toHaveCount(
		SECTIONS / 8,
	);
	await page.waitForTimeout(1000);

	let paragraph = content(page).locator(":scope > p").nth(20);
	await paragraph.click();
	await page.keyboard.press("End");
	await settle(page);

	let keys = 10;
	let before = await rendered(page);
	for (let key = 0; key < keys; key++) {
		await page.keyboard.type("x");
		await settle(page);
	}
	let during = await rendered(page) - before;
	await expect(paragraph).toContainText("x".repeat(keys));
	// None, give or take one: 40 code blocks' controls, 10 callouts' pickers and 5 decision cards
	// rendered again for each keystroke would be thousands.
	expect(during).toBeLessThan(keys);
});
