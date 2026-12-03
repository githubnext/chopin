import { deckSeed } from "./decision-deck-fixtures";
import { seedChildChannel } from "./database";
import { content, expect, ready, roomPath, test } from "./room";

import type { Page } from "@playwright/test";
import type {
	DecisionHistoryCard,
	DecisionHistoryDetail,
	DecisionHistoryPage,
} from "../packages/protocol/decision-inbox";

/**
 * The Decisions list's search in the real navigation: past decisions are listed under the open
 * ones, asked for again once typing settles, a page at a time, and each opens in the inbox to read
 * and from there in its document; a link to a decision opens it in the document already open. The
 * history routes themselves, their access rule and their pages, are the server's tests; here they
 * answer from fixtures.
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

/** A past decision as the inbox reads it to show: settled, by ana. */
function detail(card: DecisionHistoryCard): DecisionHistoryDetail {
	return {
		card,
		value: {
			id: card.id,
			...(card.status === "cancelled" ? {} : { status: "discarded" as const }),
			by: "ana",
			questions: [{
				id: "q",
				header: card.title,
				prompt: card.prompt,
				multiple: false,
				options: [{ id: "o", label: "Option" }],
			}],
		},
		meta: {
			status: "discarded",
			origin: card.origin,
			resolver: "ana",
			involved: ["ana"],
			history: [],
			optionOrigins: {},
			refining: false,
			hasProse: false,
			proseOrphaned: false,
		},
	};
}

/** Answers each past decision's own read from what the list was given. */
async function pastReads(page: Page, cards: () => DecisionHistoryCard[]) {
	await page.route("**/api/decisions/history/*/*", async route => {
		let [, cardId] = new URL(route.request().url()).pathname.split("/").slice(-2);
		let found = cards().find(card => card.id === decodeURIComponent(cardId!));
		await route.fulfill(
			found ? { json: detail(found) } : { status: 404, json: { error: "decision not found" } },
		);
	});
}

