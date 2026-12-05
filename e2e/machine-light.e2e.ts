/**
 * The light on Chat's composer follows the server's word of the document's machine, as a pool
 * server says it (`session:runner`) beside the session's own word of its Planner
 * (`session:planner`): it runs while the machine is on its way and the strip says so, the OS chip
 * glows with it, and it goes out the moment the machine is ready or the session can't start.
 */

import { expect, test } from "./room";

import type { Page } from "@playwright/test";

function chatPane(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

function light(page: Page) {
	return chatPane(page).locator(".composer-surface > .machine-light");
}

/**
 * Stands between the page and its server, passing everything through, and lets the test tell the
 * page what a pool server would say of the document's Planner and its runner.
 */
async function poolServer(page: Page) {
	let told = Promise.withResolvers<(frame: Record<string, unknown>) => void>();
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		route.onMessage(message => server.send(message));
		server.onMessage(message => {
			route.send(message);
			if (typeof message === "string" && message.includes('"session:hello"')) {
				told.resolve(frame => route.send(JSON.stringify({ ts: 0, ...frame })));
			}
		});
	});
	return async (frame: Record<string, unknown>) => (await told.promise)(frame);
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

test("the composer's light follows the machine from waiting in line to ready", async ({ join }) => {
	let page = await join("ana");
	let tell = await poolServer(page);
	await page.reload();
	await expect(chatPane(page)).toBeVisible();
	await tell(STARTING);
	await tell(runner("waiting", { position: 2 }));
	let strip = chatPane(page).locator("[data-session-status]");
	await expect(strip).toContainText("Waiting for a machine, 2nd in line");
	await expect(light(page)).toHaveAttribute("data-light", "waiting");
	await expect(chatPane(page).getByRole("button", { name: "Runs on Linux", exact: true }))
		.toHaveAttribute("data-lit", "");

	await tell(runner("starting"));
	await expect(strip).toContainText("Every Linux machine is busy");
	await expect(light(page)).toHaveAttribute("data-light", "starting");

	await tell(runner("connecting"));
	await expect(strip).toContainText("Starting on a machine");
	await expect(light(page)).toHaveAttribute("data-light", "connecting");

	// Attached: the strip goes, the light settles once and goes, and the chip stops glowing.
	await tell({ kind: "session:planner", planner: { state: "attached", login: "ana" } });
	await tell(runner("ready"));
	await expect(strip).toHaveCount(0);
	await expect(light(page)).toHaveCount(0, { timeout: 2_000 });
	await expect(chatPane(page).getByRole("button", { name: "Runs on Linux", exact: true }))
		.not.toHaveAttribute("data-lit", "");
});

test("the composer's light goes out with the strip the moment the session can't start", async ({ join }) => {
	let page = await join("ana");
	let tell = await poolServer(page);
	await page.reload();
	await tell(STARTING);
	await tell(runner("starting"));
	await expect(light(page)).toHaveAttribute("data-light", "starting");
	await tell({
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
	let tell = await poolServer(page);
	await page.reload();
	await tell(STARTING);
	await tell(runner("waiting", { position: 1, reason: "no-machine-for-os" }));
	await expect(chatPane(page).locator('[data-session-status][data-tone="warning"]'))
		.toContainText("This server has no Linux machines yet");
	await expect(light(page)).toHaveCount(0);
});
