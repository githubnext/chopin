/**
 * A save moves the document's time, and the server tells the room so (`session:channel`) every few
 * keystrokes while someone types. Nothing on the page shows that time; the copies of a document's
 * metadata only compare it to keep the newest. So a frame that changes the time and nothing else
 * renders nothing, where it once rendered the whole room (title bar, Chat, the Decisions pane, the
 * sidebar and the editor's plugins) through the room's state, its host's and the navigation's. A
 * frame that changes what is shown, a new title, still does.
 *
 * React reports each commit to a DevTools hook installed before it loads. A subtree React did not
 * visit keeps the child list of its last render, so the count walks only what each commit touched.
 * The count is the whole page's, so while it is read the sidebar's socket, which other tests' work
 * in the same repository reaches, is held quiet.
 */

import { content, expect, test } from "./room";

import type { Page } from "@playwright/test";

test.use({ viewport: { width: 1440, height: 900 } });

/** Counts the components each commit rendered. */
async function countRenders(page: Page) {
	await page.addInitScript(() => {
		type Fiber = {
			type: unknown;
			flags: number;
			child: Fiber | null;
			sibling: Fiber | null;
			alternate: Fiber | null;
		};
		// React's flag for a component that ran in this commit.
		const PERFORMED = 1;
		let rendered = 0;
		let walk = (first: Fiber | null) => {
			for (let fiber = first; fiber; fiber = fiber.sibling) {
				if (fiber.type && typeof fiber.type !== "string" && fiber.flags & PERFORMED) rendered++;
				if (fiber.child && fiber.child !== fiber.alternate?.child) walk(fiber.child);
			}
		};
		Object.defineProperty(window, "__rendered", { get: () => rendered });
		Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
			value: {
				supportsFiber: true,
				renderers: new Map(),
				inject: () => 1,
				onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current),
				onCommitFiberUnmount() {},
				onPostCommitFiberRoot() {},
				checkDCE() {},
			},
		});
	});
}

const rendered = (page: Page) =>
	page.evaluate(() => (window as unknown as { __rendered: number }).__rendered);

/** Counts the frames the document's socket has handed the page, once the page has handled each. */
async function countFrames(page: Page) {
	await page.addInitScript(() => {
		let handled = 0;
		Object.defineProperty(window, "__frames", { get: () => handled });
		let Native = window.WebSocket;
		window.WebSocket = class extends Native {
			constructor(url: string | URL, protocols?: string | string[]) {
				super(url, protocols);
				if (new URL(url, location.href).pathname !== "/ws") return;
				// Listening first, it hears each frame before the page does; the count moves once the
				// page's own handlers have run, and React's render they scheduled.
				this.addEventListener("message", () => setTimeout(() => handled++));
			}
		};
	});
}

const frames = (page: Page) =>
	page.evaluate(() => (window as unknown as { __frames: number }).__frames);

/** Two frames, so that whatever the last handled frame scheduled has rendered. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		)
	);
}

/** The sidebar's frames that say a repository's documents or decisions changed. */
const OTHERS_WORK = /"kind":"sidebar:(?:catalogue|decisions|cards)"/;

test("a save that moves only the document's time renders nothing", async ({ join, page, seed }) => {
	await countRenders(page);
	// Written from the socket's handler, so read through an object the compiler does not narrow.
	let seen: { told?: Record<string, unknown>; acks: number } = { acks: 0 };
	let tell: ((frame: Record<string, unknown>) => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		tell = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => server.send(message));
		server.onMessage(message => {
			if (typeof message === "string") {
				let frame = JSON.parse(message) as Record<string, unknown>;
				if (frame.kind === "session:channel") seen.told = frame;
				if (frame.kind === "plan:ack") seen.acks++;
			}
			route.send(message);
		});
	});
	// Other tests' work in the same repository reaches every sidebar, and each such change has the
	// sidebar read its lists again a moment later. Nothing here needs those, so none is passed on.
	await page.routeWebSocket("**/ws/sidebar**", route => {
		let server = route.connectToServer();
		route.onMessage(message => server.send(message));
		server.onMessage(message => {
			if (typeof message === "string" && OTHERS_WORK.test(message)) return;
			route.send(message);
		});
	});
	// After the routes: the page's sockets are then the routes' own, which hand it the frames sent here.
	await countFrames(page);
	await seed("# Saves\n\nThe gateway renews the lease every few seconds.\n");
	await join("ana");
	await page.waitForLoadState("networkidle");
	await content(page).getByText("The gateway renews").click();
	await page.keyboard.press("End");
	// Opening told the room its title already; only a save's own frame counts from here. The server
	// tells a save as the next edit arrives, so type until it has.
	delete seen.told;
	for (let letter of " Again.") {
		let acked = seen.acks;
		await page.keyboard.type(letter);
		await expect.poll(() => seen.acks).toBeGreaterThan(acked);
		if (seen.told) break;
	}
	await expect.poll(() => seen.told).toBeDefined();
	let told = seen.told!;
	await settle(page);

	let at = Date.parse(told.updatedAt as string);
	let handled = await frames(page);
	let before = await rendered(page);
	tell!({ ...told, updatedAt: new Date(at + 60_000).toISOString() });
	await expect.poll(() => frames(page)).toBeGreaterThan(handled);
	await settle(page);
	expect(await rendered(page) - before).toBe(0);

	tell!({ ...told, title: "Renamed elsewhere", updatedAt: new Date(at + 120_000).toISOString() });
	await expect(page.getByRole("group", { name: "Document: Renamed elsewhere", exact: true }))
		.toBeVisible();
});

