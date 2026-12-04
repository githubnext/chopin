import { chatInput, expectChatValue } from "./chat-input";
import { readSource, seedLinkedChildChannel } from "./database";
import { PULL_REQUESTS } from "./harness/fixtures";
import { expect, openIsolatedRoom, ready, test } from "./room";
import type { BrowserContext, Page } from "@playwright/test";
import type { Chat } from "../packages/protocol/index";

// People a test brings in only so that its sender is not alone, closed when it ends.
let cleanup: Array<() => Promise<void>> = [];
test.afterEach(async () => {
	for (let close of cleanup.splice(0)) await close();
});

type Seen = { at: number; connection: number; frame: Chat.Outgoing };
type Sent = { at: number; connection: number; frame: Chat.Incoming };

function pane(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

async function record(
	scope: Page | BrowserContext,
	loseFirstAcknowledgement = false,
	/** The connection is cut as the first send is made, before the server has read it. */
	loseFirstRequest = false,
) {
	let seen: Seen[] = [];
	let sent: Sent[] = [];
	let connections = 0;
	await scope.routeWebSocket("**/ws?**", route => {
		let connection = ++connections;
		let server = route.connectToServer();
		route.onMessage(message => {
			if (typeof message === "string") {
				let frame = JSON.parse(message) as Chat.Incoming;
				if (frame.kind.startsWith("chat:")) sent.push({ at: Date.now(), connection, frame });
				if (frame.kind === "chat:send" && loseFirstRequest) {
					loseFirstRequest = false;
					server.close();
					route.close();
					return;
				}
			}
			server.send(message);
		});
		server.onMessage(message => {
			if (typeof message === "string") {
				let frame = JSON.parse(message) as Chat.Outgoing;
				if (frame.kind.startsWith("chat:")) seen.push({ at: Date.now(), connection, frame });
				if (frame.kind === "chat:send" && loseFirstAcknowledgement) {
					loseFirstAcknowledgement = false;
					server.close();
					route.close();
					return;
				}
			}
			route.send(message);
		});
	});
	return {
		seen,
		sent,
		loseNextAcknowledgement: () => loseFirstAcknowledgement = true,
		starts: () => {
			// Title jobs share state frames and chopin's name, but never answer in Chat: a turn of
			// chopin's own counts once it has, from its first frame. Response updates repeat its ID.
			let turns = new Map<string, { at: number; turn: Chat.Turn }>();
			let answered = new Set<string>();
			for (let item of seen) {
				if (item.frame.kind !== "chat:state" || !item.frame.busy || !item.frame.turn) continue;
				let turn = item.frame.turn;
				if (turn.responded) answered.add(turn.id);
				if (!turns.has(turn.id)) turns.set(turn.id, { at: item.at, turn });
			}
			return [...turns.values()].filter(({ turn }) =>
				turn.handle !== "chopin" || answered.has(turn.id)
			);
		},
		histories: () => seen.flatMap(item => item.frame.kind === "chat:history" ? [item.frame] : []),
		sends: () => sent.flatMap(item => item.frame.kind === "chat:send" ? [item.frame] : []),
		pacing: () => sent.filter(item => item.frame.kind === "chat:pacing"),
		composing: () =>
			sent.filter(item => item.frame.kind === "chat:pacing" || item.frame.kind === "chat:typing"),
	};
}

async function send(page: Page, text: string) {
	let input = chatInput(pane(page));
	await input.fill(text);
	await input.press("Enter");
	await expectChatValue(input, "");
	await expect(pane(page).getByText(text.replace(/^@chopin\s*/, ""), { exact: true }))
		.toBeVisible();
}

async function reply(page: Page) {
	await expect(pane(page).getByText(PULL_REQUESTS[0]!.title, { exact: false })).toBeVisible();
}

const ALONE = "Message chopin";
const TEAM = "Message the team, or @chopin to ask";

test(
	"alone, every message is answered at once as if it named chopin, and the draft says so",
	async ({ join, page, seed }, info) => {
		await seed("# Conversational initiative\n\nCompare export formats for a small pilot.\n");
		let frames = await record(page);
		await join("ana");
		await expect(pane(page).getByRole("button", { name: /automatic participation/ }))
			.toHaveCount(0);
		let input = chatInput(pane(page));
		await expect(input).toHaveAttribute("data-placeholder", ALONE);
		await page.screenshot({ path: info.outputPath("alone-hint.png") });
		let sent = Date.now();
		await send(page, "Thanks, that is clear.");
		// Sent to the room, as typed, and taken to chopin as a mention would be: its turn is ana's, and
		// it starts with no wait for silence and no judgment.
		expect(frames.sends().at(-1)).toMatchObject({ to: "room", text: "Thanks, that is clear." });
		await expect.poll(() => frames.starts().length).toBe(1);
		expect(frames.starts()[0]!.turn.handle).toBe("ana");
		expect(frames.starts()[0]!.at - sent).toBeLessThan(900);
		await reply(page);
		await expect.poll(() => frames.seen.findLast(item => item.frame.kind === "chat:state")?.frame)
			.toMatchObject({ busy: false });
		await send(page, "Can you compare the export approaches for this small pilot?");
		await expect(pane(page).getByText(PULL_REQUESTS[0]!.title, { exact: false })).toHaveCount(2);
		await expect.poll(() => frames.starts().length).toBe(2);
		expect(frames.starts()[1]!.turn.handle).toBe("ana");
		await page.screenshot({ path: info.outputPath("initiative-contribution.png"), fullPage: true });
		await page.waitForTimeout(1800);
		expect(frames.starts()).toHaveLength(2);
	},
);

test("a second person switches the draft back at once and the room's rules apply until they leave", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Second person\n\nCompare export formats for a small pilot.\n");
	let frames = await record(page);
	await join("ana");
	let input = chatInput(pane(page));
	await expect(input).toHaveAttribute("data-placeholder", ALONE);
	// Joining while chopin answers leaves that turn to finish.
	await send(page, "SLOW-LIVE show your work");
	await expect.poll(() => frames.starts().length).toBe(1);
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	try {
		await expect(input).toHaveAttribute("data-placeholder", TEAM);
		await expect(chatInput(pane(peer.page))).toHaveAttribute("data-placeholder", TEAM);
		await expect.poll(
			() => frames.seen.findLast(item => item.frame.kind === "chat:state")?.frame,
			{ timeout: 20000 },
		).toMatchObject({ busy: false });
		expect(frames.starts()).toHaveLength(1);
		let sent = Date.now();
		await send(page, "INITIATIVE-USEFUL second: compare the export approaches.");
		expect(frames.sends().at(-1)).toMatchObject({ to: "room" });
		// Now automatic participation waits for silence and asks the judge before chopin answers.
		await reply(page);
		await expect.poll(() => frames.starts().length).toBe(2);
		expect(frames.starts()[1]!.turn.handle).toBe("chopin");
		expect(frames.starts()[1]!.at - sent).toBeGreaterThanOrEqual(1400);
	} finally {
		await peer.close();
	}
	// chopin answered, and the person who was here has gone: ana is alone again.
	await expect(input).toHaveAttribute("data-placeholder", ALONE);
});

