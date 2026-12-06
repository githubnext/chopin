/**
 * The first screen of a document opened before, drawn from this browser's copy before the editor is
 * built: shown only to the account that kept it, as soon as the session names that account, inert,
 * and taken down when the editor shows the document, or at once, with its copy, when the server
 * refuses the document.
 */

import AxeBuilder from "@axe-core/playwright";

import { authenticate, content, expect, ready, test } from "./room";
import { createChannel, seedChannel, testChannelPath, titleChannel } from "./database";

import type { Page, Route } from "@playwright/test";

/** Whether this browser keeps a first screen for a document. */
function screenKept(page: Page): Promise<boolean> {
	return page.evaluate(async () => {
		let names = await indexedDB.databases();
		if (!names.some(item => item.name === "chopin-documents")) return false;
		return new Promise<boolean>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("error", () => resolve(false));
			request.addEventListener("success", () => {
				let db = request.result;
				let all = db.transaction("states").objectStore("states").getAll();
				all.addEventListener("success", () => {
					db.close();
					resolve(all.result.some(({ screen }: { screen?: unknown }) => !!screen));
				});
			});
		});
	});
}

/** The address this browser's copy of a document was last kept at. */
function keptPath(page: Page): Promise<string | undefined> {
	return page.evaluate(() =>
		new Promise<string | undefined>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("error", () => resolve(undefined));
			request.addEventListener("success", () => {
				let db = request.result;
				let all = db.transaction("entries").objectStore("entries").getAll();
				all.addEventListener("success", () => {
					db.close();
					resolve((all.result[0] as { path?: string } | undefined)?.path);
				});
			});
		})
	);
}

/** Whether this browser has recorded which document the address `path` names. */
function recorded(page: Page, path: string): Promise<boolean> {
	return page.evaluate(path =>
		new Promise<boolean>(resolve => {
			let request = indexedDB.open("chopin-documents");
			request.addEventListener("error", () => resolve(false));
			request.addEventListener("success", () => {
				let db = request.result;
				let keys = db.transaction("meta").objectStore("meta").getAllKeys();
				keys.addEventListener("success", () => {
					db.close();
					resolve(
						keys.result.some(key => Array.isArray(key) && key[0] === "at" && key[2] === path),
					);
				});
			});
		}), path);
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

/** Renames the open document by its title, and answers the address it moves to. */
async function rename(page: Page, name: string): Promise<string> {
	let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
	await content(page).getByRole("heading", { level: 1 }).first().evaluate(heading => {
		let range = document.createRange();
		range.selectNodeContents(heading);
		let selection = getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		(heading.closest("[contenteditable]") as HTMLElement).focus();
	});
	await page.keyboard.type(name);
	await expect(page).toHaveURL(new RegExp(`/${slug}$`));
	return new URL(page.url()).pathname;
}

/** Every lookup of a document answers 403 from now on, as for a reader who lost access. */
async function revoke(page: Page): Promise<void> {
	await page.route(
		"**/api/repositories/*/*/documents/*",
		route => route.fulfill({ status: 403, json: { error: "refused" } }),
	);
}

/** Hold the editor's code back, so the first screen is all there is until `release`. */
async function holdEditor(page: Page): Promise<() => Promise<void>> {
	let held: Route[] | undefined = [];
	await page.route(/\/assets\/room-workspace-[^/]+\.js$/, route => {
		if (held) held.push(route);
		else void route.continue();
	});
	return async () => {
		let waiting = held ?? [];
		held = undefined;
		for (let route of waiting) await route.continue();
	};
}

/** The first screen, once it shows. What is drawn inside it no query can reach. */
function firstScreen(page: Page) {
	return page.locator("[data-plan-first-screen]");
}

/**
 * The share of 4×4 blocks whose mean lightness differs visibly between two screenshots of one size.
 * Averaging over blocks forgives how a glyph's edges are smoothed, which differs between a pinned
 * layer and a scrolling one, and still catches anything drawn in another place, size or weight.
 */
function differing(page: Page, before: Buffer, after: Buffer): Promise<number> {
	return page.evaluate(async images => {
		let [a, b] = await Promise.all(images.map(async base64 => {
			let bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
			let bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
			let canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
			let context = canvas.getContext("2d")!;
			context.drawImage(bitmap, 0, 0);
			let { data, width, height } = context.getImageData(0, 0, bitmap.width, bitmap.height);
			let columns = Math.ceil(width / 4);
			let blocks = new Float64Array(columns * Math.ceil(height / 4));
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < width; x++) {
					let at = (y * width + x) * 4;
					let light = data[at]! * 0.3 + data[at + 1]! * 0.59 + data[at + 2]! * 0.11;
					blocks[Math.floor(y / 4) * columns + Math.floor(x / 4)]! += light / 16;
				}
			}
			return blocks;
		}));
		if (!a || !b || a.length !== b.length) return 1;
		let off = 0;
		for (let index = 0; index < a.length; index++) {
			if (Math.abs(a[index]! - b[index]!) > 24) off++;
		}
		return off / a.length;
	}, [before.toString("base64"), after.toString("base64")]);
}

