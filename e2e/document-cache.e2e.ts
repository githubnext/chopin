/**
 * Opening a document again from the copy this browser kept of it.
 *
 * The copy shows before the server answers, holds nothing the server has not acknowledged, is never
 * sent back as an edit, and belongs to the account that opened it alone.
 */

import { authenticate, content, expect, ready, test } from "./room";
import { createChannel, readSource, seedChannel, testChannelPath } from "./database";

import type { Page, Route, WebSocketRoute } from "@playwright/test";

type Kept = { user: string; channel: string; path: string; bytes: number };

/** The documents kept in this browser, without creating the database where there is none. */
function kept(page: Page): Promise<Kept[]> {
	return page.evaluate(async () => {
		let names = await indexedDB.databases();
		if (!names.some(item => item.name === "chopin-documents")) return [];
		return new Promise<Kept[]>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("error", () => resolve([]));
			request.addEventListener("success", () => {
				let db = request.result;
				let all = db.transaction("entries").objectStore("entries").getAll();
				all.addEventListener("success", () => {
					db.close();
					resolve(
						all.result.map(({ user, channel, path, bytes }: Kept) => ({
							user,
							channel,
							path,
							bytes,
						})),
					);
				});
			});
		});
	});
}

/** Whether a kept state holds `text`, as Yjs encodes a string: its UTF-8 bytes. */
function keptHolds(page: Page, text: string): Promise<boolean> {
	return page.evaluate(text =>
		new Promise<boolean>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("success", () => {
				let db = request.result;
				let all = db.transaction("states").objectStore("states").getAll();
				all.addEventListener("success", () => {
					db.close();
					let needle = new TextEncoder().encode(text);
					resolve(all.result.some(({ state }: { state: Uint8Array }) => {
						outer: for (let at = 0; at + needle.length <= state.length; at++) {
							for (let index = 0; index < needle.length; index++) {
								if (state[at + index] !== needle[index]) continue outer;
							}
							return true;
						}
						return false;
					}));
				});
			});
		}), text);
}

/** Whose the documents kept in this browser are, if anyone's. */
function owner(page: Page): Promise<unknown> {
	return page.evaluate(() =>
		new Promise<unknown>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("error", () => resolve(undefined));
			request.addEventListener("success", () => {
				let db = request.result;
				let owner = db.transaction("meta").objectStore("meta").get("owner");
				owner.addEventListener("success", () => {
					db.close();
					resolve(owner.result);
				});
			});
		})
	);
}

function userId(page: Page): Promise<string> {
	return page.evaluate(async () => (await (await fetch("/api/session")).json()).user.id as string);
}

type Frame = { kind: string; [key: string]: unknown };

function parse(message: string | Buffer): Frame | undefined {
	return typeof message === "string" ? JSON.parse(message) as Frame : undefined;
}

test("a document opened before shows at once, before the server answers, and is not sent back", async ({ join, page, room, seed }) => {
	await seed("# Kept\n\nThe gateway renews the lease every few seconds.\n");
	await join("ana");
	await expect.poll(async () => (await kept(page)).map(item => item.channel)).toEqual([room]);
	let [{ bytes }] = await kept(page);

	let replies: Array<() => void> = [];
	let answered: number[] = [];
	let opens: Frame[] = [];
	let updates = 0;
	await page.routeWebSocket("**/ws?**", (socket: WebSocketRoute) => {
		let server = socket.connectToServer();
		socket.onMessage(message => {
			let frame = parse(message);
			if (frame?.kind === "plan:open") opens.push(frame);
			if (frame?.kind === "plan:update") updates++;
			server.send(message);
		});
		server.onMessage(message => {
			let frame = parse(message);
			if (frame?.kind !== "plan:open") return void socket.send(message);
			answered.push(atob(frame.update as string).length);
			replies.push(() => socket.send(message));
		});
	});
	await page.reload();

	// The kept copy, read-only, while the server's answer is held back.
	await expect(content(page).getByText("The gateway renews the lease every few seconds."))
		.toBeVisible();
	await expect.poll(() => replies.length).toBe(1);
	await expect(page.locator("[data-plan-synced]")).toHaveCount(0);
	await expect(content(page)).toHaveAttribute("contenteditable", "false");
	// The open, asked as the page started, asked only for what the copy lacks, and that was nothing.
	expect(opens).toHaveLength(1);
	expect(opens[0]).toMatchObject({ epoch: expect.any(String), vector: expect.any(String) });
	expect(answered[0]).toBeLessThan(bytes / 10);

	for (let release of replies.splice(0)) release();
	await ready(page);
	await expect(content(page)).toContainText("The gateway renews the lease every few seconds.");
	expect(updates).toBe(0);
});

