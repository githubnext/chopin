/** A database-backed channel of one's own, per test. */

import { expect, test as base } from "@playwright/test";

import {
	createChannel,
	readSource,
	seedChannel,
	seedLegacyCalloutChannel,
	testChannelPath,
} from "./database";

import type { SeedState } from "../apps/server/src/testing/plan";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "@playwright/test";

function port(url: string): number {
	return Number(new URL(url).port);
}

export async function authenticate(
	page: Page,
	handle: string,
	baseURL: string,
	returnTo?: string,
): Promise<string> {
	let login = new URL("/auth/github", baseURL);
	if (returnTo) login.searchParams.set("return_to", returnTo);
	let started = await fetch(login, { redirect: "manual" });
	expect(started.status).toBe(302);
	let authorization = new URL(started.headers.get("location")!);
	let state = authorization.searchParams.get("state");
	expect(state).toBeTruthy();
	let stateCookie = (started.headers as Headers & { getSetCookie(): string[] })
		.getSetCookie()[0]!.split(";", 1)[0]!;
	let callback = await fetch(
		`${baseURL}/auth/github/callback?code=e2e-${encodeURIComponent(handle)}&state=${
			encodeURIComponent(state!)
		}`,
		{ headers: { cookie: stateCookie }, redirect: "manual" },
	);
	expect(callback.status).toBe(303);
	let session = (callback.headers as Headers & { getSetCookie(): string[] })
		.getSetCookie().find(value => value.startsWith("chopin_session="));
	expect(session).toBeTruthy();
	let [name, value] = session!.split(";", 1)[0]!.split("=", 2);
	await page.context().addCookies([{ name: name!, value: value!, url: baseURL }]);
	// Pairing a connector authorizes the machine with GitHub, which returns at once for an App the
	// person already authorized. Playwright cannot intercept the redirect to GitHub, so the step
	// that starts it answers with the fake GitHub callback instead.
	await page.context().route(`${baseURL}/auth/github/connector?**`, async route => {
		let started = await route.fetch({ maxRedirects: 0 });
		let authorize = new URL(started.headers()["location"]!);
		let back = new URL(authorize.searchParams.get("redirect_uri")!);
		back.searchParams.set("code", `e2e-${handle}`);
		back.searchParams.set("state", authorize.searchParams.get("state")!);
		await route.fulfill({
			status: 302,
			headers: { location: back.href, "set-cookie": started.headers()["set-cookie"]! },
		});
	});
	return callback.headers.get("location")!;
}

/**
 * Let go of every route set on a context and its pages before they close. A handler still waiting on
 * the network then, for a chunk the page asked for as the test ended (the dialogs the sidebar warms
 * 1.5 s after it mounts, through a test's route of every script), had its fetch cut off by the close
 * and failed outside any test, which failed the run. Playwright drops those errors once the routes
 * are let go of this way; what each test checked is untouched.
 */
async function letGo(context: BrowserContext): Promise<void> {
	await Promise.all(context.pages().map(page => page.unrouteAll({ behavior: "ignoreErrors" })));
	await context.unrouteAll({ behavior: "ignoreErrors" });
}

/** Open a room in a context that needs setup before navigation. */
export async function openIsolatedRoom(
	browser: Browser,
	baseURL: string,
	room: string,
	handle: string,
	options: BrowserContextOptions,
	beforeNavigation?: (context: BrowserContext) => Promise<void>,
): Promise<{ close: () => Promise<void>; context: BrowserContext; page: Page }> {
	let context = await browser.newContext({ ...options, baseURL });
	try {
		await beforeNavigation?.(context);
		let page = await context.newPage();
		await authenticate(page, handle, baseURL);
		await page.goto(testChannelPath(room));
		await ready(page);
		return {
			close: async () => {
				await letGo(context);
				await context.close();
			},
			context,
			page,
		};
	} catch (error) {
		await context.close();
		throw error;
	}
}

type Fixtures = {
	/** The channel this test has to itself. */
	room: string;
	/**
	 * Open the channel as somebody. Options always receive an isolated context. Every context the
	 * test opened, a helper's beside it too (`keepCompany`), is closed before the test ends: the next
	 * test starts a trace chunk in each context still open, and one still closing fails it.
	 */
	join: (handle: string, options?: BrowserContextOptions) => Promise<Page>;
	/** Set the channel's source and optional sidecar before anyone opens it. */
	seed: (source: string, state?: SeedState) => Promise<void>;
	/** Seed the direct-text callout shape written by the original client. */
	seedLegacyCallout: (source: string) => Promise<void>;
};

export const test = base.extend<Fixtures>({
	context: async ({ context }, use) => {
		await use(context);
		await letGo(context);
	},

	room: async ({ baseURL }, use) => {
		let id = crypto.randomUUID();
		await createChannel(port(baseURL!), id);
		await use(id);
	},

	join: async ({ baseURL, browser, context, page, room }, use) => {
		let first = true;
		await use(async (handle, options) => {
			let target: Page;
			if (first && !options) {
				first = false;
				target = page;
			} else {
				first = false;
				let isolated = await browser.newContext({ ...options, baseURL });
				target = await isolated.newPage();
			}
			await authenticate(target, handle, baseURL!);
			await target.goto(testChannelPath(room));
			await ready(target);
			return target;
		});
		await Promise.all(
			browser.contexts().filter(item => item !== context).map(async item => {
				await letGo(item);
				await item.close();
			}),
		);
		await context.clearCookies();
	},

	seed: async ({ baseURL, room }, use) => {
		await use((source, state) => seedChannel(port(baseURL!), room, source, state));
	},

	seedLegacyCallout: async ({ baseURL, room }, use) => {
		await use(source => seedLegacyCalloutChannel(port(baseURL!), room, source));
	},
});

export { expect };
export { testChannelPath as roomPath } from "./database";

/**
 * A browser's message with its `plan:open` asking for the whole document, as a test that rebuilds
 * the document from the answer needs, rather than only for what the copy the browser kept lacks.
 */
export function wholeDocument(message: string | Buffer): string | Buffer {
	if (typeof message !== "string") return message;
	let frame = JSON.parse(message) as { kind?: string; epoch?: unknown; vector?: unknown };
	if (frame.kind !== "plan:open") return message;
	let { epoch: _epoch, vector: _vector, ...whole } = frame;
	return JSON.stringify(whole);
}

/** The editable surface. */
export function content(page: Page) {
	return page.getByRole("textbox", { name: "editable markdown" });
}

/**
 * Wait until the channel has synchronized and can be typed into, or, on a phone, has opened for
 * reading. Call `edit` before typing into a document opened on a phone.
 */
export async function ready(page: Page): Promise<void> {
	let editable = page.locator(".plan-content[contenteditable='true']");
	let reading = page.locator(".plan[data-plan-reading] [data-plan-synced]");
	await expect(editable.or(reading).first()).toBeAttached({ timeout: 20_000 });
}

/** A phone opens documents for reading; switch to editing the way a writer would. */
export async function edit(page: Page): Promise<void> {
	let pencil = page.getByRole("button", { name: "Edit document" });
	if (await pencil.isVisible()) await pencil.click();
	await expect(content(page)).toHaveAttribute("contenteditable", "true");
}

/** The status pane, which keeps its label in the DOM even when it draws nothing. */
export function status(page: Page) {
	return page.locator(".plan-status");
}

/** Wait for canonical MDX to reach the durable checkpoint. */
export async function written(page: Page, room: string, text: string | RegExp): Promise<void> {
	await expect
		.poll(() => readSource(port(page.url()), room), { timeout: 15_000 })
		.toMatch(text);
}
