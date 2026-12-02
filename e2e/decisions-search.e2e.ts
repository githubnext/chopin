import { deckSeed } from "./decision-deck-fixtures";
import { seedChildChannel } from "./database";
import { content, expect, ready, roomPath, test } from "./room";

import type { Page } from "@playwright/test";
import type { DecisionHistoryCard, DecisionHistoryPage } from "../packages/protocol/decision-inbox";

/**
 * The Decisions list's search in the real navigation: past decisions are asked for once typing
 * settles, listed under the open ones a page at a time, and each opens in its document. The
 * history route itself, its access rule and its pages, are the server's tests; here it answers
 * from fixtures.
 */
function past(room: string, id: string, overrides: Partial<DecisionHistoryCard> = {}) {
	return {
		id,
		channelId: room,
		documentTitle: "Release plan",
		path: roomPath(room),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: `Release ${id}`,
		prompt: `How should we handle ${id}?`,
		questions: 1,
		status: "answered",
		answer: `Answer for ${id}`,
		askedAt: "2026-08-19T12:00:00.000Z",
		origin: "planner",
		...overrides,
	} satisfies DecisionHistoryCard;
}

test("a search finds past decisions once typing settles, pages them, and opens one in its document", async ({ join, page, room }) => {
	let asked: URLSearchParams[] = [];
	await page.route("**/api/decisions/history?*", async route => {
		let params = new URL(route.request().url()).searchParams;
		asked.push(params);
		let body: DecisionHistoryPage = params.get("cursor") === "next"
			? { cards: [past(room, "cadence-2")], unavailable: [], refused: [] }
			: {
				cards: [
					past(room, "cadence-1"),
					past(room, "names", { status: "discarded", answer: undefined, title: "Cadence names" }),
				],
				next: "next",
				unavailable: [],
				refused: [],
			};
		await route.fulfill({ json: body });
	});
	page = await join("ana");
	let sidebar = page.getByRole("complementary", { name: "Projects" });
	await sidebar.getByRole("tablist", { name: "Show in sidebar" }).getByRole("tab", {
		name: /^Decisions/,
	}).click();
	let search = sidebar.getByRole("searchbox", { name: "Search decisions" });
	await search.pressSequentially("cadence");

	let rows = sidebar.locator("[data-decision-past]");
	await expect(sidebar.getByRole("heading", { name: "Past decisions" })).toBeVisible();
	await expect(rows).toHaveCount(2);
	// Asked once, for the words as they settled.
	expect(asked.map(params => params.get("q"))).toEqual(["cadence"]);
	await expect(rows.first()).toHaveAccessibleName(
		"Release cadence-1. Answered: Answer for cadence-1. score, Release plan",
	);
	await expect(rows.nth(1)).toContainText("Discarded");

	await sidebar.getByRole("button", { name: "Show more past decisions" }).click();
	await expect(rows).toHaveCount(3);
	expect(asked.at(-1)?.get("cursor")).toBe("next");
	await expect(sidebar.getByRole("button", { name: "Show more past decisions" })).toHaveCount(0);

	// Cleared, the list is the open decisions alone again.
	await search.press("Escape");
	await expect(rows).toHaveCount(0);
	await expect(sidebar.getByRole("heading", { name: "Past decisions" })).toHaveCount(0);

	await search.fill("cadence");
	await expect(rows).toHaveCount(2);
	await rows.first().click();
	await expect(page).toHaveURL(new RegExp(`${roomPath(room)}$`));
	await expect(page.getByRole("button", { name: "Decisions", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
});

function sidebar(page: Page) {
	return page.getByRole("complementary", { name: "Projects" });
}

async function searchDecisions(page: Page, query: string) {
	let tabs = sidebar(page).getByRole("tablist", { name: "Show in sidebar" });
	let decisions = tabs.getByRole("tab", { name: /^Decisions/ });
	if (await decisions.getAttribute("aria-selected") !== "true") await decisions.click();
	await sidebar(page).getByRole("searchbox", { name: "Search decisions" }).fill(query);
}

test("an over-long search says how past decisions are searched, and a failed one shows none it found before", async ({ join, page, room }) => {
	let asked: string[] = [];
	let fail = false;
	await page.route("**/api/decisions/history?*", async route => {
		asked.push(new URL(route.request().url()).searchParams.get("q")!);
		if (fail) return route.fulfill({ status: 503, json: { error: "storage is unavailable" } });
		await route.fulfill({
			json: { cards: [past(room, "cadence-1")], unavailable: [], refused: [] },
		});
	});
	page = await join("ana");
	await searchDecisions(page, "cadence");
	let rows = sidebar(page).locator("[data-decision-past]");
	await expect(rows).toHaveCount(1);

	// The next search fails: nothing the earlier one found stays beside the failure.
	fail = true;
	await sidebar(page).getByRole("searchbox", { name: "Search decisions" }).fill("cadence weekly");
	await expect(sidebar(page).getByText("Couldn't search past decisions.")).toBeVisible();
	await expect(rows).toHaveCount(0);

	// Eleven words are more than past decisions are searched with: said, and nothing is asked.
	let before = asked.length;
	await sidebar(page).getByRole("searchbox", { name: "Search decisions" }).fill(
		"a b c d e f g h i j k",
	);
	await expect(
		sidebar(page).getByRole("status").filter({
			hasText: "Past decisions are searched with up to 10 words and 200 characters.",
		}),
	).toBeVisible();
	await expect(sidebar(page).getByText("Couldn't search past decisions.")).toHaveCount(0);
	await page.waitForTimeout(600);
	expect(asked.length).toBe(before);
});

/**
 * The inbox's open list, empty, and its search finding one past decision, `card` of the room, whose
 * link is `path` as the request is answered. Routed before the page opens, so no open card the
 * list read first holds the card back from the search.
 */
async function searchFinds(page: Page, room: string, card: string, path: () => string) {
	await page.route(url => url.pathname === "/api/decisions", async route => {
		let channelId = new URL(route.request().url()).searchParams.get("channel");
		await route.fulfill({
			json: channelId
				? { channelId, cards: [] }
				: { cards: [], total: 0, unavailable: [], refused: [] },
		});
	});
	await page.route("**/api/decisions/history?*", async route => {
		await route.fulfill({
			json: {
				cards: [past(room, card, { path: path(), title: "Storage" })],
				unavailable: [],
				refused: [],
			},
		});
	});
}

/** Opens the past decision the search finds, and checks its card is the one the view shows. */
async function opensFromSearch(page: Page, card: string, path: string) {
	await searchDecisions(page, "storage");
	let row = sidebar(page).locator("[data-decision-past]");
	await expect(row).toHaveCount(1);
	await row.click();
	let target = page.locator(
		`[data-document-view="decisions"] [data-plan-sidecar-questionnaire="${card}"]`,
	);
	await expect(target).toBeFocused();
	await expect(page).toHaveURL(new RegExp(`${path}$`));
}

test("a past decision opens in the document already open after its address was canonicalized", async ({ baseURL, join, page, room, seed }) => {
	let fixture = deckSeed({ before: "Before the decision." }, 1);
	await seed(fixture.source, fixture.state);
	await searchFinds(page, room, fixture.ids[0]!, () => roomPath(room));
	page = await join("ana");
	// From a page that holds no document, to the document by its id, as the landing page goes to the
	// last document: it opens at /channels/<id>, which the page then rewrites to its own address.
	await page.goto(`${baseURL}/decisions`);
	await page.locator(".navigation-shell").evaluate((shell, path) => {
		let link = document.createElement("a");
		link.href = path;
		link.textContent = "By id";
		shell.append(link);
		link.click();
	}, `/channels/${room}`);
	await ready(page);
	await expect(page).toHaveURL(new RegExp(`${roomPath(room)}$`));
	await opensFromSearch(page, fixture.ids[0]!, roomPath(room));
});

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

test("a past decision opens in the document already open after a rename", async ({ join, page, room, seed }) => {
	let fixture = deckSeed({ before: "# Original title\n\nBefore the decision." }, 1);
	await seed(fixture.source, fixture.state);
	await searchFinds(page, room, fixture.ids[0]!, () => new URL(page.url()).pathname);
	page = await join("ana");
	let renamed = await rename(page, `Renamed ${room.slice(0, 8)}`);
	await opensFromSearch(page, fixture.ids[0]!, renamed);
});

test("a past decision opens in the document opened at a historical address", async ({ join, page, room, seed }) => {
	let fixture = deckSeed({ before: "# Original title\n\nBefore the decision." }, 1);
	await seed(fixture.source, fixture.state);
	await searchFinds(page, room, fixture.ids[0]!, () => new URL(page.url()).pathname);
	page = await join("ana");
	let original = new URL(page.url()).pathname;
	let renamed = await rename(page, `Moved ${room.slice(0, 8)}`);
	// Opened again at the address it was first known by, which the page rewrites to its own.
	await page.goto(original);
	await ready(page);
	await expect(page).toHaveURL(new RegExp(`${renamed}$`));
	await opensFromSearch(page, fixture.ids[0]!, renamed);
});

test("a past decision opens in a document after its child, opened first, is closed", async ({ baseURL, join, page, room, seed }) => {
	let fixture = deckSeed({ before: "Before the decision." }, 1);
	await seed(fixture.source, fixture.state);
	let child = await seedChildChannel(
		Number(new URL(baseURL!).port),
		room,
		crypto.randomUUID(),
		"Child notes",
		"Child prose.\n",
	);
	await searchFinds(page, room, fixture.ids[0]!, () => roomPath(room));
	page = await join("ana");
	await page.goto(child.path);
	await expect(page).toHaveURL(new RegExp(`${child.path}$`));
	await page.getByRole("button", { name: `Back to Test ${room.slice(0, 8)}` }).first().click();
	await expect(page).toHaveURL(new RegExp(`${roomPath(room)}$`));
	await opensFromSearch(page, fixture.ids[0]!, roomPath(room));
});

test("a cancelled past decision opens its document saying its card is no longer there", async ({ join, page, room }) => {
	await page.route("**/api/decisions/history?*", async route => {
		await route.fulfill({
			json: {
				cards: [past(room, "withdrawn", { status: "cancelled", answer: undefined })],
				unavailable: [],
				refused: [],
			},
		});
	});
	page = await join("ana");
	await searchDecisions(page, "withdrawn");
	let row = sidebar(page).locator("[data-decision-past]");
	await expect(row).toContainText("Cancelled");
	await row.click();
	await expect(page.locator('[data-document-view="decisions"]').getByRole("alert")).toContainText(
		"That decision isn't in this document any more",
	);
});
