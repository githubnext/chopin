import { chatCaret, chatInput, expectChatValue } from "./chat-input";
import { expectInsideViewport, expectNoHorizontalOverflow } from "./responsive";
import { authenticate, expect, ready, test } from "./room";
import { createChannel, documentPath, ownProject } from "./database";

import type { Chat } from "../packages/protocol/index";
import type { Page } from "@playwright/test";

function chatPane(page: Page) {
	return page.getByRole("complementary", { includeHidden: true, name: "Chat" });
}

async function enablePlanner(page: Page): Promise<void> {
	await page.route("**/api/session", async route => {
		let response = await route.fetch();
		let session = await response.json() as Record<string, unknown>;
		await route.fulfill({ response, json: { ...session, agent: true } });
	});
}

/** github.com is not reachable from the harness; answer with a flat tile, and fail one login. */
async function stubAvatars(page: Page): Promise<void> {
	await page.route("https://github.com/*.png*", route => {
		let login = new URL(route.request().url()).pathname.slice(1, -".png".length);
		if (login === "bo") return route.abort();
		return route.fulfill({
			contentType: "image/svg+xml",
			body:
				`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="hsl(${
					login.charCodeAt(0) * 11 % 360
				} 40% 55%)"/></svg>`,
		});
	});
}

/** A row is assistant-ui's: a badge, the name and the tag at the end, which is `agent` or `human`. */
function rows(page: Page) {
	return chatPane(page).getByRole("listbox", { name: "Mentions" }).getByRole("option")
		.evaluateAll(options =>
			options.map(option => {
				let [, name, tag] = option.querySelectorAll(":scope > span");
				return { name: name?.textContent, tag: tag?.textContent };
			})
		);
}

/** `@` lists Chopin and people, and nothing else: every row is tagged one or the other. */
async function people(page: Page) {
	let shown = await rows(page);
	expect(shown.every(row => row.tag === "agent" || row.tag === "human")).toBe(true);
	return shown;
}

async function names(page: Page) {
	return (await people(page)).map(row => row.name);
}