test("two active humans get a silence window, renewed typing holds it, and blur releases it", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Group initiative\n\nCompare export formats for a small pilot.\n");
	let frames = await record(page);
	await join("ana");
	let peerFrames: Awaited<ReturnType<typeof record>> | undefined;
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {}, async context => {
		peerFrames = await record(context);
	});
	try {
		await send(peer.page, "We are discussing export formats.");
		await send(page, "INITIATIVE-USEFUL group: compare the export approaches.");
		let input = chatInput(pane(peer.page));
		let typingStart = peerFrames!.pacing().length;
		await input.pressSequentially("I am still considering this", { delay: 140 });
		expect(frames.starts()).toHaveLength(0);
		let active = peerFrames!.pacing().slice(typingStart).filter(item =>
			item.frame.kind === "chat:pacing" && item.frame.active
		);
		expect(active.length).toBeGreaterThanOrEqual(2);
		for (let index = 1; index < active.length; index++) {
			expect(active[index]!.at - active[index - 1]!.at).toBeGreaterThanOrEqual(1900);
		}
		expect(peerFrames!.composing().every(item => !Object.hasOwn(item.frame, "text"))).toBe(true);
		await input.blur();
		await expect.poll(() => peerFrames!.pacing().at(-1)?.frame).toMatchObject({ active: false });
		let stopped = peerFrames!.pacing().at(-1)!.at;
		await reply(page);
		expect(frames.starts()).toHaveLength(1);
		expect(frames.starts()[0]!.at - stopped).toBeGreaterThanOrEqual(2850);
		await expectChatValue(input, "I am still considering this");
	} finally {
		await peer.close();
	}
});

