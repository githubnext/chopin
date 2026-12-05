/**
 * The light on Chat's composer follows the server's word of the document's machine, as a pool
 * server says it (`session:runner`) beside the session's own word of its Planner
 * (`session:planner`), but only after the person's own ask from this page: a message to chopin, a
 * comment sent to chopin, or Build. Opening the document, a reconnect or an edit never lights it.
 * It runs while the machine is on its way and the strip says so, the OS chip glows with it, and it
 * goes out the moment the machine is ready, the session can't start or the room loses its socket.
 */

import { failedBuild } from "./build-seed";
import { chatInput, fillChat } from "./chat-input";
import { content, expect, test } from "./room";

import type { Page, WebSocketRoute } from "@playwright/test";
import type { Graph } from "../apps/server/src/tasks/graphs";

function chatPane(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

function light(page: Page) {
	return chatPane(page).locator(".composer-surface > .machine-light");
}

/**
 * Stands between the page and its server, passing everything through, and lets the test tell the
 * page what a pool server would say of the document's Planner and its runner, on the connection
 * the page has now, or drop that connection.
 */
async function poolServer(page: Page, { refuseSends = false } = {}) {
	let hellos = 0;
	let latest: { route: WebSocketRoute; tell: (frame: Record<string, unknown>) => void } | undefined;
	let greeted = Promise.withResolvers<void>();
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		route.onMessage(message => {
			// A server that turns every message to chopin away, as a full line does.
			if (refuseSends && typeof message === "string" && message.includes('"kind":"chat:send"')) {
				let { rid } = JSON.parse(message) as { rid: string };
				route.send(JSON.stringify({
					kind: "session:error",
					ts: 0,
					rid,
					message: "chopin has too many messages waiting. Try again once it has answered some.",
					code: "queue-full",
				}));
				return;
			}
			server.send(message);
		});
		server.onMessage(message => {
			route.send(message);
			if (typeof message === "string" && message.includes('"session:hello"')) {
				hellos++;
				latest = { route, tell: frame => route.send(JSON.stringify({ ts: 0, ...frame })) };
				greeted.resolve();
			}
		});
	});
	return {
		tell: async (frame: Record<string, unknown>) => {
			await greeted.promise;
			latest!.tell(frame);
		},
		drop: () => latest!.route.close(),
		hellos: () => hellos,
	};
}

const STARTING = {
	kind: "session:planner",
	planner: { state: "starting", login: "ana", pool: true },
};
const runner = (phase: string, extra: Record<string, unknown> = {}) => ({
	kind: "session:runner",
	os: "linux",
	fixed: true,
	phase,
	...extra,
});

/** Opens the document behind a pool server whose machine is starting, with nothing asked yet. */
async function openWhileStarting(join: (handle: string) => Promise<Page>) {
	let page = await join("ana");
	let server = await poolServer(page);
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await expect(chatPane(page).locator("[data-session-status]"))
		.toContainText("Every Linux machine is busy");
	return { page, server };
}

/** Sends chopin a message from Chat's composer: the person's own ask. */
async function ask(page: Page) {
	let input = chatInput(chatPane(page));
	await fillChat(input, "@chopin Plan the sync setting");
	await input.press("Enter");
}

/**
 * Every value the composer's edge changes to from now on (`none` when it has no light), so a
 * light or ring that came and went between two reads is seen.
 */
