import { expect, test } from "@playwright/test";

import { authenticate } from "./room";

import type { Browser, Page } from "@playwright/test";

const VERIFIER = "connected-apps-verifier-0123456789-abcdefghijklmnop";
const CALLBACK = "http://127.0.0.1:43123/callback";

function person() {
	return `apps-${crypto.randomUUID().slice(0, 8)}`;
}

async function challenge(verifier: string): Promise<string> {
	let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return Buffer.from(digest).toString("base64url");
}

/** A browser of its own, signed in as `handle`: a second session of the same person. */
async function browserFor(browser: Browser, handle: string, baseURL: string): Promise<Page> {
	let page = await (await browser.newContext()).newPage();
	await authenticate(page, handle, baseURL);
	return page;
}

/**
 * Atomic registers, the person approves it on Chopin's consent page in `page`, and Atomic redeems
 * the code: its access token.
 */
async function connectAtomic(page: Page, baseURL: string): Promise<string> {
	let registered = await fetch(new URL("/oauth/register", baseURL), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_name: "Atomic", redirect_uris: [CALLBACK] }),
	});
	expect(registered.status).toBe(201);
	let { client_id: clientId } = (await registered.json()) as { client_id: string };
	let authorize = new URL("/oauth/authorize", baseURL);
	for (
		let [name, value] of Object.entries({
			response_type: "code",
			client_id: clientId,
			redirect_uri: CALLBACK,
			code_challenge: await challenge(VERIFIER),
			code_challenge_method: "S256",
			resource: new URL("/mcp", baseURL).href,
			state: "atomic-state",
		})
	) authorize.searchParams.set(name, value);
	// The approval sends the browser on to Atomic's loopback listener, which isn't running here. A
	// refused request there would end on an error page late enough to cut off the next page the test
	// opens, so the approval's answer is read and shown in place, and the browser goes no further.
	let redirect = Promise.withResolvers<string>();
	await page.route(url => url.pathname === "/oauth/authorize", async route => {
		if (route.request().method() !== "POST") return route.continue();
		let answer = await route.fetch({ maxRedirects: 0 });
		redirect.resolve(answer.headers().location ?? "");
		await route.fulfill({ contentType: "text/plain", body: "Approved" });
	});
	await page.goto(authorize.href);
	await expect(page.getByRole("heading", { name: "Connect Atomic to Chopin?" })).toBeVisible();
	await page.getByRole("button", { name: "Approve" }).click();
	let location = await redirect.promise;
	expect(location.startsWith(`${CALLBACK}?`), location).toBe(true);
	let code = new URL(location).searchParams.get("code")!;
	await expect(page.locator("body")).toHaveText("Approved");
	let token = await fetch(new URL("/oauth/token", baseURL), {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			code_verifier: VERIFIER,
			redirect_uri: CALLBACK,
			resource: new URL("/mcp", baseURL).href,
		}),
	});
	expect(token.status).toBe(200);
	return ((await token.json()) as { access_token: string }).access_token;
}

