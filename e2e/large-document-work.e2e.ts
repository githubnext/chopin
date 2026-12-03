/**
 * A long document with diagrams stays quick to read and work in. Each test counts how many elements
 * one style recalculation touches, not how long it takes, so that a busy machine cannot fail it and
 * a regression cannot pass.
 *
 * Chromium keeps one set of what a change in any `:has()` may restyle below the element it asks of,
 * shared by every `:has()` rule on the page, and some of those rules restyle every `p`, `span` or
 * `div` below. So a `:has()` that asks of a large element (the page, the document's scroller, the
 * editor) restyled the whole document whenever Chromium checked it again, which a block or a tooltip
 * coming or going was enough for: scrolling, selecting a passage and pressing Escape each restyled
 * nearly every element on the page.
 */

import { content, expect, test } from "./room";

import type { Chat } from "../packages/protocol/index";
import type { Page, Route } from "@playwright/test";

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

let diagram = {
	type: "architecture",
	motion: "trace",
	nodes: [
		{ id: "web", label: "Web", row: 0, col: 0 },
		{ id: "gateway", label: "Gateway", row: 0, col: 1 },
		{ id: "store", label: "Session store", row: 0, col: 2 },
		{ id: "signer", label: "Token signer", row: 1, col: 1 },
	],
	edges: [["web", "gateway", "logs in"], ["gateway", "store", "renews"], [
		"gateway",
		"signer",
		"issues",
	]],
};

function document(): string {
	let sections = Array.from(
		{ length: 40 },
		(_, index) =>
			`## Section ${index}\n\nThe gateway renews the lease every few seconds, and the store keeps `
			+ "it until the holder goes away. Each team signs off before the next one begins.\n\n"
			+ "| Service | Owner | State |\n| --- | --- | --- |\n| gateway | ana | live |\n"
			+ "| store | ben | live |\n| signer | cy | draft |\n\n"
			+ "```ts\nexport function renew(lease: Lease) {\n  return store.extend(lease.id);\n}\n```\n\n"
			+ (index % 4 === 0 ? `\`\`\`seecode\n${JSON.stringify(diagram)}\n\`\`\`\n\n` : "")
			+ "- one step\n- the next step\n- the last step\n",
	);
	return `# Document work\n\n${sections.join("\n")}`;
}

function transcript(): Chat.Entry[] {
	return Array.from({ length: 12 }, (_, index) => ({
		id: `message-${index}`,
		author: index % 2
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: ["ana", "ben", "cy"][index % 3]! },
		text: `Message ${index}: what does the rollout still need?`,
		ts: 1_700_000_000 + index * 120,
	}));
}

/**
 * Wait for the code's colours. A grammar's arrival paints every block in one go, and only the blocks
 * within a screen of the reader have their colours registered (`e2e/code-paint-near.e2e.ts`), so the
 * first block's colours mean that every block is painted.
 */
async function painted(page: Page): Promise<void> {
	await expect.poll(() =>
		page.evaluate(() =>
			[...CSS.highlights.get("plan-code-keyword") ?? []].some(range =>
				range.toString() === "export"
			)
		)
	).toBe(true);
}

/** Two frames, so that anything the last event scheduled for the next frame has happened. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 100)))
		)
	);
}

/** The most elements any one style recalculation touched while `action` ran. */
async function mostRestyled(page: Page, action: () => Promise<void>): Promise<number> {
	let browser = page.context().browser()!;
	await browser.startTracing(page, { categories: ["devtools.timeline"] });
	await action();
	let trace = JSON.parse((await browser.stopTracing()).toString()) as {
		traceEvents: { name: string; args?: { elementCount?: number } }[];
	};
	let restyled = trace.traceEvents
		.filter(event => event.name === "UpdateLayoutTree")
		.map(event => event.args?.elementCount ?? 0);
	return Math.max(0, ...restyled);
}

function elements(page: Page): Promise<number> {
	return page.evaluate(() => window.document.querySelectorAll("*").length);
}

async function open(
	page: Page,
	seed: (source: string, state?: { transcript: Chat.Entry[] }) => Promise<void>,
	join: (handle: string) => Promise<unknown>,
) {
	await seed(document(), { transcript: transcript() });
	await join("ana");
	await expect(content(page).locator("svg.sc-svg").first()).toBeVisible();
	await expect(content(page).getByRole("heading", { name: "Section 39" })).toBeAttached();
	await page.waitForTimeout(1000);
	await settle(page);
}

test("scrolling a long document restyles a part of the page, not all of it", async ({ join, page, seed }) => {
	await open(page, seed, join);
	let box = (await content(page).boundingBox())!;
	await page.mouse.move(box.x + 200, 450);
	let total = await elements(page);
	let most = await mostRestyled(page, async () => {
		for (let step = 0; step < 8; step++) {
			await page.mouse.wheel(0, 900);
			await settle(page);
		}
	});
	expect(most).toBeLessThan(total / 2);
});