test("a direct @chopin request starts while another human types and cancels the pending opportunity", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Direct initiative\n\nCompare export formats for a small pilot.\n");
	let frames = await record(page);
	await join("ana");
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	try {
		await send(peer.page, "We are discussing export formats.");
		await send(page, "INITIATIVE-USEFUL pending: compare the export approaches.");
		await chatInput(pane(peer.page)).fill("I am still typing");
		await send(page, "@chopin read the document and latest pull request now");
		await reply(page);
		expect(frames.starts()).toHaveLength(1);
		expect(frames.starts()[0]!.turn.handle).toBe("ana");
		let direct = frames.sent.find(item =>
			item.frame.kind === "chat:send" && item.frame.to === "planner"
		)!;
		expect(frames.starts()[0]!.at - direct.at).toBeLessThan(900);
		await chatInput(pane(peer.page)).blur();
		await page.waitForTimeout(1800);
		expect(frames.starts()).toHaveLength(1);
	} finally {
		await peer.close();
	}
});

test("losing a send acknowledgement and retrying after reconnect never duplicates the message or initiative", async ({ join, page, seed }) => {
	await seed("# Reconnected initiative\n\nCompare export formats for a small pilot.\n");
	let frames = await record(page, true);
	await join("ana");
	let text = "INITIATIVE-USEFUL retry: compare the export approaches.";
	await chatInput(pane(page)).fill(text);
	await chatInput(pane(page)).press("Enter");
	await expect.poll(() => frames.histories().length).toBeGreaterThanOrEqual(2);
	await expectChatValue(chatInput(pane(page)), text);
	await expect(pane(page).getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
	await chatInput(pane(page)).press("Enter");
	await expectChatValue(chatInput(pane(page)), "");
	expect(frames.sends()).toHaveLength(2);
	expect(frames.sends()[1]!.requestId).toBe(frames.sends()[0]!.requestId);
	await expect(pane(page).getByText(text.replace(/^@chopin\s*/, ""), { exact: true })).toHaveCount(
		1,
	);
	await page.waitForTimeout(2200);
	expect(frames.starts().length).toBeLessThanOrEqual(1);
	let count = frames.starts().length;
	await chatInput(pane(page)).fill("Keep this unsent draft after reconnect.");
	// What the page says once reloaded comes on a connection of its own: typing the draft may still
	// be told on the one before it, however late.
	let before = frames.sent.at(-1)!.connection;
	await page.reload();
	await ready(page);
	await expect.poll(() => frames.histories().length).toBeGreaterThanOrEqual(3);
	await expectChatValue(chatInput(pane(page)), "Keep this unsent draft after reconnect.");
	await page.waitForTimeout(1800);
	expect(frames.starts()).toHaveLength(count);
	expect(frames.histories().at(-1)!.entries.filter(entry => entry.text === text)).toHaveLength(1);
	expect(
		frames.composing().filter(item =>
			item.connection > before
			&& (item.frame.kind === "chat:pacing" || item.frame.kind === "chat:typing")
			&& item.frame.active
		),
	).toHaveLength(0);
});

test("losing a child send acknowledgement then returning to the root and reloading preserves retry context", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Reconnected initiative\n\nCompare export formats for a small pilot.\n");
	let title = `Retry child ${room.slice(0, 8)}`;
	let child = await seedLinkedChildChannel(
		Number(new URL(baseURL!).port),
		room,
		crypto.randomUUID(),
		title,
		`# ${title}\n\nOriginal finding.\n`,
	);
	// A second person is there, so an ordinary message is the room's (alone, it would be chopin's).
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	cleanup.push(peer.close);
	let frames = await record(page, true);
	await join("ana");
	await page.getByRole("link", { name: `#${title}`, exact: true }).click();
	let surface = page.getByRole("region", { name: `Child document: ${title}` });
	await expect(surface.getByText("Original finding.", { exact: true })).toBeVisible();
	let text = "INITIATIVE-USEFUL retry: compare the export approaches.";
	await chatInput(pane(page)).fill(text);
	await chatInput(pane(page)).press("Enter");
	await expect.poll(() => frames.histories().length).toBeGreaterThanOrEqual(2);
	await page.getByRole("button", { name: "Back to Reconnected initiative", exact: true }).click();
	await expect(surface).toBeHidden();
	await page.reload();
	await ready(page);
	await expect.poll(() => frames.histories().length).toBeGreaterThanOrEqual(3);
	await chatInput(pane(page)).press("Enter");
	await expectChatValue(chatInput(pane(page)), "");
	expect(frames.sends()).toHaveLength(2);
	expect(frames.sends()[1]!.requestId).toBe(frames.sends()[0]!.requestId);
	expect(frames.sends().every(frame => frame.focus === child.id)).toBe(true);
	await expect(pane(page).getByText(text.replace(/^@chopin\s*/, ""), { exact: true })).toHaveCount(
		1,
	);
	await page.waitForTimeout(2200);
	expect(frames.starts()).toHaveLength(0);
	let count = frames.starts().length;
	await chatInput(pane(page)).fill("Keep this unsent draft after reconnect.");
	// What the page says once reloaded comes on a connection of its own: typing the draft may still
	// be told on the one before it, however late.
	let before = frames.sent.at(-1)!.connection;
	await page.reload();
	await ready(page);
	await expect.poll(() => frames.histories().length).toBeGreaterThanOrEqual(4);
	await expectChatValue(chatInput(pane(page)), "Keep this unsent draft after reconnect.");
	await page.waitForTimeout(1800);
	expect(frames.starts()).toHaveLength(count);
	expect(frames.histories().at(-1)!.entries.filter(entry => entry.text === text)).toHaveLength(1);
	expect(
		frames.composing().filter(item =>
			item.connection > before
			&& (item.frame.kind === "chat:pacing" || item.frame.kind === "chat:typing")
			&& item.frame.active
		),
	).toHaveLength(0);
});