test("the @ picker lists the Planner and the people, those here first, and sends only @chopin to the Planner", async ({ join, page }) => {
	let sent: Chat.Send[] = [];
	await enablePlanner(page);
	await stubAvatars(page);
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		route.onMessage(message => {
			if (typeof message === "string") {
				try {
					let frame = JSON.parse(message) as Chat.Send;
					if (frame.kind === "chat:send") sent.push(frame);
				} catch {
					// The server still owns malformed and non-chat frames.
				}
			}
			server.send(message);
		});
		server.onMessage(message => route.send(message));
	});

	let ana = await join("ana");
	// `bo` speaks and leaves, so appears only as a Chat author.
	let leaving = await join("bo");
	let bo = chatInput(chatPane(leaving));
	await bo.fill("Morning, both.");
	await chatPane(leaving).getByRole("button", { name: "Send message" }).click();
	await expect(chatPane(ana).getByText("Morning, both.")).toBeVisible();
	await leaving.context().close();
	await join("cy");
	await expect(ana.getByRole("group", { name: /People here: ana, cy$/ })).toBeVisible();

	let chat = chatPane(ana);
	let draft = chatInput(chat);
	let list = chat.getByRole("listbox", { name: "Mentions" });
	await expect(draft).toHaveAttribute("role", "combobox");

	await draft.fill("Ask @");
	await expect(list).toBeVisible();
	await expect(draft).toHaveAttribute("aria-expanded", "true");
	// Chopin first, tagged `agent`; the people after it, tagged `human`: the one here, then the
	// others who can read the document (the account that made it, as the server lists them once
	// GitHub will not), then the one who spoke and left. The readers are asked of the server, so the
	// list is read once that answer is in.
	await expect.poll(() => people(ana)).toEqual([
		{ name: "chopin", tag: "agent" },
		{ name: "cy", tag: "human" },
		{ name: "e2e", tag: "human" },
		{ name: "bo", tag: "human" },
	]);
	await expect(list.getByRole("option", { name: "cy" }).locator("img")).toHaveAttribute(
		"src",
		"https://github.com/cy.png?size=40",
	);
	// The failed photograph falls back to the login's initial.
	await expect(list.getByRole("option", { name: "bo" }).locator("img")).toHaveCount(0);
	await expect(list.getByRole("option", { name: "bo" })).toHaveText("bbohuman");
	await expect(list.getByRole("option", { name: /^chopin/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);

	// The document's parts and files are `#`'s, never `@`'s.
	await expect(list.getByRole("option", { name: "src/chat/composer.tsx" })).toHaveCount(0);
	let last = list.getByRole("option", { name: "bo" });

	await draft.press("ArrowDown");
	await expect(list.getByRole("option", { name: "cy" })).toHaveAttribute("aria-selected", "true");
	await expect(draft).toHaveAttribute(
		"aria-activedescendant",
		(await list.getByRole("option", { name: "cy" }).getAttribute("id"))!,
	);
	await draft.press("ArrowDown");
	await expect(list.getByRole("option", { name: "e2e" })).toHaveAttribute("aria-selected", "true");
	await draft.press("ArrowUp");
	await draft.press("ArrowUp");
	await expect(list.getByRole("option", { name: /^chopin/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await draft.press("ArrowUp");
	// ArrowUp from the first row lands on the last.
	await expect(last).toHaveAttribute("aria-selected", "true");

	await draft.pressSequentially("C");
	await expect.poll(() => names(ana)).toEqual(["chopin", "cy"]);
	await draft.press("Backspace");
	await draft.pressSequentially("ch");
	await expect.poll(() => names(ana)).toEqual(["chopin"]);
	await draft.press("Enter");
	// Choosing Chopin writes its mention, as choosing a person does.
	await expectChatValue(draft, "Ask @chopin ");
	expect(await chatCaret(draft)).toBe("Ask @chopin ".length);
	await expect(draft.locator('.draft-mention[data-mention="chopin"]')).toHaveText("@chopin");
	await expect(chat.getByRole("group", { name: "Asking chopin" })).toHaveCount(0);
	await expect(list).toHaveCount(0);
	await expect(draft).toBeFocused();
	await draft.pressSequentially("what is open?");
	await chat.getByRole("button", { name: "Send message" }).click();
	await expect.poll(() => sent.at(-1)?.text).toBe("Ask @chopin what is open?");
	expect(sent.at(-1)?.to).toBe("planner");

	await expectChatValue(draft, "");
	await draft.fill("Thanks @cy");
	await draft.press("Enter");
	await expectChatValue(draft, "Thanks @cy ");
	expect(await chatCaret(draft)).toBe("Thanks @cy ".length);
	await draft.pressSequentially("for looking.");
	await chat.getByRole("button", { name: "Send message" }).click();
	await expect.poll(() => sent.at(-1)?.text).toBe("Thanks @cy for looking.");
	expect(sent.at(-1)?.to).toBe("room");
	await expectChatValue(draft, "");

	await draft.fill("Mail a@b");
	await expect(list).toHaveCount(0);
	await draft.fill("@c");
	await expect(list).toBeVisible();
	// Tab completes the highlighted row, as Enter does, and the draft keeps the focus.
	await draft.press("Tab");
	await expectChatValue(draft, "@chopin ");
	await expect(list).toHaveCount(0);
	await expect(draft).toBeFocused();
	await draft.fill("@c");
	await expect(list).toBeVisible();
	await draft.press("Escape");
	await expect(list).toHaveCount(0);
	await expectChatValue(draft, "@c");
	await draft.fill("@zzz");
	await expect(list).toHaveCount(0);
	await draft.press("Enter");
	await expect.poll(() => sent.at(-1)?.text).toBe("@zzz");
});

test("the @ picker stays inside a narrow Chat panel", async ({ join, page }) => {
	await enablePlanner(page);
	await stubAvatars(page);
	await page.setViewportSize({ width: 390, height: 520 });
	let opened = await join("ana");
	await opened.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: /Chat/ }).click();
	let chat = chatPane(opened);
	let draft = chatInput(chat);
	await draft.fill("@");
	let list = chat.locator("[data-chat-mention-picker]");
	await expect(list).toBeVisible();
	await expect.poll(() => names(opened)).toEqual(["chopin", "e2e"]);
	await expectInsideViewport(list);
	await expectNoHorizontalOverflow(opened);
	let panel = await chat.boundingBox();
	let box = await list.boundingBox();
	expect(box!.x).toBeGreaterThanOrEqual(panel!.x);
	expect(box!.x + box!.width).toBeLessThanOrEqual(panel!.x + panel!.width);
});

test("# and Mention docs list the document's parts and files, and @ never does", async ({ baseURL, page }) => {
	await enablePlanner(page);
	await stubAvatars(page);
	// The document is alone in a project of the test's own: `#` lists the project's documents too,
	// and another test's document whose name has "comp" in it would be listed beside the file.
	let { repository, writer } = ownProject();
	let room = crypto.randomUUID();
	await createChannel(Number(new URL(baseURL!).port), room, repository);
	await authenticate(page, writer("ana"), baseURL!);
	await page.goto(documentPath(repository, room));
	await ready(page);
	let ana = page;
	let chat = chatPane(ana);
	let draft = chatInput(chat);
	let documents = chat.getByRole("listbox", { name: "Document references" });
	let file = documents.getByRole("option", { name: "src/chat/composer.tsx" });

	await chat.getByRole("button", { name: "Mention docs", exact: true }).click();
	await expectChatValue(draft, "#");
	await expect(draft).toBeFocused();
	await expect(file).toBeVisible();
	// The words of a path go on past a slash, and the row becomes a chip the server reads as a file.
	await draft.pressSequentially("comp");
	await expect(documents.getByRole("option")).toHaveText(["src/chat/composer.tsxfile"]);
	await draft.press("Enter");
	await expectChatValue(draft, "@src/chat/composer.tsx ");
	await expect(draft.locator('.draft-reference[data-reference="file"]')).toHaveText(
		"@src/chat/composer.tsx",
	);
	await expect(documents).toHaveCount(0);

	// A `#` past a space with nothing to match holds no menu open over the sentence.
	await draft.pressSequentially("and #12 is");
	await expect(documents).toHaveCount(0);
});

test("the @ picker closes on Escape or an outside press and keeps the draft", async ({ join, page }) => {
	await enablePlanner(page);
	await stubAvatars(page);
	let ana = await join("ana");
	await join("cy");
	let chat = chatPane(ana);
	let draft = chatInput(chat);
	let list = chat.getByRole("listbox", { name: "Mentions" });

	await draft.fill("Ask @");
	await expect(list).toBeVisible();
	await draft.press("Escape");
	await expect(list).toHaveCount(0);
	await expectChatValue(draft, "Ask @");
	await expect(draft).toBeFocused();

	await draft.fill("Ask @c");
	await expect(list).toBeVisible();
	await ana.mouse.click(5, 5);
	await expect(list).toHaveCount(0);
	await expectChatValue(draft, "Ask @c");
});

test("the @ picker closes when focus leaves the composer", async ({ join, page }) => {
	await enablePlanner(page);
	await stubAvatars(page);
	let ana = await join("ana");
	await join("cy");
	let chat = chatPane(ana);
	let draft = chatInput(chat);
	let list = chat.getByRole("listbox", { name: "Mentions" });

	await draft.fill("Ask @c");
	await expect(list).toBeVisible();

	await chat.getByRole("button", { name: "Send message" }).focus();
	await expect(list).toHaveCount(0);
	await expectChatValue(draft, "Ask @c");
});

test("without a Planner a manually addressed message gets a local notice", async ({ baseURL, page }) => {
	// The document is in a project of the test's own, made by the one person here, so it has no
	// reader `@` could offer: a test document's maker is otherwise `e2e`, whom `@` offers once the
	// document's readers have been read.
	let { repository, writer } = ownProject();
	let room = crypto.randomUUID();
	await createChannel(Number(new URL(baseURL!).port), room, repository, writer("ana"));
	await authenticate(page, writer("ana"), baseURL!);
	await page.goto(documentPath(repository, room));
	await ready(page);
	let chat = chatPane(page);
	let input = chatInput(chat);
	await expect(chat.getByText("Replies are off on this server.", { exact: true })).toBeVisible();
	let readers = page.waitForResponse(response =>
		new URL(response.url()).pathname === `/api/channels/${room}/people`
	);
	await input.fill("@");
	// Nobody is offered once the readers are known, not only before they are.
	await readers;
	await expect(chat.getByRole("listbox", { name: "Mentions" })).toHaveCount(0);
	await input.fill("@chopin are you there?");
	await chat.getByRole("button", { name: "Send message" }).click();
	// The transcript drops the leading mention from what it shows, so find the
	// sent message by what was sent rather than by the draft still on screen.
	await expectChatValue(input, "");
	await expect(chat.locator('[data-chat-raw="@chopin are you there?"]')).toBeVisible();
	let notice = chat.getByText(
		"Replies are off on this server. Your message went to the people here only.",
		{ exact: true },
	);
	await expect(notice).toBeVisible();
	await page.reload();
	await expect(chatInput(chat)).toBeVisible();
	await expect(notice).toHaveCount(0);
});
