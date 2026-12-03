/**
 * The views drawn for a block (a code block's controls, a formula's drawing, a callout's heading)
 * are kept while the block says the same thing, so they must still be drawn wherever its element is.
 * A block moved into or out of a container keeps its element. When Lexical reconciles everything
 * again, as it does when the editor's root element is put back, it draws every block anew though no
 * value changed, and a kept view has to follow the new element (`useElements` in
 * `packages/editor/src/node-list.ts`) or it stays in the old one, off the page. That commit is
 * measured against an empty state and carries no dirty marks, even when it also commits a change
 * still pending, so a list that trusted its marks there would keep the value from before.
 */

import { content, expect, test, written } from "./room";

import type { Locator, Page } from "@playwright/test";

/** Lexical's editor, which its root element carries, as Lexical's own developer tools read it. */
type Rooted = HTMLElement & {
	__lexicalEditor: {
		setRootElement(root: HTMLElement | null): void;
		update(change: () => void): void;
		getEditorState(): {
			_nodeMap: Map<string, { __type: string; setLanguage?(value: string): void }>;
		};
	};
};

const COLUMNS = `<Columns id="01K0N4W3B7P27CBAEC7A8C8WEA">
<Column id="01K0N4W3B7P27CBAEC7A8C8WEB">

\`\`\`ts
export const lease = 1;
\`\`\`

</Column>
<Column id="01K0N4W3B7P27CBAEC7A8C8WEC">

$$
x^2
$$

</Column>
</Columns>
`;

const CALLOUT = `Before the callout.

\`\`\`ts
export const lease = 1;
\`\`\`

<Callout id="01K0N4W3B7P27CBAEC7A8C8WED" type="note" title="Note">

Inside the callout.

</Callout>

After the callout.
`;

/** A code block drawn whole: its toolbar's copy button and language menu, inside its own element. */
async function drawn(code: Locator) {
	await expect(code.getByRole("button", { name: "Copy code" })).toBeAttached();
	await expect(code.getByRole("button", { name: "Code language: ts", exact: true })).toBeAttached();
}

/** Drag a block by its handle to just below `target`. */
async function drag(page: Page, block: Locator, target: Locator) {
	await block.hover();
	let handle = page.locator("[data-block-handle]");
	await expect(handle).toBeVisible();
	let from = (await handle.boundingBox())!;
	let to = (await target.boundingBox())!;
	await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(from.x + from.width / 2, from.y + 20, { steps: 4 });
	await page.mouse.move(to.x + 40, to.y + to.height - 4, { steps: 8 });
	await expect(page.locator("[data-block-drop]")).toBeVisible();
	await page.mouse.up();
}

test("a code block and a formula unwrapped from columns keep their controls and drawing", async ({ join, room, seed }) => {
	await seed(COLUMNS);
	let page = await join("ana", { viewport: { width: 1600, height: 900 } });
	let columns = content(page).locator(".planColumns");
	await drawn(columns.locator(".planCode"));
	await expect(columns.locator(".planMath .katex")).toBeVisible();

	await columns.hover();
	await content(page).getByRole("button", { name: "Unwrap columns" }).click();
	await expect(columns).toHaveCount(0);
	await written(page, room, /```ts\nexport const lease = 1;\n```\n\n\$\$\nx\^2\n\$\$/);
	await drawn(content(page).locator(":scope > .planCode"));
	await expect(content(page).locator(":scope > .planMath .katex")).toBeVisible();
});

