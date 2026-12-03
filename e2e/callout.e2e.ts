/** Browser-owned callout behavior: focus, composition and a live editor lock. */

import { authenticate, content, edit, expect, ready, roomPath, test, written } from "./room";

import type { WebSocketRoute } from "@playwright/test";

let CALLOUT = `<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Note">

Body text.

</Callout>`;

test("a callout type menu has one keyboard path", async ({ join, seed }) => {
	await seed(CALLOUT);
	let page = await join("ana");
	let callout = content(page).locator("aside[data-plan-type]");
	let trigger = callout.getByRole("combobox", { name: "Change callout type: Note" });
	await expect(page.getByRole("listbox", { name: "Callout type" })).toHaveCount(0);

	await trigger.click();
	let menu = page.getByRole("listbox", { name: "Callout type" });
	let options = menu.getByRole("option");
	await expect(options).toHaveCount(5);
	await expect(menu.getByRole("option", { name: "Note" })).toHaveAttribute("aria-selected", "true");

	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(trigger).toBeFocused();

	await page.keyboard.press("ArrowDown");
	await expect(menu).toBeVisible();
	let note = menu.getByRole("option", { name: "Note" });
	await expect(note).toBeFocused();
	// Radix queues arrow focus, so keep the second arrow and Enter in the same
	// browser task: this is the rapid keyboard path the picker has to honour.
	await page.evaluate(() => {
		for (let key of ["ArrowDown", "Enter"]) {
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", {
					bubbles: true,
					cancelable: true,
					key,
				}),
			);
		}
	});
	await expect(menu).toHaveCount(0);
	await expect(callout).toHaveAttribute("data-plan-type", "tip");
	await expect(callout.getByRole("combobox", { name: "Change callout type: Tip" })).toBeFocused();
});

test("locking the plan closes an open callout type menu", async ({ join, page, seed }) => {
	let sockets: WebSocketRoute[] = [];
	let offline = false;
	await page.routeWebSocket("**/ws?**", route => {
		if (offline) return route.close();
		route.connectToServer();
		sockets.push(route);
	});

	await seed(CALLOUT);
	await join("ana");
	let callout = content(page).locator("aside[data-plan-type]");
	let trigger = callout.getByRole("combobox", { name: "Change callout type: Note" });
	await trigger.click();
	await expect(page.getByRole("listbox", { name: "Callout type" })).toBeVisible();

	// Held down past the grace period, which a blip would not outlast.
	offline = true;
	await sockets.at(-1)!.close();

	await expect(content(page)).toHaveAttribute("contenteditable", "false");
	await expect(page.getByRole("listbox", { name: "Callout type" })).toHaveCount(0);
	await expect(trigger).toBeDisabled();
	await expect(callout).toHaveAttribute("data-plan-type", "note");
});