test("an edit the server never acknowledged is not kept for the next visit", async ({ baseURL, join, page, room, seed }) => {
	await seed("# Kept\n\nAcknowledged text.\n");
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);

	// Edits from here on never reach the server.
	await page.routeWebSocket("**/ws?**", (socket: WebSocketRoute) => {
		let server = socket.connectToServer();
		socket.onMessage(message => {
			if (parse(message)?.kind !== "plan:update") server.send(message);
		});
		server.onMessage(message => socket.send(message));
	});
	await page.reload();
	await ready(page);
	await content(page).getByText("Acknowledged text.").click();
	await page.keyboard.press("End");
	await page.keyboard.type(" Never acknowledged.");
	// Long past the quiet the copy waits for, and past a resend or two.
	await page.waitForTimeout(5_000);
	expect(await keptHolds(page, "Never acknowledged.")).toBe(false);

	// The page warns that an edit is unsaved; leave anyway.
	page.on("dialog", dialog => void dialog.accept());
	await page.reload();
	await ready(page);
	await expect(content(page)).toContainText("Acknowledged text.");
	await expect(content(page)).not.toContainText("Never acknowledged.");
	expect(await readSource(Number(new URL(baseURL!).port), room)).not.toContain(
		"Never acknowledged.",
	);
});

test("signing out deletes every document kept in this browser before the page leaves", async ({ baseURL, join, page, room }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).map(item => item.channel)).toEqual([room]);
	let other = crypto.randomUUID();
	await createChannel(Number(new URL(baseURL!).port), other);
	await seedChannel(Number(new URL(baseURL!).port), other, "# Other\n\nKept too.\n");
	await page.goto(testChannelPath(other));
	await ready(page);
	await expect.poll(async () => (await kept(page)).map(item => item.channel).sort())
		.toEqual([room, other].sort());

	// The sign-in page, which clears again, never loads; and the server ends the session a while
	// before its answer arrives, so the room's connection, refused, reloads the page first.
	await page.route("**/assets/hosted-login-*.js", route => route.abort());
	await page.route("**/auth/logout", async route => {
		let response = await route.fetch();
		await new Promise(resolve => setTimeout(resolve, 500));
		await route.fulfill({ response });
	});
	let left = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
	await page.getByRole("button", { name: "ana", exact: true }).click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	await left;

	await expect.poll(() => kept(page)).toEqual([]);
});

test("signing out during a writer's takeover says it is signing out and leaves once a server has signed out", async ({ join, page }) => {
	await join("ana");
	// The process answering is past its writer lease twice, as during a takeover, before the next
	// writer signs out.
	let refused = 0;
	await page.route("**/auth/logout", async route => {
		if (refused < 2) {
			refused++;
			await route.fulfill({
				status: 503,
				headers: { "retry-after": "1", "content-type": "application/json" },
				body: JSON.stringify({ error: "storage is unavailable" }),
			});
		} else await route.continue();
	});
	let left = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
	await page.getByRole("button", { name: "ana", exact: true }).click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("status").filter({ hasText: "Signing out…" })).toBeVisible();
	await left;
	expect(refused).toBe(2);
	expect(await (await page.request.get("/api/session")).json()).toMatchObject({ user: null });
});