test("a save's time still reaches the sidebar, so an older read of the document loses to it", async ({ join, page, seed }) => {
	// The document is archived and its archiving undone while this reader's socket hears neither:
	// a read of the sidebar's list made in between says archived, at a time between the two, and
	// lands late. The socket then tells the document as it was before, at a newer time.
	let opened: Record<string, unknown> | undefined;
	let tell: ((frame: Record<string, unknown>) => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		tell = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => server.send(message));
		server.onMessage(message => {
			if (typeof message === "string") {
				let frame = JSON.parse(message) as Record<string, unknown>;
				if (frame.kind === "session:hello" || frame.kind === "session:channel") opened = frame;
			}
			route.send(message);
		});
	});
	type Channel = Record<string, unknown>;
	type Rewrite = (channels: Channel[]) => Channel[];
	let held: { release: (rewrite: Rewrite) => Promise<void> }[] = [];
	// Once the late read is let go, every read of the list after it says what it said. The sidebar
	// reads its list again as soon as the late read lands, as its socket began watching the
	// repository while that read was held, and again whenever another test changes the repository's
	// documents; a read without the late read's extra row would take the row away before it is
	// looked for.
	let lateRead: Rewrite | undefined;
	await page.route("**/api/repositories/octo-org/score/channels*", async route => {
		if (route.request().method() !== "GET") return route.fallback();
		let response = await route.fetch();
		let page = await response.json() as { channels: Channel[] };
		let answer = (rewrite: Rewrite) =>
			route.fulfill({ response, json: { ...page, channels: rewrite(page.channels) } });
		if (lateRead) return answer(lateRead);
		await new Promise<void>(resolve => {
			held.push({
				release: async rewrite => {
					await answer(rewrite);
					resolve();
				},
			});
		});
	});
	// After the route: the page's socket is then the route's own, which hands it the frames sent here.
	await countFrames(page);
	let title = `Lease notes ${crypto.randomUUID().slice(0, 8)}`;
	await seed(`# ${title}\n\nThe gateway renews the lease every few seconds.\n`);
	await join("ana");
	await expect(content(page).getByText("The gateway renews")).toBeVisible();
	await expect.poll(() => opened && held.length).toBeTruthy();
	let document = opened!;
	let before = Date.parse(document.updatedAt as string);
	let between = new Date(before + 30_000).toISOString();
	let after = new Date(before + 60_000).toISOString();

	let handled = await frames(page);
	tell!({
		kind: "session:channel",
		ts: 0,
		channelId: document.channelId,
		title: document.title,
		slug: document.slug,
		updatedAt: after,
		descriptionRevision: document.descriptionRevision,
		...(document.description === undefined ? {} : { description: document.description }),
		canManage: document.canManage,
		...(document.fullWidth ? { fullWidth: true } : {}),
	});
	// The page has taken the newer time in before the older read lands.
	await expect.poll(() => frames(page)).toBeGreaterThan(handled);
	// The late read says the document was archived in between, and carries one more document, whose
	// row says the read has been taken in.
	let late = `A read that landed late ${crypto.randomUUID().slice(0, 8)}`;
	let lateRow: Channel | undefined;
	lateRead = channels => {
		let own = channels.find(channel => channel.id === document.channelId);
		lateRow ??= {
			...own,
			id: crypto.randomUUID(),
			slug: `late-${crypto.randomUUID().slice(0, 8)}`,
			title: late,
		};
		return [
			...channels.map(channel =>
				channel === own ? { ...channel, archivedAt: between, updatedAt: between } : channel
			),
			lateRow,
		];
	};
	for (let read of held.splice(0)) await read.release(lateRead);
	let sidebar = page.getByRole("complementary", { name: "Projects" });
	await expect(sidebar.getByRole("link", { name: late, exact: true })).toBeVisible();
	await expect(sidebar.getByRole("link", { name: title, exact: true })).toBeVisible();
	await expect(content(page)).toHaveAttribute("contenteditable", "true");
	await expect(page.locator(".document-archived-status")).toHaveCount(0);
});