test("a code block dragged into a callout and back out keeps its controls", async ({ join, room, seed }) => {
	await seed(CALLOUT);
	let page = await join("ana", { viewport: { width: 1440, height: 900 } });
	let callout = content(page).locator("aside[data-plan-type]");
	await drawn(content(page).locator(".planCode"));

	await drag(page, content(page).locator(".planCode"), callout.getByText("Inside the callout."));
	await expect(callout.locator(".planCode")).toHaveCount(1);
	await written(
		page,
		room,
		/Inside the callout\.\n\n {2}```ts\n {2}export const lease = 1;\n {2}```/,
	);
	await drawn(callout.locator(".planCode"));

	await drag(page, callout.locator(".planCode"), content(page).getByText("After the callout."));
	await expect(callout.locator(".planCode")).toHaveCount(0);
	await written(page, room, /After the callout\.\n\n```ts\nexport const lease = 1;\n```/);
	await drawn(content(page).locator(":scope > .planCode"));
});

test("every block keeps its controls, drawing and heading when the editor draws it all anew", async ({ join, seed }) => {
	await seed(`${CALLOUT}\n$$\nx^2\n$$\n`);
	let page = await join("ana", { viewport: { width: 1440, height: 900 } });
	let code = content(page).locator(".planCode");
	let callout = content(page).locator("aside[data-plan-type]");
	await drawn(code);
	await expect(content(page).locator(".planMath .katex")).toBeVisible();
	await expect(callout.getByRole("combobox", { name: "Change callout type: Note" })).toBeVisible();

	await page.evaluate(() => {
		for (let element of document.querySelectorAll(".planCode, .planMath, aside[data-plan-type]")) {
			element.setAttribute("data-drawn-before", "");
		}
		// The document's editor: the root that holds the code block and carries a live editor.
		let root = [...document.querySelectorAll<HTMLElement>("[data-lexical-editor]")]
			.find(element =>
				(element as Rooted).__lexicalEditor && element.querySelector(".planCode")
			) as Rooted;
		let editor = root.__lexicalEditor;
		editor.setRootElement(null);
		editor.setRootElement(root);
	});
	// Every block is a new element now, and each view follows its block into it.
	await expect(content(page).locator("[data-drawn-before]")).toHaveCount(0);
	await drawn(code);
	await expect(content(page).locator(".planMath .katex")).toBeVisible();
	await expect(callout.getByRole("combobox", { name: "Change callout type: Note" })).toBeVisible();
});

test("a change committed as the editor draws it all anew is drawn, and so is the next edit", async ({ join, seed }) => {
	await seed(`${CALLOUT}\n$$\nx^2\n$$\n`);
	let page = await join("ana", { viewport: { width: 1440, height: 900 } });
	let code = content(page).locator(".planCode");
	let callout = content(page).locator("aside[data-plan-type]");
	await drawn(code);
	await expect(callout.getByRole("combobox", { name: "Change callout type: Note" })).toBeVisible();

	await page.evaluate(() => {
		let root = [...document.querySelectorAll<HTMLElement>("[data-lexical-editor]")]
			.find(element =>
				(element as Rooted).__lexicalEditor && element.querySelector(".planCode")
			) as Rooted;
		let editor = root.__lexicalEditor;
		// The change is still pending when the root is taken away: `setRootElement(null)` commits it,
		// against an empty state and with its marks cleared, and putting the root back draws it.
		editor.update(() => {
			for (let node of editor.getEditorState()._nodeMap.values()) {
				if (node.__type === "plan-code") node.setLanguage!("python");
			}
		});
		editor.setRootElement(null);
		editor.setRootElement(root);
	});
	await expect(code.getByRole("button", { name: "Code language: Python", exact: true }))
		.toBeAttached();
	await expect(code.getByRole("button", { name: "Copy code" })).toBeAttached();

	// An ordinary edit after it is read from its marks again, against what that commit drew.
	await callout.getByRole("combobox", { name: "Change callout type: Note" }).click();
	await page.getByRole("option", { name: "Warning" }).click();
	await expect(callout).toHaveAttribute("data-plan-type", "warning");
	await expect(callout.getByRole("combobox", { name: "Change callout type: Warning" }))
		.toBeVisible();
	await expect(code.getByRole("button", { name: "Code language: Python", exact: true }))
		.toBeAttached();
	await expect(content(page).locator(".planMath .katex")).toBeVisible();
});
