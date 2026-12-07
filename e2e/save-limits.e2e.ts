/**
 * What the editor takes in while its edits can't be saved, in a browser.
 *
 * `provider.test.ts` and `save-limits.test.ts` cover the bounds with real Lexical and Yjs. This
 * covers what a person meets: the notices, the lock and its release, and what reaches the server
 * and another tab. A server that can't save is stood in for by holding every edit the page sends.
 */

import { readSource, seedScatteredChannel } from "./database";
import { content, expect, test, written } from "./room";

import type { Locator, Page } from "@playwright/test";

/** Hold each edit the page sends (`plan:update`) from `hold` until `release`. */
async function holdSaves(page: Page) {
	let state = { holding: false };
	let held: Array<() => void> = [];
	await page.routeWebSocket("**/ws?**", socket => {
		let server = socket.connectToServer();
		socket.onMessage(message => {
			let frame = typeof message === "string" ? JSON.parse(message) as { kind: string } : undefined;
			if (state.holding && frame?.kind === "plan:update") held.push(() => server.send(message));
			else server.send(message);
		});
		server.onMessage(message => socket.send(message));
	});
	return {
		hold() {
			state.holding = true;
		},
		release() {
			state.holding = false;
			for (let send of held.splice(0)) send();
		},
	};
}

/** The size of each edit (`plan:update`) the page sends, in the order it sends them. */
async function edits(page: Page): Promise<number[]> {
	let sizes: number[] = [];
	await page.routeWebSocket("**/ws?**", socket => {
		let server = socket.connectToServer();
		socket.onMessage(message => {
			let frame = typeof message === "string" ? JSON.parse(message) as { kind: string } : undefined;
			if (frame?.kind === "plan:update") sizes.push(message.length);
			server.send(message);
		});
		server.onMessage(message => socket.send(message));
	});
	return sizes;
}

/**
 * `text`, or that many lines of 1,200 `letter`s. Lines, as a long paste is: a single line as long
 * takes the editor's link detection minutes.
 */
type Text = string | { lines: number; letter: string };

function spelled(text: Text): string {
	return typeof text === "string"
		? text
		: Array(text.lines).fill(text.letter.repeat(1_200)).join("\n");
}

/** Paste `text` as the browser does. */
function paste(editor: Locator, text: Text) {
	return editor.evaluate((root, text) => {
		let data = new DataTransfer();
		data.setData("text/plain", text);
		root.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
	}, spelled(text));
}