test("a mentioned request keeps its prepared destination after a lost request and reload, and a lost acknowledgement leaves a room message to be sent again", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Retried direct request\n\nCompare export formats for a small pilot.\n");
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	cleanup.push(peer.close);
	let frames = await record(page, false, true);
	await join("ana");
	let input = chatInput(pane(page));
	let text = "@chopin Compare the document and latest pull request";
	await input.fill(text);
	await input.press("Enter");
	// The connection is cut before the server reads it: the message is in the Chat, waiting to
	// send, and the composer is free, not holding it.
	await expectChatValue(input, "");
	await expect(pane(page).getByText(text.replace(/^@chopin\s*/, ""), { exact: true })).toHaveCount(
		1,
	);
	await page.reload();
	await ready(page);
	// The browser's outbox kept it across the reload, and it goes out again by itself, as it was.
	await expect.poll(() => frames.sends().length).toBe(2);
	await expectChatValue(input, "");
	let [first, retry] = frames.sends();
	expect(first).toMatchObject({ text, to: "planner" });
	expect(retry).toMatchObject({
		requestId: first!.requestId,
		text: first!.text,
		to: first!.to,
	});
	expect(retry!.focus).toBe(first!.focus);
	expect(retry!.references).toEqual(first!.references);
	await expect(pane(page).getByText(text.replace(/^@chopin\s*/, ""), { exact: true })).toHaveCount(
		1,
	);
	await reply(page);
	await page.waitForTimeout(1800);
	expect(frames.starts().length).toBeLessThanOrEqual(1);
	let next = "Compare the export options for an updated brief";
	let before = frames.histories().length;
	frames.loseNextAcknowledgement();
	await input.fill(next);
	await input.press("Enter");
	await expect.poll(() => frames.histories().length).toBeGreaterThan(before);
	await page.reload();
	await ready(page);
	await expect.poll(() => frames.histories().length).toBeGreaterThan(before + 1);
	await expectChatValue(input, next);
	await input.fill(`${next}, including Markdown`);
	await input.press("Enter");
	await expectChatValue(input, "");
	expect(frames.sends()).toHaveLength(4);
	let [interrupted, edited] = frames.sends().slice(2);
	expect(edited).toMatchObject({ text: `${next}, including Markdown`, to: "room" });
	expect(edited!.requestId).not.toBe(interrupted!.requestId);
});