test("selecting a passage and pressing Escape restyle a part of the page", async ({ join, page, seed }) => {
	await open(page, seed, join);
	let paragraph = content(page).locator(":scope > p").nth(2);
	await paragraph.click();
	await settle(page);
	let total = await elements(page);
	let most = await mostRestyled(page, async () => {
		for (let step = 0; step < 4; step++) {
			await page.keyboard.press("Shift+ArrowRight");
			await settle(page);
		}
		await page.keyboard.press("Escape");
		await settle(page);
	});
	expect(most).toBeLessThan(total / 2);
});

test("a grammar's arrival walks the document once, however many blocks wait for it", async ({ join, page, seed }) => {
	// Hold the TypeScript grammar until the walks are counted: the forty blocks all wait for it.
	let held: Route[] = [];
	await page.route(/\/assets\/typescript-[^/]+\.js$/, route => {
		held.push(route);
	});
	await seed(document(), { transcript: transcript() });
	await join("ana");
	await expect(content(page).getByRole("heading", { name: "Section 39" })).toBeAttached();
	await expect.poll(() => held.length).toBe(1);
	await settle(page);

	// A walk of the document starts by reading the root's children.
	await page.evaluate(() => {
		let root = window.document.querySelector(".plan-content") as
			& HTMLElement
			& { __lexicalEditor: { getEditorState(): { _nodeMap: Map<string, object> } } };
		let node = root.__lexicalEditor.getEditorState()._nodeMap.get("root")!;
		let owner = node;
		while (!Object.hasOwn(owner, "getChildren")) owner = Object.getPrototypeOf(owner);
		let children = (owner as { getChildren: (...args: unknown[]) => unknown }).getChildren;
		let counted = window as unknown as { walks: number };
		counted.walks = 0;
		Object.defineProperty(owner, "getChildren", {
			configurable: true,
			value(this: { __key: string }, ...args: unknown[]) {
				if (this.__key === "root") counted.walks++;
				return children.apply(this, args);
			},
		});
	});
	await held[0]!.continue();
	await painted(page);
	await settle(page);
	expect(await page.evaluate(() => (window as unknown as { walks: number }).walks)).toBe(1);
});

/** Count each code block read, from now on: a walk of the document reads every one. */
async function countCodeReads(page: Page): Promise<void> {
	await page.evaluate(() => {
		let root = window.document.querySelector(".plan-content") as
			& HTMLElement
			& { __lexicalEditor: { getEditorState(): { _nodeMap: Map<string, { __type: string }> } } };
		let code = [...root.__lexicalEditor.getEditorState()._nodeMap.values()]
			.find(node => node.__type === "plan-code")!;
		let owner: object = code;
		while (!Object.hasOwn(owner, "getLanguage")) owner = Object.getPrototypeOf(owner);
		let language = (owner as { getLanguage: (...args: unknown[]) => unknown }).getLanguage;
		let counted = window as unknown as { reads: number };
		counted.reads = 0;
		Object.defineProperty(owner, "getLanguage", {
			configurable: true,
			value(this: unknown, ...args: unknown[]) {
				counted.reads++;
				return language.apply(this, args);
			},
		});
	});
}

function codeReads(page: Page): Promise<number> {
	return page.evaluate(() => (window as unknown as { reads: number }).reads);
}

test("typing in a long document's prose reads none of its code blocks", async ({ join, page, seed }) => {
	await seed(document(), { transcript: transcript() });
	await join("ana");
	await painted(page);
	await countCodeReads(page);
	await content(page).getByText("Each team signs off before the next one begins.").nth(20).click();
	await page.keyboard.press("End");
	await page.keyboard.type(" Typed.");
	await settle(page);
	// A walk of the document reads every one of its fifty.
	expect(await codeReads(page)).toBe(0);
});

test("a highlighter that cannot load does not walk the document on every keystroke", async ({ join, page, seed }) => {
	// The highlighter's own chunk fails to load, as it would on a dropped connection.
	await page.route(/\/assets\/[^/]+\.js$/, async route => {
		let response = await route.fetch();
		let body = await response.text();
		if (/ as createCSSVariablesTheme\b/.test(body)) await route.abort();
		else await route.fulfill({ response, body });
	});
	await seed(document(), { transcript: transcript() });
	await join("ana");
	await expect(content(page).getByRole("heading", { name: "Section 39" })).toBeAttached();
	await settle(page);
	await countCodeReads(page);
	await content(page).getByText("Each team signs off before the next one begins.").nth(20).click();
	await page.keyboard.press("End");
	for (let letter of "typed") {
		await page.keyboard.type(letter);
		await settle(page);
	}
	// A walk reads every code block (the diagrams' too); one asks for it again a second after it
	// failed, and another four seconds after that: never one a keystroke.
	let blocks = await content(page).locator(".planCode").count();
	expect(await codeReads(page)).toBeLessThanOrEqual(2 * blocks);
	expect(await page.evaluate(() => CSS.highlights.get("plan-code-keyword")?.size ?? 0)).toBe(0);
});