test("signing out on a phone closes the documents sheet to say it is signing out, and pressing it again starts no second sign-out", async ({ join }) => {
	let page = await join("ana", {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	// The process answering is past its writer lease, as during a takeover, until it is let through.
	let asked: number[] = [];
	let through = false;
	await page.route("**/auth/logout", async route => {
		asked.push(Date.now());
		if (through) await route.continue();
		else {
			await route.fulfill({
				status: 503,
				headers: { "retry-after": "1", "content-type": "application/json" },
				body: JSON.stringify({ error: "storage is unavailable" }),
			});
		}
	});
	let signOut = async () => {
		await page.locator(".phone-top-bar").getByRole("button", { name: "Documents", exact: true })
			.click();
		let sheet = page.getByRole("dialog", { name: "Documents" });
		let account = sheet.getByRole("button", { name: "ana", exact: true });
		let signOutButton = page.getByRole("button", { name: "Sign out", exact: true });
		// The sheet opens on its documents, or again on the account choices it last showed.
		await expect(account.or(signOutButton)).toBeVisible();
		if (!await signOutButton.isVisible()) await account.click();
		await signOutButton.click();
		await expect(sheet).toHaveCount(0);
	};
	await signOut();
	await expect(page.getByRole("status").filter({ hasText: "Signing out…" })).toBeVisible();
	await expect.poll(() => asked.length).toBe(2);
	// Pressed again while the first waits: no second sign-out asks the server, so it is still asked
	// once a second, as the one sign-out waits each time.
	await signOut();
	await expect.poll(() => asked.length).toBeGreaterThanOrEqual(5);
	let gaps = asked.slice(1).map((at, index) => at - asked[index]!);
	expect(Math.min(...gaps)).toBeGreaterThan(800);
	let left = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
	through = true;
	await left;
	expect(await (await page.request.get("/api/session")).json()).toMatchObject({ user: null });
});

test("a page open before another tab signed out keeps nothing for the account when its document opens", async ({ join, page }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);
	let path = new URL(page.url()).pathname;

	// Another page of this browser opens the document, its room waiting for its code...
	let late = await page.context().newPage();
	let held: Route[] = [];
	await late.route(/\/assets\/room-workspace-[^/]+\.js$/, route => void held.push(route));
	await late.goto(path);
	await expect.poll(() => held.length).toBeGreaterThan(0);
	// ...while this one signs out, the server not having ended the session yet.
	let ending: Route[] = [];
	await page.route("**/auth/logout", route => void ending.push(route));
	await page.getByRole("button", { name: "ana", exact: true }).click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	await expect.poll(() => ending.length).toBe(1);
	await expect.poll(() => kept(page)).toEqual([]);

	for (let route of held.splice(0)) await route.continue();
	await ready(late);
	await late.waitForTimeout(500);
	expect(await owner(late)).toBeUndefined();
	await ending[0]!.continue();
});

test("another account signed in to this browser never reads the copy the first kept", async ({ baseURL, join, page, room, seed }) => {
	await seed("# Kept\n\nRead by ana.\n");
	await join("ana");
	let ana = await userId(page);
	await expect.poll(async () => (await kept(page)).map(item => item.user)).toEqual([ana]);

	// Ben signs in to the same browser without ana signing out.
	await authenticate(page, "ben", baseURL!);
	let opens: Frame[] = [];
	page.on("websocket", socket => {
		socket.on("framesent", ({ payload }) => {
			let frame = parse(payload);
			if (frame?.kind === "plan:open") opens.push(frame);
		});
	});
	await page.goto(testChannelPath(room));
	await ready(page);
	let ben = await userId(page);

	// Ben's open asked for the whole document: nothing of ana's was applied first.
	expect(opens[0]).not.toHaveProperty("vector");
	await expect.poll(async () => (await kept(page)).map(item => item.user)).toEqual([ben]);
});

test("a document deleted while open takes its copy with it", async ({ join, page, room }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);
	let creator = await join("e2e");

	await creator.evaluate(
		async id => void await fetch(`/api/channels/${encodeURIComponent(id)}`, { method: "DELETE" }),
		room,
	);

	await expect(page.getByText("No document open", { exact: true })).toBeVisible();
	await expect.poll(async () => (await kept(page)).length).toBe(0);
});

