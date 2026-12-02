import { expect, roomPath, test } from "./room";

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