/** Drop `text` as the browser hands a drop of text to the editor. */
function drop(editor: Locator, text: Text) {
	return editor.evaluate((root, text) => {
		let data = new DataTransfer();
		data.setData("text/plain", text);
		root.dispatchEvent(
			new InputEvent("beforeinput", {
				inputType: "insertFromDrop",
				dataTransfer: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	}, spelled(text));
}

/** How many letters the editor shows, or how many of them are `letter`. */
function letters(page: Page, letter?: string): Promise<number> {
	return content(page).evaluate((root, letter) => {
		let text = root.textContent ?? "";
		return letter === undefined ? text.length : text.split(letter).length - 1;
	}, letter);
}

function count(source: string, text: string): number {
	return source.split(text).length - 1;
}

test(
	"edits wait while too many are unsaved, and every one lands once saving resumes",
	async ({ baseURL, join, page, room }) => {
		test.setTimeout(300_000);
		let port = Number(new URL(baseURL!).port);
		let saves = await holdSaves(page);
		await join("ana");
		await content(page).click();
		await page.keyboard.type("Before the outage.");
		await written(page, room, /Before the outage\./);
		let before = await letters(page);

		saves.hold();
		// 200 lines of 1,200 letters a paste, each undone at once: the document stays small while what
		// is unsaved grows by about 250 KB a paste, until the editor locks itself.
		let pastes = await content(page).evaluate(async root => {
			let lines = Array(200).fill("x".repeat(1_200)).join("\n");
			let apple = /Mac|iPhone|iPad/.test(navigator.platform);
			for (let pastes = 1; pastes <= 400; pastes++) {
				let data = new DataTransfer();
				data.setData("text/plain", lines);
				root.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
				await new Promise(resolve => setTimeout(resolve, 0));
				root.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "z",
						code: "KeyZ",
						ctrlKey: !apple,
						metaKey: apple,
						bubbles: true,
						cancelable: true,
					}),
				);
				await new Promise(resolve => setTimeout(resolve, 0));
				if (root.getAttribute("contenteditable") === "false") return pastes;
			}
			return 0;
		});
		// It locks once 64 MiB is unsaved: some 270 pastes, not before. The paste or undo that crossed
		// it stays, and is saved with the rest.
		expect(pastes).toBeGreaterThan(200);
		expect(pastes).toBeLessThan(300);
		let paused = page.locator(".plan-status[role=alert]");
		await expect(paused).toContainText("Editing paused");
		await expect(paused).toContainText("nothing you typed is lost");
		await expect(content(page)).toHaveAttribute("contenteditable", "false");
		let shown = await letters(page);
		expect([before, before + 240_000]).toContain(shown);

		// Nothing more goes in while it is locked.
		await page.keyboard.type("While paused.");
		await paste(content(page), "Pasted while paused.");
		expect(await letters(page)).toBe(shown);

		// Saving resumes: below 48 MiB unsaved the editor takes edits again, with nothing typed lost.
		saves.release();
		await expect(content(page)).toHaveAttribute("contenteditable", "true", { timeout: 120_000 });
		await expect(paused).toHaveCount(0);
		await content(page).click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type(" After the outage.");
		await expect
			.poll(() => readSource(port, room), { timeout: 120_000 })
			.toContain("After the outage.");
		let source = await readSource(port, room);
		expect(count(source, "Before the outage.")).toBe(1);
		expect(count(source, "After the outage.")).toBe(1);
		expect(count(source, "x")).toBe(shown - before);
		expect(source).not.toContain("paused");
	},
);

test(
	"an edit too large to save is undone before another tab has it, however it is made",
	async ({ baseURL, join, page, room }) => {
		test.setTimeout(180_000);
		let port = Number(new URL(baseURL!).port);
		// 120,001 letters, each a separate item: deleting them all is an update of about 600 KB.
		await seedScatteredChannel(port, room, Array(60_001).fill("x").join(" "));
		let sent = await edits(page);
		let ana = await join("ana");
		let bo = await join("bo");
		let editor = content(ana);
		expect(await letters(ana, "x")).toBe(60_001);
		let refused = ana.getByText("Can't paste", { exact: true });
		await editor.click();
		await ana.keyboard.press("ControlOrMeta+End");
		await ana.keyboard.press("Enter");

		// A paste and a drop of a few words go in; one of 600 KB is undone.
		await paste(editor, "Pasted.");
		await drop(editor, " Dropped.");
		await expect(content(bo)).toContainText("Pasted. Dropped.");
		let shown = await letters(ana);
		let before = sent.length;
		for (let [make, letter] of [[paste, "x"], [drop, "y"]] as const) {
			await make(editor, { lines: 500, letter });
			await expect(refused).toBeVisible();
			expect(await letters(ana)).toBe(shown);
			await expect(refused).toBeHidden({ timeout: 10_000 });
		}

		// Deleting the 120,001 separate items at once is undone too.
		await ana.keyboard.press("ControlOrMeta+a");
		await ana.keyboard.press("Backspace");
		await expect(refused).toBeVisible();
		expect(await letters(ana)).toBe(shown);

		// The tab still saves, and nothing it sent since the first edit too large was larger than a few
		// words: the edit that reached the other tab is sent after any it could have sent before.
		await ana.keyboard.press("ArrowRight");
		await ana.keyboard.press("ControlOrMeta+End");
		await ana.keyboard.type(" Still saving.");
		await expect(content(bo)).toContainText("Dropped. Still saving.");
		expect(sent.length).toBeGreaterThan(before);
		expect(Math.max(...sent.slice(before))).toBeLessThan(16 * 1024);
		expect(await letters(bo, "x")).toBe(60_001);
		expect(await letters(bo)).toBe(shown + " Still saving.".length);
		let source = await readSource(port, room);
		expect(count(source, "x")).toBe(60_001);
		expect(source).not.toContain("yyyyyyyyyy");
	},
);