test("a room that refuses the reader before it answers takes the copy it showed with it", async ({ join, page, seed }) => {
	await seed("# Kept\n\nNo longer this reader's to read.\n");
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);

	// The room's connection is refused, and the server says why when asked.
	await page.routeWebSocket("**/ws?**", (socket: WebSocketRoute) => void socket.close());
	await page.route("**/ws?**", route =>
		route.request().headers()["x-chopin-socket-probe"] === "1"
			? route.fulfill({
				status: 403,
				headers: { "x-chopin-refusal": "1" },
				body: "You no longer have access to this document.",
			})
			: route.continue());
	await page.reload();

	await expect.poll(async () => (await kept(page)).length).toBe(0);
	await expect(page.getByText("No longer this reader's to read.")).toHaveCount(0);
});

test("a document refused at another way of writing its address takes its copy with it", async ({ join, page }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);
	let [{ path }] = await kept(page);
	let [, documents, owner, repository, ...rest] = path!.split("/");
	let shouted = ["", documents, owner!.toUpperCase(), repository!.toUpperCase(), ...rest].join("/");

	await page.route(
		"**/api/repositories/*/*/documents/*",
		route => route.fulfill({ status: 404, json: { error: "not found" } }),
	);
	await page.goto(`${shouted}/`);

	await expect.poll(async () => (await kept(page)).length).toBe(0);
});

test("a child asked for under a document that is refused takes the document's copy with it", async ({ join, page }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);
	let [{ path }] = await kept(page);

	await page.route(
		"**/api/repositories/*/*/documents/*",
		route => route.fulfill({ status: 403, json: { error: "refused" } }),
	);
	await page.goto(`${path}/children/notes`);

	await expect.poll(async () => (await kept(page)).length).toBe(0);
});

test("a document refused at its channel address takes its copy with it", async ({ join, page, room }) => {
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);

	await page.route(
		`**/api/channels/${room}`,
		route => route.fulfill({ status: 404, json: { error: "not found" } }),
	);
	await page.goto(`/channels/${room}`);

	await expect.poll(async () => (await kept(page)).length).toBe(0);
});

test("a document refused in one tab is kept again by no other tab", async ({ baseURL, join, page, room, seed }) => {
	await seed("# Kept\n\nOpen in two tabs.\n");
	await join("ana");
	await expect.poll(async () => (await kept(page)).length).toBe(1);

	// Another tab asks for the document and the server refuses it there first.
	let other = await page.context().newPage();
	await other.route(
		"**/api/repositories/*/*/documents/*",
		route => route.fulfill({ status: 403, json: { error: "forbidden" } }),
	);
	await other.goto(testChannelPath(room));
	await expect.poll(async () => (await kept(page)).length).toBe(0);

	// The first tab has not heard; someone's edit would have it keep the document a moment later.
	let writer = await join("ben");
	await content(writer).click();
	await writer.keyboard.type("Written after the refusal.");
	await expect.poll(() => readSource(Number(new URL(baseURL!).port), room)).toContain(
		"Written after the refusal.",
	);
	await expect(content(page)).toContainText("Written after the refusal.");
	await page.waitForTimeout(4_000);

	expect(await kept(page)).toEqual([]);
});

test("a browser that keeps no site data still opens documents", async ({ join, page, seed }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "indexedDB", {
			get() {
				throw new DOMException(
					"The user denied permission to access the database.",
					"SecurityError",
				);
			},
		});
	});
	await seed("# Kept\n\nOpened without storage.\n");
	await join("ana");
	await expect(content(page)).toContainText("Opened without storage.");
	await page.reload();
	await ready(page);
	await expect(content(page)).toContainText("Opened without storage.");
});