test("a mentioned request whose acknowledgement is lost after the server took it is in the Chat once and answered once, across the reconnect and across a reload", async ({ join, page, seed }) => {
	await seed("# Lost acknowledgement\n\nCompare export formats for a small pilot.\n");
	let frames = await record(page, true);
	await join("ana");
	let input = chatInput(pane(page));
	let text = "@chopin Compare the document and latest pull request";
	let shown = text.replace(/^@chopin\s*/, "");
	let histories = frames.histories().length;
	await input.fill(text);
	await input.press("Enter");
	// The server has it and its acknowledgement went with the connection: the message is in the
	// Chat, the composer is free, and when the page is back what it sent is not sent twice.
	await expectChatValue(input, "");
	await expect(pane(page).getByText(shown, { exact: true })).toHaveCount(1);
	await expect.poll(() => frames.histories().length).toBeGreaterThan(histories);
	await reply(page);
	await expect(pane(page).getByText(shown, { exact: true })).toHaveCount(1);
	// Answered once, and not again: the connection was cut as the acknowledgement was sent, so
	// whether the page saw the turn begin depends on whether it was back by then, and is not what
	// counts, as after a reload below.
	let answers = pane(page).getByText(PULL_REQUESTS[0]!.title, { exact: false });
	await expect(answers).toHaveCount(1);
	await page.waitForTimeout(1800);
	await expect(answers).toHaveCount(1);
	let ids = new Set(frames.sends().map(item => item.requestId));
	expect(ids.size).toBe(1);
	expect(frames.histories().at(-1)!.entries.filter(entry => entry.text === shown)).toHaveLength(1);

	// The same across a reload, taken as the acknowledgement is lost.
	let next = "Compare the export options for an updated brief";
	histories = frames.histories().length;
	frames.loseNextAcknowledgement();
	await input.fill(`@chopin ${next}`);
	await input.press("Enter");
	await expectChatValue(input, "");
	await page.reload();
	await ready(page);
	await expect.poll(() => frames.histories().length).toBeGreaterThan(histories);
	await expect(pane(page).getByText(next, { exact: true })).toHaveCount(1);
	await expectChatValue(input, "");
	// One more reply, and no third: the page was reloading when the second turn began, so what it
	// saw of the turn starting is not what counts.
	let replies = pane(page).getByText(PULL_REQUESTS[0]!.title, { exact: false });
	await expect(replies).toHaveCount(2);
	await page.waitForTimeout(1800);
	await expect(replies).toHaveCount(2);
	expect(frames.histories().at(-1)!.entries.filter(entry => entry.text === next)).toHaveLength(1);
	let sentNext = frames.sends().filter(item => item.text.includes(next));
	expect(new Set(sentNext.map(item => item.requestId)).size).toBe(1);
});