test("a callout title preserves the browser's edit and composition state", async ({ join, room, seed }) => {
	await seed(CALLOUT);
	let page = await join("ana");
	let callout = content(page).locator("aside[data-plan-type]");
	let title = callout.getByRole("textbox", { name: "Callout title" });
	await title.fill("Worth knowing");
	await title.evaluate(element => {
		let text = element.firstChild!;
		let range = document.createRange();
		range.setStart(text, 6);
		range.collapse(true);
		let selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
	});
	await page.keyboard.type("really ");
	await expect(title).toHaveText("Worth really knowing");

	await title.evaluate(element => {
		element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		element.textContent = "One\nTwo";
		element.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
	});
	await expect(title).toHaveText("One\nTwo");

	await title.evaluate(element => {
		element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	await expect(title).toHaveText("One Two");
	await written(page, room, /title="One Two"/);

	let maximum = "x".repeat(100);
	await title.fill(maximum + "extra");
	await expect(title).toHaveText(maximum);
	await written(page, room, new RegExp(`title="${maximum}"`));
	await title.blur();
});

test("a callout title pastes plain text at its caret", async ({ context, join, room, seed }) => {
	await seed(CALLOUT);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	let page = await join("ana");
	let title = content(page).locator("aside[data-plan-type]").getByRole("textbox", {
		name: "Callout title",
	});
	await title.fill("Worth very knowing");
	await title.evaluate(element => {
		let range = document.createRange();
		range.setStart(element.firstChild!, 6);
		range.setEnd(element.firstChild!, 10);
		let selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
	});
	await page.evaluate(async () => {
		await navigator.clipboard.write([
			new ClipboardItem({
				"text/html": new Blob(["<strong>really</strong><br><em>important</em>"], {
					type: "text/html",
				}),
				"text/plain": new Blob(["really\nimportant"], { type: "text/plain" }),
			}),
		]);
	});
	await page.keyboard.press("ControlOrMeta+V");
	await expect(title).toHaveText("Worth really important knowing");

	await page.keyboard.type("!");
	await expect(title).toHaveText("Worth really important! knowing");
	await written(page, room, /title="Worth really important! knowing"/);
});

test("a focused callout title reconciles a peer edit on blur", async ({ join, seed }) => {
	await seed(CALLOUT);
	let page = await join("ana");
	let callout = content(page).locator("aside[data-plan-type]");
	let title = callout.getByRole("textbox", { name: "Callout title" });
	await title.fill("Local draft");

	let peer = await join("bo");
	let peerCallout = content(peer).locator("aside[data-plan-type]");
	let peerTitle = peerCallout.getByRole("textbox", {
		name: "Callout title",
	});
	await peerTitle.fill("Changed elsewhere");
	await peerCallout.getByRole("combobox", { name: "Change callout type: Note" }).click();
	await peer.getByRole("option", { name: "Warning" }).click();
	await expect(callout).toHaveAttribute("data-plan-type", "warning");

	await expect(title).toBeFocused();
	await expect(title).toHaveText("Local draft");
	await title.blur();
	await expect(title).toHaveText("Changed elsewhere");
});

test("the caret opens a folded callout where it goes, and leaving folds it again", async ({ join, seed }) => {
	await seed(`<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Note" fold="1">

The lead stays in view.

Only a reader who opens it sees this.

</Callout>

After the callout.`);
	let page = await join("ana");
	let callout = content(page).locator("aside[data-plan-type]");
	await expect(callout).toHaveAttribute("data-fold-state", "folded");
	await expect(callout.getByText("Only a reader who opens it sees this.")).toBeHidden();

	await callout.getByText("The lead stays in view.").click();
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Typed into the folded part.");
	await expect(callout).toHaveAttribute("data-fold-state", "open");
	await expect(callout.getByText("Typed into the folded part.")).toBeVisible();

	await content(page).getByText("After the callout.").click();
	await expect(callout).toHaveAttribute("data-fold-state", "folded");
	await expect(callout.getByText("Typed into the folded part.")).toBeHidden();
});

test("a callout title is editable only where the person may write: not for a reader, not while a phone reads", async ({ baseURL, browser, join, room, seed }) => {
	await seed(CALLOUT);
	let writer = await join("ana");
	await expect(content(writer).getByRole("textbox", { name: "Callout title" })).toHaveAttribute(
		"contenteditable",
		"true",
	);

	let context = await browser.newContext({ baseURL });
	let reader = await context.newPage();
	await authenticate(reader, `score-reader-${room.slice(0, 8)}`, baseURL!);
	await reader.goto(roomPath(room));
	let title = reader.locator(".plan-callout-title");
	await expect(title).toHaveText("Note");
	await expect(reader.locator(".plan [data-plan-synced]")).toBeAttached();
	await expect(title).toHaveAttribute("contenteditable", "false");
	await expect(title).not.toHaveAttribute("role");

	let phone = await join("bo", {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	let phoneTitle = phone.locator(".plan-callout-title");
	await expect(phoneTitle).toHaveAttribute("contenteditable", "false");
	await edit(phone);
	await expect(phoneTitle).toHaveAttribute("contenteditable", "true");
});

test("a callout title takes no paste while the document is locked", async ({ context, join, page, room, seed }) => {
	let sockets: WebSocketRoute[] = [];
	let offline = false;
	await page.routeWebSocket("**/ws?**", route => {
		if (offline) return route.close();
		route.connectToServer();
		sockets.push(route);
	});
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await seed(CALLOUT);
	await join("ana");
	let title = content(page).locator(".plan-callout-title");
	await page.evaluate(() => navigator.clipboard.writeText(" pasted"));

	offline = true;
	await sockets.at(-1)!.close();
	await expect(content(page)).toHaveAttribute("contenteditable", "false");
	await expect(title).toHaveAttribute("contenteditable", "false");
	await title.click();
	await page.keyboard.press("ControlOrMeta+V");
	await expect(title).toHaveText("Note");

	offline = false;
	await ready(page);
	await expect(title).toHaveText("Note");
	await written(page, room, /title="Note"/);
});

test("a callout title renamed by someone else while one was offline shows their name on reconnect, and takes typing after it", async ({ join, page, room, seed }) => {
	let sockets: WebSocketRoute[] = [];
	let offline = false;
	await page.routeWebSocket("**/ws?**", route => {
		if (offline) return route.close();
		route.connectToServer();
		sockets.push(route);
	});
	await seed(CALLOUT);
	await join("ana");
	let title = content(page).getByRole("textbox", { name: "Callout title" });
	await title.click();

	offline = true;
	await sockets.at(-1)!.close();
	await expect(content(page)).toHaveAttribute("contenteditable", "false");

	let bo = await join("bo");
	let peer = content(bo).getByRole("textbox", { name: "Callout title" });
	await peer.fill("Renamed while away");
	await peer.blur();
	await written(bo, room, /title="Renamed while away"/);

	offline = false;
	await ready(page);
	await expect(title).toHaveText("Renamed while away");
	await title.click();
	await page.keyboard.press("End");
	await page.keyboard.type(" too");
	await written(page, room, /title="Renamed while away too"/);
	await expect(peer).toHaveText("Renamed while away too");
});