async function listDocuments(baseURL: string, token: string): Promise<number> {
	let response = await fetch(new URL("/mcp", baseURL), {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	return response.status;
}

function notice(page: Page) {
	return page.getByRole("alert").filter({ hasText: "was connected to your Chopin account" });
}

/** Opens a page of the app and waits for it to have asked which apps are connected. */
async function open(page: Page, path: string) {
	let listed = page.waitForResponse(response =>
		new URL(response.url()).pathname === "/api/oauth/grants"
	);
	await page.goto(path);
	expect((await listed).status()).toBe(200);
}

test("another browser of the person is told about a new app until they review it, and can disconnect it", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	let token = await connectAtomic(page, baseURL!);
	expect(await listDocuments(baseURL!, token)).not.toBe(401);

	let elsewhere = await browserFor(browser, handle, baseURL!);
	await open(elsewhere, "/runners");
	await expect(notice(elsewhere)).toContainText("Atomic was connected to your Chopin account");
	await expect(notice(elsewhere)).toContainText(
		"in another browser, for an app on that computer. If that wasn't you, review and disconnect it.",
	);
	// The browser that approved it showed its consent page, so it shows no notice.
	await open(page, "/runners");
	await expect(notice(page)).toHaveCount(0);

	await notice(elsewhere).getByRole("button", { name: "Review" }).click();
	await expect(elsewhere).toHaveURL(/\/connected-apps$/);
	await expect(elsewhere.getByRole("heading", { name: "Connected apps", level: 1 })).toBeFocused();
	let atomic = elsewhere.getByRole("main").getByRole("listitem").filter({
		has: elsewhere.getByRole("heading", { name: /^Atomic/ }),
	});
	await expect(atomic).toContainText("New");
	await expect(atomic.getByRole("paragraph")).toHaveText([
		"Read your documents and their decisions",
		"Create and edit documents, answer decisions, and set what a document needs",
		/^Approved .+ in another browser, for an app on that computer$/,
		"Used in the last hour",
	]);
	await expect(notice(elsewhere)).toHaveCount(0);

	// Seen once, in any browser of hers, it is seen in all of them.
	let third = await browserFor(browser, handle, baseURL!);
	await open(third, "/runners");
	await expect(notice(third)).toHaveCount(0);

	await atomic.getByRole("button", { name: "Disconnect Atomic" }).click();
	let dialog = elsewhere.getByRole("dialog", { name: "Disconnect Atomic?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await dialog.getByRole("button", { name: "Disconnect" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(elsewhere.getByRole("heading", { name: "No connected apps" })).toBeVisible();
	await expect(elsewhere.getByRole("status").filter({ hasText: "Atomic disconnected" }))
		.toHaveCount(1);
	expect(await listDocuments(baseURL!, token)).toBe(401);
});

test("Connected apps opens from the account menu and lists an app approved in this browser", async ({ baseURL, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	await connectAtomic(page, baseURL!);
	await open(page, "/runners");
	// The page takes the focus as it arrives, which would close a menu opened before it.
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await page.getByRole("complementary", { name: "Projects" }).getByRole("button", {
		name: handle,
	}).click();
	await page.getByRole("menuitem", { name: "Connected apps" }).click();
	await expect(page).toHaveURL(/\/connected-apps$/);
	let atomic = page.getByRole("main").getByRole("listitem");
	await expect(atomic).toHaveCount(1);
	await expect(atomic).not.toContainText("New");
	await expect(atomic.getByRole("paragraph").nth(2)).toHaveText(
		/^Approved .+ in this browser, for an app on this computer$/,
	);
});

test("a browser left open on Chopin is told of an app connected meanwhile, within a minute", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	let watching = await browserFor(browser, handle, baseURL!);
	await watching.clock.install();
	await open(watching, "/runners");
	await expect(watching.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await expect(notice(watching)).toHaveCount(0);

	await connectAtomic(page, baseURL!);
	let asked = watching.waitForResponse(response =>
		new URL(response.url()).pathname === "/api/oauth/grants"
	);
	await watching.clock.fastForward(60_000);
	await asked;
	await expect(notice(watching)).toContainText("Atomic was connected to your Chopin account");
	await expect(watching).toHaveURL(/\/runners$/);
});

test("a dismissal that doesn't reach Chopin leaves the notice up, and one that does ends it", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	await connectAtomic(page, baseURL!);
	let elsewhere = await browserFor(browser, handle, baseURL!);
	await open(elsewhere, "/runners");
	await expect(notice(elsewhere)).toBeVisible();

	await elsewhere.route(
		"**/api/oauth/grants/*/acknowledge",
		route => route.fulfill({ status: 503 }),
	);
	let refused = elsewhere.waitForResponse(response => response.url().endsWith("/acknowledge"));
	await notice(elsewhere).getByRole("button", { name: "Dismiss" }).click();
	expect((await refused).status()).toBe(503);
	await expect(notice(elsewhere)).toBeVisible();

	await elsewhere.unroute("**/api/oauth/grants/*/acknowledge");
	let acknowledged = elsewhere.waitForResponse(response => response.url().endsWith("/acknowledge"));
	await notice(elsewhere).getByRole("button", { name: "Dismiss" }).click();
	expect((await acknowledged).status()).toBe(204);
	await expect(notice(elsewhere)).toHaveCount(0);
	await open(elsewhere, "/runners");
	await expect(notice(elsewhere)).toHaveCount(0);
});

test("a first visit shows the notice before the project picker, which opens once it's dismissed", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	await connectAtomic(page, baseURL!);
	let elsewhere = await browserFor(browser, handle, baseURL!);
	await open(elsewhere, "/");
	await expect(notice(elsewhere)).toBeVisible();
	let picker = elsewhere.getByRole("dialog", { name: "Add project" });
	await expect(picker).toHaveCount(0);
	await notice(elsewhere).getByRole("button", { name: "Dismiss" }).click();
	await expect(notice(elsewhere)).toHaveCount(0);
	await expect(picker).toBeVisible();
});

test("signing out of the browser that approved an app says it disconnected the app", async ({ baseURL, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	let token = await connectAtomic(page, baseURL!);
	await open(page, "/runners");
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await page.getByRole("complementary", { name: "Projects" }).getByRole("button", { name: handle })
		.click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("status").filter({ hasText: "Signing out also disconnected" }))
		.toHaveText(
			"Signing out also disconnected Atomic, which you approved in this browser. To use it again, connect it again from the app.",
		);
	expect(await listDocuments(baseURL!, token)).toBe(401);
	await page.reload();
	await expect(page.getByRole("link", { name: "Continue with GitHub" })).toBeVisible();
	await expect(page.getByText("Signing out also disconnected")).toHaveCount(0);
});

test("signing out everywhere from one browser ends the person's other browsers and every app they approved", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	let elsewhere = await browserFor(browser, handle, baseURL!);
	// Approved in the other browser, so only signing out everywhere ends it.
	let token = await connectAtomic(elsewhere, baseURL!);
	expect(await listDocuments(baseURL!, token)).not.toBe(401);
	await open(elsewhere, "/runners");
	await expect(elsewhere.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();

	await open(page, "/runners");
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await page.getByRole("complementary", { name: "Projects" }).getByRole("button", { name: handle })
		.click();
	await page.getByRole("menuitem", { name: "Sign out everywhere…" }).click();
	let dialog = page.getByRole("dialog", { name: "Sign out everywhere?" });
	await expect(dialog).toContainText(
		`This ends every Chopin sign-in of @${handle}: in every browser, this one included, and any kept for work still running. It disconnects every app you approved`,
	);
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	// The first answer comes from a server past its writer lease, as during a takeover: the dialog
	// says how long it waits, then the next try signs out.
	let refused = 0;
	await page.route(
		url => url.pathname === "/auth/logout" && url.searchParams.has("everywhere"),
		async route => {
			if (refused++ === 0) {
				await route.fulfill({
					status: 503,
					headers: { "retry-after": "1", "content-type": "application/json" },
					body: JSON.stringify({ error: "storage is unavailable" }),
				});
			} else await route.continue();
		},
	);
	await dialog.getByRole("button", { name: "Sign out everywhere" }).click();
	await expect(dialog.getByRole("status")).toHaveText(
		"Chopin is restarting. Trying again in 1 second…",
	);
	await expect(page.getByRole("status").filter({ hasText: "signed out of Chopin everywhere" }))
		.toHaveText(
			"You're signed out of Chopin everywhere, and Atomic, which you approved, is disconnected. To use it again, connect it again from the app.",
		);
	expect(refused).toBe(2);
	expect(await listDocuments(baseURL!, token)).toBe(401);

	// The other browser's sign-in ended with it: opened again, it shows the sign-in page.
	await elsewhere.reload();
	await expect(elsewhere.getByRole("link", { name: "Continue with GitHub" })).toBeVisible();
	await expect(elsewhere.getByText("signed out of Chopin everywhere")).toHaveCount(0);
});

test("signing out everywhere signs nobody out when another tab has signed this browser in to another account since", async ({ baseURL, browser, page }) => {
	let handle = person();
	let other = person();
	await authenticate(page, handle, baseURL!);
	let elsewhere = await browserFor(browser, handle, baseURL!);
	await open(page, "/runners");
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await page.getByRole("complementary", { name: "Projects" }).getByRole("button", { name: handle })
		.click();
	await page.getByRole("menuitem", { name: "Sign out everywhere…" }).click();
	let dialog = page.getByRole("dialog", { name: "Sign out everywhere?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	// Before it's confirmed, another tab of this browser signs in as someone else.
	await authenticate(await page.context().newPage(), other, baseURL!);
	await dialog.getByRole("button", { name: "Sign out everywhere" }).click();
	await expect(dialog.getByRole("alert")).toHaveText(
		"This browser is signed in to another account now, so Chopin didn't sign anyone out. Reload the page to see which account it is.",
	);
	await expect(dialog.getByRole("link", { name: "Reload" })).toBeVisible();
	// Neither account was signed out anywhere.
	expect(await (await page.request.get("/api/session")).json()).toMatchObject({
		user: { login: other },
	});
	expect(await (await elsewhere.request.get("/api/session")).json()).toMatchObject({
		user: { login: handle },
	});
});

test("a try that waited while Chopin restarted and then found another account says the earlier try may have signed them out", async ({ baseURL, page }) => {
	let handle = person();
	let other = person();
	await authenticate(page, handle, baseURL!);
	await open(page, "/runners");
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeFocused();
	await page.getByRole("complementary", { name: "Projects" }).getByRole("button", { name: handle })
		.click();
	await page.getByRole("menuitem", { name: "Sign out everywhere…" }).click();
	let dialog = page.getByRole("dialog", { name: "Sign out everywhere?" });
	// The first try is answered 503, as by a server that may have written before it failed; while
	// the browser waits, another tab signs it in as someone else.
	let refused = 0;
	await page.route(
		url => url.pathname === "/auth/logout" && url.searchParams.has("everywhere"),
		async route => {
			if (refused++ === 0) {
				await authenticate(await page.context().newPage(), other, baseURL!);
				await route.fulfill({
					status: 503,
					headers: { "retry-after": "1", "content-type": "application/json" },
					body: JSON.stringify({ error: "storage is unavailable" }),
				});
			} else await route.continue();
		},
	);
	await dialog.getByRole("button", { name: "Sign out everywhere" }).click();
	await expect(dialog.getByRole("alert")).toHaveText(
		`This browser is signed in to another account now, so this try signed nobody out. An earlier try may already have signed @${handle} out everywhere: to be sure, sign in as @${handle}, then choose Sign out everywhere again.`,
	);
	expect(refused).toBe(2);
	expect(await (await page.request.get("/api/session")).json()).toMatchObject({
		user: { login: other },
	});
});

test("Connected apps shows an app connected while it's open, within a minute", async ({ baseURL, browser, page }) => {
	let handle = person();
	await authenticate(page, handle, baseURL!);
	let watching = await browserFor(browser, handle, baseURL!);
	await watching.clock.install();
	await open(watching, "/connected-apps");
	await expect(watching.getByRole("heading", { name: "No connected apps" })).toBeVisible();

	await connectAtomic(page, baseURL!);
	await watching.clock.fastForward(60_000);
	let atomic = watching.getByRole("main").getByRole("listitem");
	await expect(atomic).toHaveCount(1);
	await expect(atomic).toContainText("New");
});

test("a first visit opens the project picker even when the check for new apps never answers", async ({ baseURL, page }) => {
	await authenticate(page, person(), baseURL!);
	await page.route("**/api/oauth/grants", () => {});
	await page.goto("/");
	await expect(page.getByRole("dialog", { name: "Add project" })).toBeVisible();
	await expect(notice(page)).toHaveCount(0);
});