test("past decisions are listed with nothing typed, a search asks again once typing settles and pages them, and one opens to read", async ({ join, page, room }) => {
	let asked: URLSearchParams[] = [];
	let shown: DecisionHistoryCard[] = [];
	await page.route("**/api/decisions/history*", async route => {
		let params = new URL(route.request().url()).searchParams;
		asked.push(params);
		let body: DecisionHistoryPage = !params.get("q")
			? { cards: [past(room, "older", { title: "Older" })], unavailable: [], refused: [] }
			: params.get("cursor") === "next"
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
		shown.push(...body.cards);
		await route.fulfill({ json: body });
	});
	await pastReads(page, () => shown);
	page = await join("ana");
	let sidebar = page.getByRole("complementary", { name: "Projects" });
	await sidebar.getByRole("tablist", { name: "Show in sidebar" }).getByRole("tab", {
		name: /^Decisions/,
	}).click();
	let rows = sidebar.locator("[data-decision-past]");
	// With nothing typed, every past decision, under the open ones.
	await expect(sidebar.getByRole("heading", { name: "Past decisions" })).toBeVisible();
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText("Older");
	expect(asked.map(params => params.get("q"))).toEqual([null]);

	let search = sidebar.getByRole("searchbox", { name: "Search decisions" });
	await search.pressSequentially("cadence");
	await expect(rows).toHaveCount(2);
	// Asked once more, for the words as they settled.
	expect(asked.map(params => params.get("q"))).toEqual([null, "cadence"]);
	await expect(rows.first()).toHaveAccessibleName(
		"Release cadence-1. Answered: Answer for cadence-1. score, Release plan",
	);
	await expect(rows.nth(1)).toContainText("Discarded");

	await sidebar.getByRole("button", { name: "Show more past decisions" }).click();
	await expect(rows).toHaveCount(3);
	expect(asked.at(-1)?.get("cursor")).toBe("next");
	await expect(sidebar.getByRole("button", { name: "Show more past decisions" })).toHaveCount(0);

	// Cleared, the list is every past decision again.
	await search.press("Escape");
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText("Older");

	await search.fill("cadence");
	await expect(rows).toHaveCount(2);
	await rows.nth(1).click();
	await expect(page).toHaveURL(new RegExp(`/decisions/past/${room}/names$`));
	let card = page.locator(`[data-past-card="${room}/names"]`);
	await expect(card).toContainText("Discarded by @ana");
	await expect(rows.nth(1)).toHaveAttribute("aria-current", "page");
	await page.getByRole("link", { name: "Open in document" }).click();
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
	await page.route("**/api/decisions/history*", async route => {
		let q = new URL(route.request().url()).searchParams.get("q");
		if (!q) return route.fulfill({ json: { cards: [], unavailable: [], refused: [] } });
		asked.push(q);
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
 * Follows a link to the card in the document already open, as one in Chat or the document's prose
 * is followed, and checks its card is the one the view shows.
 */
async function opensByLink(page: Page, card: string, path: string) {
	await page.locator(".navigation-shell").evaluate((shell, href) => {
		let link = document.createElement("a");
		link.href = href;
		link.textContent = "Link to the decision";
		link.dataset.decisionLink = "";
		shell.append(link);
	}, `${path}?decision=${card}`);
	let target = page.locator(
		`[data-document-view="decisions"] [data-plan-sidecar-questionnaire="${card}"]`,
	);
	// A document just opened can still move the focus as its view settles, on a loaded runner a
	// moment after the card took it; that is not what this is about, so the link is followed again
	// until the card holds it. Each time is a navigation of its own, which the view takes anew.
	await expect(async () => {
		await page.locator("[data-decision-link]").click();
		await expect(target).toBeFocused({ timeout: 2_000 });
	}).toPass({ timeout: 15_000 });
	await expect(page).toHaveURL(new RegExp(`${path}$`));
}

test("a link to a decision opens it in the document already open after its address was canonicalized", async ({ baseURL, join, page, room, seed }) => {
	let fixture = deckSeed({ before: "Before the decision." }, 1);
	await seed(fixture.source, fixture.state);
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
	await opensByLink(page, fixture.ids[0]!, roomPath(room));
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

test("a link to a decision opens it in the document already open after a rename", async ({ join, page, room, seed }) => {
	let fixture = deckSeed({ before: "# Original title\n\nBefore the decision." }, 1);
	await seed(fixture.source, fixture.state);
	page = await join("ana");
	let renamed = await rename(page, `Renamed ${room.slice(0, 8)}`);
	await opensByLink(page, fixture.ids[0]!, renamed);
});

test("a link to a decision opens it in the document opened at a historical address", async ({ join, page, room, seed }) => {
	let fixture = deckSeed({ before: "# Original title\n\nBefore the decision." }, 1);
	await seed(fixture.source, fixture.state);
	page = await join("ana");
	let original = new URL(page.url()).pathname;
	let renamed = await rename(page, `Moved ${room.slice(0, 8)}`);
	// Opened again at the address it was first known by, which the page rewrites to its own.
	await page.goto(original);
	await ready(page);
	await expect(page).toHaveURL(new RegExp(`${renamed}$`));
	await opensByLink(page, fixture.ids[0]!, renamed);
});

test("a link to a decision opens it in a document after its child, opened first, is closed", async ({ baseURL, join, page, room, seed }) => {
	let fixture = deckSeed({ before: "Before the decision." }, 1);
	await seed(fixture.source, fixture.state);
	let child = await seedChildChannel(
		Number(new URL(baseURL!).port),
		room,
		crypto.randomUUID(),
		"Child notes",
		"Child prose.\n",
	);
	page = await join("ana");
	await page.goto(child.path);
	await expect(page).toHaveURL(new RegExp(`${child.path}$`));
	let back = page.getByRole("button", { name: `Back to Test ${room.slice(0, 8)}` });
	await back.first().click();
	await expect(page).toHaveURL(new RegExp(`${roomPath(room)}$`));
	// Once the child has gone: the link is followed in the document, not during its leaving.
	await expect(back).toHaveCount(0);
	await opensByLink(page, fixture.ids[0]!, roomPath(room));
});

test("a cancelled past decision reads who cancelled it, and its document says its card is no longer there", async ({ join, page, room }) => {
	let withdrawn = past(room, "withdrawn", { status: "cancelled", answer: undefined });
	await page.route("**/api/decisions/history*", async route => {
		await route.fulfill({ json: { cards: [withdrawn], unavailable: [], refused: [] } });
	});
	await pastReads(page, () => [withdrawn]);
	page = await join("ana");
	await searchDecisions(page, "withdrawn");
	let row = sidebar(page).locator("[data-decision-past]");
	await expect(row).toContainText("Cancelled");
	await row.click();
	let card = page.locator(`[data-past-card="${room}/withdrawn"]`);
	await expect(card).toContainText("How should we handle withdrawn?");
	await expect(card).toContainText("Cancelled by @ana");
	await page.getByRole("link", { name: "Open in document" }).click();
	await expect(page.locator('[data-document-view="decisions"]').getByRole("alert")).toContainText(
		"That decision isn't in this document any more",
	);
});