test("a Planner reply after a pending human message prevents a second automatic turn", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Racing initiative\n\nCompare export formats for a small pilot.\n");
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	cleanup.push(peer.close);
	let frames = await record(page);
	await join("ana");
	await send(page, "@chopin SLOW-LIVE show your work");
	await expect.poll(() => frames.starts().length).toBe(1);
	await send(page, "INITIATIVE-USEFUL race: compare the export approaches.");
	await expect.poll(() =>
		frames.seen.some(item =>
			item.frame.kind === "chat:tool" && item.frame.activity.name === "read_plan"
			&& item.frame.activity.status === "done"
		)
	).toBe(true);
	expect(frames.starts()).toHaveLength(1);
	await expect.poll(
		() => frames.seen.findLast(item => item.frame.kind === "chat:state")?.frame,
		{ timeout: 20000 },
	).toMatchObject({ busy: false });
	await page.waitForTimeout(3500);
	expect(frames.starts()).toHaveLength(1);
});

test("ordinary child discussion stays quiet while natural direct requests preserve focus", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Focused initiative root\n\nCompare export formats for a small pilot.\n");
	let title = `Focused child ${room.slice(0, 8)}`;
	let port = Number(new URL(baseURL!).port);
	let child = await seedLinkedChildChannel(
		port,
		room,
		crypto.randomUUID(),
		title,
		`# ${title}\n\nOriginal finding.\n`,
	);
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	cleanup.push(peer.close);
	let frames = await record(page);
	await join("ana");
	await page.getByRole("link", { name: `#${title}`, exact: true }).click();
	let surface = page.getByRole("region", { name: `Child document: ${title}` });
	await expect(surface.getByText("Original finding.", { exact: true })).toBeVisible();
	await send(page, "INITIATIVE-USEFUL focused child: compare the export approaches.");
	expect(frames.sends().at(-1)).toMatchObject({ to: "room", focus: child.id });
	await page.waitForTimeout(2200);
	expect(frames.starts()).toHaveLength(0);
	await send(page, "Chopin, can you CHILD-EDIT add a note to this report?");
	await expect(surface.getByText("Planner note from the root Chat.", { exact: true }))
		.toBeVisible();
	expect(frames.sends().at(-1)).toMatchObject({ to: "room", focus: child.id });
	await expect.poll(() => readSource(port, child.id)).toContain("Planner note from the root Chat.");
	expect(await readSource(port, room)).not.toContain("Planner note");
	await page.getByRole("button", { name: "Back to Focused initiative root", exact: true }).click();
	await expect(surface).toBeHidden();
	await send(page, "INITIATIVE-USEFUL returned root: compare the export approaches.");
	expect(frames.sends().at(-1)?.focus).toBeUndefined();
	await reply(page);
	expect(frames.starts()).toHaveLength(2);
	expect(frames.starts().at(-1)!.turn.handle).toBe("chopin");
});

test("plain-language direct requests get a prompt reply", async ({ baseURL, browser, join, page, room, seed }) => {
	await seed("# Direct conversation\n\nCompare export formats.\n");
	let frames = await record(page);
	await join("ana");
	let peer = await openIsolatedRoom(browser, baseURL!, room, "bo", {});
	try {
		await send(peer.page, "We are discussing export formats.");
		let sent = Date.now();
		await send(page, "Chopin, can you compare the export approaches?");
		await expect.poll(() => frames.starts().length).toBe(1);
		expect(frames.starts()[0]!.at - sent).toBeLessThan(2850);
		await reply(page);
		await page.waitForTimeout(3500);
		expect(frames.starts()).toHaveLength(1);
	} finally {
		await peer.close();
	}
});