const KEPT = "# Kept\n\nThe gateway renews the lease every few seconds.\n\n## Order\n\n"
	+ "- Each team signs off.\n- The next one begins.\n\n| Step | Owner |\n| --- | --- |\n"
	+ "| Renew | Gateway |\n";

test("a document opened before shows its first screen before the editor is built, looking as the editor will", async ({ join, page, seed }) => {
	await seed(KEPT);
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	let release = await holdEditor(page);
	await page.reload();

	await expect(firstScreen(page)).toBeVisible();
	await expect(content(page)).toHaveCount(0);
	// A picture: hidden, inert, and out of reach of every query, so nothing mistakes it for the room.
	await expect(firstScreen(page)).toHaveAttribute("aria-hidden", "true");
	expect(await firstScreen(page).evaluate(element => (element as HTMLElement).inert)).toBe(true);
	await expect(page.locator(".plan-content")).toHaveCount(0);
	await expect(page.locator("[data-plan-scroll]")).toHaveCount(0);
	let scan = await new AxeBuilder({ page }).analyze();
	expect(scan.violations.filter(violation => violation.id === "aria-hidden-focus")).toEqual([]);
	let place = (await firstScreen(page).boundingBox())!;
	let picture = await page.screenshot({ clip: place });

	await release();
	await ready(page);
	await expect(firstScreen(page)).toHaveCount(0);
	await expect(content(page).getByText("The gateway renews the lease every few seconds."))
		.toBeVisible();
	await page.mouse.move(0, 0);
	let editor = await page.screenshot({ clip: place });
	expect(await differing(page, picture, editor)).toBeLessThan(0.01);
});

for (let status of [403, 404]) {
	test(`a first screen shows before the lookup, and a ${status} takes it down and deletes the copy`, async ({ join, page, seed }) => {
		await seed("# Kept\n\nRefused later.\n");
		await join("ana");
		await expect.poll(() => screenKept(page)).toBe(true);

		let lookups: Route[] = [];
		let refusing = false;
		await page.route("**/api/repositories/*/*/documents/*", route => {
			if (refusing) void route.fulfill({ status, json: { error: "refused" } });
			else lookups.push(route);
		});
		await page.reload();
		await expect.poll(() => lookups.length).toBe(1);
		// Shown once the session names the account that kept it, before the server has looked.
		await expect(firstScreen(page)).toBeVisible();

		// The page's lookup, asked as it started, is refused, and so is the room's own after it.
		refusing = true;
		for (let lookup of lookups) await lookup.fulfill({ status, json: { error: "refused" } });
		await expect(firstScreen(page)).toHaveCount(0);
		await expect.poll(() => screenKept(page)).toBe(false);
	});
}