async function watchLight(page: Page) {
	await chatPane(page).evaluate(root => {
		let seen: string[] = [];
		(window as unknown as { lightSeen: string[] }).lightSeen = seen;
		let value = () =>
			root.querySelector(".composer-surface > .machine-light")?.getAttribute("data-light")
				?? "none";
		let last = value();
		new MutationObserver(() => {
			let now = value();
			if (now !== last) seen.push(now);
			last = now;
		}).observe(root, {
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

test("opening a document while its machine starts shows no light until the person sends chopin a message", async ({ join }) => {
	let { page, server } = await openWhileStarting(join);
	await watchLight(page);
	await page.waitForTimeout(1_000);
	await expect(light(page)).toHaveCount(0);
	expect(await lightSeen(page)).toEqual([]);
	// The first message is the person's own ask: the light follows the machine from then on.
	await ask(page);
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await server.tell(runner("connecting"));
	await expect(light(page)).toHaveAttribute("data-light", "connecting");
});

test("editing the document while its machine starts shows no light", async ({ join }) => {
	let { page } = await openWhileStarting(join);
	await watchLight(page);
	await content(page).locator("p, h1").first().click();
	await page.keyboard.type(" edited");
	await page.waitForTimeout(1_000);
	await expect(light(page)).toHaveCount(0);
	expect(await lightSeen(page)).toEqual([]);
});

test("a reconnect while the machine starts shows no light when nothing was asked", async ({ join }) => {
	let { page, server } = await openWhileStarting(join);
	await watchLight(page);
	let before = server.hellos();
	await server.drop();
	await expect.poll(() => server.hellos(), { timeout: 30_000 }).toBeGreaterThan(before);
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await page.waitForTimeout(1_000);
	await expect(light(page)).toHaveCount(0);
	expect(await lightSeen(page)).toEqual([]);
});

test("after the person's message the composer's light follows the machine from waiting in line to ready", async ({ join }) => {
	let page = await join("ana");
	let server = await poolServer(page);
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await ask(page);
	await server.tell(STARTING);
	await server.tell(runner("waiting", { position: 2 }));
	let strip = chatPane(page).locator("[data-session-status]");
	await expect(strip).toContainText("Waiting for a machine, 2nd in line");
	await expect(light(page)).toHaveAttribute("data-light", "waiting");
	await expect(chatPane(page).getByRole("button", { name: "Runs on Linux", exact: true }))
		.toHaveAttribute("data-lit", "");

	await server.tell(runner("starting"));
	await expect(strip).toContainText("Every Linux machine is busy");
	await expect(light(page)).toHaveAttribute("data-light", "starting");

	await server.tell(runner("connecting"));
	await expect(strip).toContainText("Starting on a machine");
	await expect(light(page)).toHaveAttribute("data-light", "connecting");

	// Attached: the strip goes, the light settles once and goes, and the chip stops glowing.
	await server.tell({ kind: "session:planner", planner: { state: "attached", login: "ana" } });
	await server.tell(runner("ready"));
	await expect(strip).toHaveCount(0);
	await expect(light(page)).toHaveCount(0, { timeout: 2_000 });
	await expect(chatPane(page).getByRole("button", { name: "Runs on Linux", exact: true }))
		.not.toHaveAttribute("data-lit", "");
	// The ask ended with it: the machine starting again later, for no ask of the person's, is dark.
	await server.tell({ kind: "session:planner", planner: STARTING.planner });
	await server.tell(runner("starting"));
	await page.waitForTimeout(1_000);
	await expect(light(page)).toHaveCount(0);
});

test("the composer's light goes out with the strip the moment the session can't start", async ({ join }) => {
	let { page, server } = await openWhileStarting(join);
	await ask(page);
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await server.tell({
		kind: "session:planner",
		planner: {
			state: "starting",
			login: "ana",
			pool: true,
			failure: {
				attempts: 2,
				reason: "It didn't start on 2 machines in a row",
				at: new Date().toISOString(),
				code: "start-stalled",
			},
		},
	});
	await expect(chatPane(page).locator('[data-session-status][data-tone="danger"]')).toBeVisible();
	await expect(light(page)).toHaveCount(0);
});

test("no light where the pool has no machine of the document's OS, only the strip's warning", async ({ join }) => {
	let page = await join("ana");
	let server = await poolServer(page);
	await page.reload();
	await ask(page);
	await server.tell(STARTING);
	await server.tell(runner("waiting", { position: 1, reason: "no-machine-for-os" }));
	await expect(chatPane(page).locator('[data-session-status][data-tone="warning"]'))
		.toContainText("This server has no Linux machines yet");
	await expect(light(page)).toHaveCount(0);
});

test("the composer's light goes out the moment the room loses its connection, and stays out until the server speaks again", async ({ join }) => {
	let { page, server } = await openWhileStarting(join);
	await ask(page);
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await watchLight(page);
	let before = server.hellos();
	await server.drop();
	await expect(light(page)).toHaveCount(0, { timeout: 1_000 });
	// Back again: what the room said before the drop is not current, so nothing lights until the
	// server's next word of the runner, for the ask the person made before it.
	await expect.poll(() => server.hellos(), { timeout: 30_000 }).toBeGreaterThan(before);
	await page.waitForTimeout(500);
	await expect(light(page)).toHaveCount(0);
	await server.tell(runner("starting"));
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	expect(await lightSeen(page)).not.toContain("ready");
});

test("a comment sent to chopin lights its reply's edge and the composer's while the machine starts", async ({ join, seed }) => {
	await seed("# Sync\nThe sync interval is five minutes.\n");
	let page = await join("ana");
	let server = await poolServer(page);
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await content(page).locator("p").first().selectText();
	await page.getByRole("button", { name: "Comment on this passage", exact: true }).click();
	let card = page.getByRole("dialog", { name: "New comment" });
	let address = card.getByRole("checkbox", { name: "Send to chopin" });
	if (!await address.isChecked()) await address.check();
	await card.getByRole("textbox", { name: "Comment" }).fill("Can it be one minute?");
	await card.getByRole("button", { name: "Post comment", exact: true }).click();
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await page.getByRole("button", { name: /^Comment on “.*”\. / }).click();
	let thread = page.getByRole("dialog", { name: "Comment thread" });
	await expect(thread.locator(".plan-comment-composer > .machine-light"))
		.toHaveAttribute("data-light", "starting");
	// Ready: both settle and go.
	await server.tell({ kind: "session:planner", planner: { state: "attached", login: "ana" } });
	await server.tell(runner("ready"));
	await expect(light(page)).toHaveCount(0, { timeout: 2_000 });
	await expect(thread.locator(".plan-comment-composer > .machine-light")).toHaveCount(0, {
		timeout: 2_000,
	});
});

test("a refused message is no ask: a start the person didn't get stays dark", async ({ join }) => {
	let page = await join("ana");
	let server = await poolServer(page, { refuseSends: true });
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await ask(page);
	await expect(chatPane(page).getByText(/too many messages waiting/)).toBeVisible();
	await watchLight(page);
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await expect(chatPane(page).locator("[data-session-status]"))
		.toContainText("Every Linux machine is busy");
	await page.waitForTimeout(1_000);
	await expect(light(page)).toHaveCount(0);
	expect(await lightSeen(page)).toEqual([]);
});

/** One approved task, so the document has a build to show. */
function graph(): Graph {
	return {
		versions: [{
			number: 1,
			revision: 1,
			planRevision: 0,
			state: "approved",
			definition: {
				tasks: [{
					id: "sync",
					title: "Bring the sync setting",
					context: "The plan.",
					goal: "The desktop app has the sync interval setting.",
					acceptance: ["The setting is read and written."],
					dependsOn: [],
				}],
			},
		}],
	};
}

test("a queued build this page didn't start stays dark, even after the person sends chopin a message", async ({ join, seed }) => {
	let tasks = graph();
	let { error: _error, ...build } = failedBuild(tasks);
	await seed("# Sync\nThe sync interval is five minutes.\n", { graph: tasks, builds: [build] });
	let page = await join("ana");
	// The build was queued from somewhere else (another tab, or before this page opened).
	await page.route("**/api/channels/*/implementation", async route => {
		if (route.request().method() !== "GET") return route.fallback();
		let response = await route.fetch();
		let snapshot = await response.json();
		await route.fulfill({
			response,
			json: { ...snapshot, build: { ...snapshot.build, state: "queued" } },
		});
	});
	let server = await poolServer(page);
	await page.reload();
	await page.getByRole("group", { name: "Document view", exact: true })
		.getByRole("button", { name: "Build", exact: true })
		.click();
	let card = page.getByRole("region", { name: "Build", exact: true }).locator(".build-card")
		.first();
	await expect(card).toContainText("Queued");
	await ask(page);
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await page.waitForTimeout(1_000);
	await expect(card.locator(".machine-light")).toHaveCount(0);
});

test("Retry on a session that couldn't start is the person's ask: the light follows the new start", async ({ join }) => {
	let page = await join("ana");
	let server = await poolServer(page);
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await server.tell({
		kind: "session:planner",
		planner: {
			state: "starting",
			login: "ana",
			pool: true,
			failure: {
				attempts: 2,
				reason: "It didn't start on 2 machines in a row",
				at: new Date().toISOString(),
				code: "start-stalled",
			},
		},
	});
	let strip = chatPane(page).locator("[data-session-status]");
	await expect(strip).toHaveAttribute("data-tone", "danger");
	await strip.getByRole("button", { name: "Retry", exact: true }).click();
	await server.tell(STARTING);
	await server.tell(runner("starting"));
	await expect(strip).toContainText("Every Linux machine is busy");
	await expect(light(page)).toHaveAttribute("data-light", "starting");
});