test("a document deleted since its first screen showed takes it down and its copy with it", async ({ join, page, room, seed }) => {
	await seed("# Kept\n\nDeleted since.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);
	let creator = await join("e2e");

	let release = await holdEditor(page);
	let lookup = page.waitForResponse("**/api/repositories/*/*/documents/*");
	await page.reload();
	await expect(firstScreen(page)).toBeVisible();
	await lookup;
	await creator.evaluate(
		async id => void await fetch(`/api/channels/${encodeURIComponent(id)}`, { method: "DELETE" }),
		room,
	);
	await release();

	await expect(firstScreen(page)).toHaveCount(0);
	await expect.poll(() => screenKept(page)).toBe(false);
	await expect(page.getByText("Deleted since.")).toHaveCount(0);
});

test("a room that refuses the reader takes the first screen down and its copy with it", async ({ join, page, seed }) => {
	await seed("# Kept\n\nNo longer this reader's to read.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	let release = await holdEditor(page);
	// The room's connection is refused, and the server says why when asked.
	await page.routeWebSocket("**/ws?**", socket => void socket.close());
	await page.route("**/ws?**", route =>
		route.request().headers()["x-chopin-socket-probe"] === "1"
			? route.fulfill({
				status: 403,
				headers: { "x-chopin-refusal": "1" },
				body: "You no longer have access to this document.",
			})
			: route.continue());
	await page.reload();
	await expect(firstScreen(page)).toBeVisible();
	await release();

	await expect(firstScreen(page)).toHaveCount(0);
	await expect.poll(() => screenKept(page)).toBe(false);
	await expect(page.getByText("No longer this reader's to read.")).toHaveCount(0);
});

test("another account signed in to this browser never sees the first screen the first kept", async ({ baseURL, join, page, room, seed }) => {
	await seed("# Kept\n\nRead by ana.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	await authenticate(page, "ben", baseURL!);
	let release = await holdEditor(page);
	let lookup = page.waitForResponse("**/api/repositories/*/*/documents/*");
	await page.goto(testChannelPath(room));
	await lookup;
	await page.waitForTimeout(1_000);
	await expect(firstScreen(page)).toHaveCount(0);

	await release();
	await ready(page);
	await expect(content(page).getByText("Read by ana.")).toBeVisible();
});

test("a first screen gives way when the editor's code cannot load", async ({ join, page, seed }) => {
	await seed("# Kept\n\nThe editor will not load.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	let failing = true;
	await page.route(
		/\/assets\/room-workspace-[^/]+\.js$/,
		route => failing ? route.abort("failed") : route.continue(),
	);
	await page.reload();

	await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
	await expect(firstScreen(page)).toHaveCount(0);
	failing = false;
});

test("a reader who keeps the Decisions view is not shown the document's first screen", async ({ join, page, seed }) => {
	await seed("# Kept\n\nRead on Decisions.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	await page.evaluate(() => localStorage.setItem("chopin:view:document", "decisions"));
	let release = await holdEditor(page);
	let session = page.waitForResponse("**/api/session");
	await page.reload();
	await session;
	await page.waitForTimeout(1_000);
	await expect(firstScreen(page)).toHaveCount(0);
	await release();
});

test("a copy kept while another view is in front of the document keeps no first screen of it", async ({ join, page, seed }) => {
	await seed("# Kept\n\nWritten while on Decisions.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);
	await page.getByRole("button", { name: "Decisions", exact: true }).click();

	// Someone else writes meanwhile, and the reader's copy is kept again.
	let ben = await join("ben");
	await content(ben).getByText("Written while on Decisions.").click();
	await ben.keyboard.press("End");
	await ben.keyboard.type(" Ben's line.");

	await expect.poll(() => screenKept(page), { timeout: 15_000 }).toBe(false);
});

test("a first screen goes when the window changes size under it", async ({ join, page, seed }) => {
	await seed("# Kept\n\nThe window changes.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	let release = await holdEditor(page);
	await page.reload();
	await expect(firstScreen(page)).toBeVisible();
	let { width, height } = page.viewportSize()!;
	await page.setViewportSize({ width: width - 200, height: height - 100 });

	await expect(firstScreen(page)).toHaveCount(0);
	await release();
});

test("a document refused at a name it had between two renames takes its copy and first screen with it", async ({ join, page, room, seed }) => {
	await seed("# Alpha One\n\nConfidential roadmap.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);
	let beta = await rename(page, `Beta ${room.slice(0, 8)}`);
	let gamma = await rename(page, `Gamma ${room.slice(0, 8)}`);
	await expect.poll(() => keptPath(page)).toBe(gamma);
	// Opened again at the name it had between, unchanged since it was kept, so nothing is kept anew.
	await page.goto(beta);
	await ready(page);

	await revoke(page);
	await page.goto(beta);
	await expect.poll(() => screenKept(page)).toBe(false);
	await page.unrouteAll();
	let lookups: Route[] = [];
	await page.route("**/api/repositories/*/*/documents/*", route => void lookups.push(route));
	await page.goto(gamma);
	await expect.poll(() => lookups.length).toBe(1);
	await page.waitForTimeout(500);
	await expect(firstScreen(page)).toHaveCount(0);
});

test("a document renamed and left before it was kept at its new name takes its copy with it when refused there", async ({ join, page, room, seed }) => {
	await seed("# Alpha One\n\nConfidential roadmap.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);
	let beta = await rename(page, `Beta ${room.slice(0, 8)}`);
	// Left as soon as the new name is recorded, before the copy is kept at it.
	await expect.poll(() => recorded(page, beta)).toBe(true);
	await page.goto("about:blank");

	await revoke(page);
	await page.goto(beta);
	await expect.poll(() => screenKept(page)).toBe(false);
});

test("a document refused at the address an account first opened anything at takes its copy with it", async ({ join, page, room, seed }) => {
	await seed("# Alpha One\n\nConfidential roadmap.\n");
	// The first document this browser keeps for the account, left before anything of it is kept.
	await join("ana");
	let own = new URL(page.url()).pathname;
	expect(own).not.toBe(testChannelPath(room));
	await page.goto("about:blank");
	// Kept later at its own address.
	await page.goto(own);
	await ready(page);
	await expect.poll(() => screenKept(page)).toBe(true);

	await revoke(page);
	await page.goto(testChannelPath(room));
	await expect.poll(() => screenKept(page)).toBe(false);
});

test("a lookup answered after another tab signed out keeps nothing back for the account", async ({ baseURL, join, page, seed }) => {
	let port = Number(new URL(baseURL!).port);
	let next = crypto.randomUUID();
	let title = `Next ${next.slice(0, 8)}`;
	await createChannel(port, next);
	await titleChannel(port, next, title);
	await seedChannel(port, next, `# ${title}\n\nOpened after.\n`);
	await seed("# Kept\n\nOpened first.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);
	let first = new URL(page.url()).pathname;

	// The next document's lookup is on its way when another tab signs out, whose session the server
	// has not ended yet.
	let lookups: Route[] = [];
	await page.route("**/api/repositories/*/*/documents/*", route => void lookups.push(route));
	await page.getByRole("complementary", { name: "Projects" })
		.getByRole("link", { name: title, exact: true })
		.click();
	await expect.poll(() => lookups.length).toBeGreaterThan(0);
	let other = await page.context().newPage();
	let ending: Route[] = [];
	await other.route("**/auth/logout", route => void ending.push(route));
	await other.goto(first);
	await ready(other);
	await other.getByRole("button", { name: "ana", exact: true }).click();
	await other.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	await expect.poll(() => ending.length).toBe(1);
	expect(await owner(page)).toBeUndefined();

	for (let lookup of lookups.splice(0)) await lookup.continue();
	await page.unrouteAll();
	await expect(content(page).getByText("Opened after.")).toBeVisible();
	await page.waitForTimeout(500);
	expect(await owner(page)).toBeUndefined();
	await expect.poll(() => screenKept(page)).toBe(false);
	await ending[0]!.continue();
});

test("a lookup answered after another account took the browser deletes nothing of that account's", async ({ baseURL, join, page, room, seed }) => {
	let port = Number(new URL(baseURL!).port);
	let next = crypto.randomUUID();
	let title = `Next ${next.slice(0, 8)}`;
	await createChannel(port, next);
	await titleChannel(port, next, title);
	await seedChannel(port, next, `# ${title}\n\nOpened after.\n`);
	await seed("# Kept\n\nOpened first.\n");
	await join("ana");
	await expect.poll(() => screenKept(page)).toBe(true);

	// The next document's lookup is on its way when another tab signs in as someone else, without
	// signing out, and keeps a document of its own.
	let lookups: Route[] = [];
	await page.route("**/api/repositories/*/*/documents/*", route => void lookups.push(route));
	await page.getByRole("complementary", { name: "Projects" })
		.getByRole("link", { name: title, exact: true })
		.click();
	await expect.poll(() => lookups.length).toBeGreaterThan(0);
	let other = await page.context().newPage();
	await authenticate(other, "ben", baseURL!);
	await other.goto(testChannelPath(room));
	await ready(other);
	let ben = await other.evaluate(async () =>
		(await (await fetch("/api/session")).json() as { user: { id: string } }).user.id
	);
	await expect.poll(() => owner(other)).toBe(ben);
	await expect.poll(() => screenKept(other)).toBe(true);

	for (let lookup of lookups.splice(0)) await lookup.continue();
	await page.unrouteAll();
	await expect(content(page).getByText("Opened after.")).toBeVisible();
	await page.waitForTimeout(500);
	expect(await owner(page)).toBe(ben);
	expect(await screenKept(page)).toBe(true);
});
