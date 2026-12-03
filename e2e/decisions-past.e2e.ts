import AxeBuilder from "@axe-core/playwright";

import { seedDecisionDocument } from "./decision-inbox-seed";
import { authenticate, expect, test } from "./room";

import type { Page } from "@playwright/test";
import type { DecisionInboxDetail } from "../packages/protocol/decision-inbox";
import type { SeededDocument } from "./decision-inbox-seed";

/**
 * The Decisions tab on a real server, its documents stored as commits store them: open decisions
 * and the past ones under them in two projects, searched by question, answer and document, each
 * past one opened in the inbox to read. The person pushes to both projects and has no other.
 */
const ALPHA = { id: "R_archive_8", owner: "octo-org", name: "archive-8" };
const BETA = { id: "R_archive_9", owner: "octo-org", name: "archive-9" };
const HOUR = 3_600;

function sidebar(page: Page) {
	return page.getByRole("complementary", { name: "Projects" });
}

/** Signs in someone who has the two projects in their sidebar, and opens the inbox. */
async function inbox(page: Page, baseURL: string, handle: string) {
	await authenticate(page, handle, baseURL);
	for (let repository of [ALPHA, BETA]) {
		let added = await page.request.post("/api/navigation/projects", {
			data: { owner: repository.owner, repository: repository.name },
			headers: { origin: baseURL },
		});
		expect(added.status()).toBe(201);
	}
	await page.goto("/decisions");
	await expect(page.locator("[data-inbox-card]")).toBeVisible();
}

/**
 * Shows every past decision, a page at a time, as other runs' decisions in the same projects may
 * fill the first page, and checks paging neither skipped nor repeated a row.
 */
async function showEveryPast(page: Page) {
	let past = sidebar(page).locator("[data-decision-past]");
	let more = sidebar(page).getByRole("button", { name: "Show more past decisions" });
	await expect(past.first()).toBeVisible();
	while (await more.isVisible()) {
		let shown = await past.count();
		await more.click();
		await expect.poll(() => past.count()).toBeGreaterThan(shown);
	}
	let keys = await past.evaluateAll(rows =>
		rows.map(row => row.getAttribute("data-decision-past"))
	);
	expect(new Set(keys).size).toBe(keys.length);
}

function key(document: SeededDocument, index: number): string {
	return `${document.id}/${document.cards[index]!.id}`;
}

/** Every row of this test's documents, open or past, by its card's key. */
async function rows(page: Page, documents: SeededDocument[]) {
	let read = async (attribute: string) =>
		(await sidebar(page).locator(`[${attribute}]`).evaluateAll(
			(found, name) => found.map(row => row.getAttribute(name)!),
			attribute,
		)).filter(value => documents.some(document => value.startsWith(`${document.id}/`)));
	return { open: await read("data-decision-row"), past: await read("data-decision-past") };
}

test("the Decisions tab lists past decisions under the open ones, finds them by question, answer and document, and opens each to read", async ({ baseURL, page }) => {
	let port = Number(new URL(baseURL!).port);
	let run = crypto.randomUUID().slice(0, 6);
	let now = Math.floor(Date.now() / 1_000);
	let release = await seedDecisionDocument(port, ALPHA, `Release plan ${run}`, [
		{
			header: "Rollout",
			prompt: "How should we roll out the release?",
			options: ["Canary first", "All at once"],
			status: "open",
			askedAt: now - 60,
		},
		{
			header: "Cadence",
			prompt: `How often should we cut a quarry${run} release?`,
			options: ["Weekly", `Every lantern${run} fortnight`],
			status: "answered",
			chosen: 1,
			askedAt: now - 30 * HOUR,
			resolver: "mona",
			settledAt: now - 20 * HOUR,
		},
		{
			header: "Changelog",
			prompt: "Who writes the changelog?",
			options: ["The release captain", "Each author"],
			status: "discarded",
			askedAt: now - 50 * HOUR,
			resolver: "mona",
			settledAt: now - 40 * HOUR,
		},
	]);
	let reading = await seedDecisionDocument(port, BETA, `Reading list harbor${run}`, [
		{
			header: "Format",
			prompt: "What format should notes use?",
			options: ["Markdown", "Plain text"],
			status: "open",
			askedAt: now - 26 * HOUR,
		},
		{
			header: "Sharing",
			prompt: "Who can see the reading list?",
			options: ["Everyone", "Only the team"],
			status: "answered",
			chosen: 1,
			askedAt: now - 9 * 24 * HOUR,
			resolver: "ana",
			settledAt: now - 8 * 24 * HOUR,
		},
		{
			header: "Archive",
			prompt: "Should old notes be archived?",
			options: ["Yes", "No"],
			status: "cancelled",
			askedAt: now - 12 * 24 * HOUR,
			resolver: "mona",
			settledAt: now - 11 * 24 * HOUR,
		},
		{
			header: "Locks",
			prompt: "Should a reader wait on the writer's lock?",
			options: ["Yes", "No"],
			status: "expired",
			askedAt: now - 14 * 24 * HOUR,
		},
	]);
	let documents = [release, reading];
	await inbox(page, baseURL!, `document-creator-${run}`);
	let list = sidebar(page);

	// One search field: the documents' search is ⌘K alone, with no bar of its own here.
	await expect(list.getByRole("searchbox", { name: "Search decisions" })).toBeVisible();
	await expect(list.getByRole("button", { name: /^Search/ })).toHaveCount(0);

	// With nothing typed, every decision is in one list or the other, once: open ones open, newest
	// first, and the past ones under them, newest asked first, a page at a time.
	await expect(list.getByRole("heading", { name: "Past decisions" })).toBeVisible();
	await showEveryPast(page);
	await expect.poll(() => rows(page, documents)).toEqual({
		open: [key(release, 0), key(reading, 0)],
		past: [key(release, 1), key(release, 2), key(reading, 1), key(reading, 2), key(reading, 3)],
	});
	await expect(list.locator(`[data-decision-past="${key(release, 1)}"]`)).toContainText(
		`Every lantern${run} fortnight`,
	);
	await expect(list.locator(`[data-decision-past="${key(reading, 2)}"]`)).toContainText(
		"Cancelled",
	);

	// A past decision opens in the inbox to read: the answer chosen, who answered, and nothing to
	// answer or for K and J to step to.
	await list.locator(`[data-decision-past="${key(release, 1)}"]`).click();
	let address = `/decisions/past/${release.id}/${release.cards[1]!.id}`;
	await expect(page).toHaveURL(new RegExp(`${address}$`));
	let card = page.locator(`[data-past-card="${key(release, 1)}"]`);
	await expect(card.locator(".question-option[data-selected]")).toContainText(
		`Every lantern${run} fortnight`,
	);
	await expect(card).toContainText("Answered by @mona");
	await expect(card.getByRole("radio")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
	await expect(list.locator(`[data-decision-past="${key(release, 1)}"]`)).toHaveAttribute(
		"aria-current",
		"page",
	);
	await page.locator("body").press("j");
	await page.locator("body").press("k");
	await expect(page).toHaveURL(new RegExp(`${address}$`));
	await expect(page.getByRole("link", { name: "Open in document" })).toHaveAttribute(
		"href",
		`${release.path}?decision=${release.cards[1]!.id}`,
	);
	let audit = await new AxeBuilder({ page }).include("[data-project-sidebar]").include(
		".decisions-inbox",
	).analyze();
	expect(
		audit.violations.map(violation =>
			`${violation.id}: ${violation.help} ${violation.nodes.map(node => node.html).join(" ")}`
		),
	).toEqual([]);

	// Its question's words, its answer's and its document's each find it, the search narrowing the
	// open decisions too.
	let search = list.getByRole("searchbox", { name: "Search decisions" });
	for (let words of [`quarry${run}`, `lantern${run} fortnight`]) {
		await search.fill(words);
		await expect.poll(() => rows(page, documents)).toEqual({ open: [], past: [key(release, 1)] });
	}
	await search.fill(`harbor${run}`);
	await expect.poll(() => rows(page, documents)).toEqual({
		open: [key(reading, 0)],
		past: [key(reading, 1), key(reading, 2), key(reading, 3)],
	});
	await search.fill(`release plan ${run}`);
	await expect.poll(() => rows(page, documents)).toEqual({
		open: [key(release, 0)],
		past: [key(release, 1), key(release, 2)],
	});

	// Every settled one found opens, saying how it closed.
	let closed: Array<[SeededDocument, number, string, RegExp]> = [
		[release, 2, `release plan ${run}`, /Discarded by @mona/],
		[reading, 1, `harbor${run}`, /Answered by @ana/],
		[reading, 2, `harbor${run}`, /Should old notes be archived\?\s*Cancelled by @mona/],
		[reading, 3, `harbor${run}`, /Nobody answered this question/],
	];
	for (let [document, index, words, outcome] of closed) {
		await search.fill(words);
		let row = list.locator(`[data-decision-past="${key(document, index)}"]`);
		await row.click();
		let opened = page.locator(`[data-past-card="${key(document, index)}"]`);
		await expect(opened).toContainText(outcome);
		await expect(opened.getByRole("radio")).toHaveCount(0);
		await expect(page.getByRole("link", { name: document.title, exact: true })).toBeVisible();
	}

	// Nor does the inbox's answer route take one.
	let answered = release.cards[1]!;
	let refused = await page.request.post(`/api/decisions/${release.id}/${answered.id}/answer`, {
		data: { revision: 9, answers: { [answered.question]: { optionIds: [answered.optionIds[0]] } } },
		headers: { origin: baseURL! },
	});
	expect(refused.status()).toBe(409);
	expect(await refused.json()).toMatchObject({ ok: false, code: "already-settled" });
});

test("a decision answered while the page is open moves to the past decisions, never in both lists", async ({ baseURL, browser, page }) => {
	let port = Number(new URL(baseURL!).port);
	let run = crypto.randomUUID().slice(0, 6);
	let now = Math.floor(Date.now() / 1_000);
	let migration = await seedDecisionDocument(port, ALPHA, `Storage migration ${run}`, [
		{
			header: "Storage",
			prompt: "Where should room state live?",
			options: ["In PostgreSQL", "On disk"],
			status: "open",
			askedAt: now - 2 * HOUR,
		},
		{
			header: "Backfill",
			prompt: "When should the backfill run?",
			options: ["At startup", "On first read"],
			status: "answered",
			chosen: 0,
			askedAt: now - 4 * 24 * HOUR,
			resolver: "mona",
			settledAt: now - 3 * 24 * HOUR,
		},
	]);
	let handle = `document-creator-${run}`;
	await inbox(page, baseURL!, handle);
	await showEveryPast(page);
	await expect.poll(() => rows(page, [migration])).toEqual({
		open: [key(migration, 0)],
		past: [key(migration, 1)],
	});
	// From here on, a card in both lists at once is remembered.
	let storage = key(migration, 0);
	await page.evaluate(card => {
		let state = window as unknown as { both?: boolean };
		let check = () => {
			if (
				document.querySelector(`[data-decision-row="${card}"]`)
				&& document.querySelector(`[data-decision-past="${card}"]`)
			) state.both = true;
		};
		new MutationObserver(check).observe(document.body, { childList: true, subtree: true });
	}, storage);

	// Answered elsewhere, through the inbox's own route, as someone with the same projects.
	let elsewhere = await browser.newContext({ baseURL: baseURL! });
	try {
		let other = await elsewhere.newPage();
		await authenticate(other, handle, baseURL!);
		let open = migration.cards[0]!;
		let detail = await (await other.request.get(`/api/decisions/${migration.id}/${open.id}`))
			.json() as DecisionInboxDetail;
		let saved = await other.request.post(`/api/decisions/${migration.id}/${open.id}/answer`, {
			data: {
				revision: detail.card.revision,
				answers: { [open.question]: { optionIds: [open.optionIds[1]] } },
			},
			headers: { origin: baseURL! },
		});
		expect(await saved.json()).toMatchObject({ ok: true });
	} finally {
		await elsewhere.close();
	}

	await expect.poll(() => rows(page, [migration])).toEqual({
		open: [],
		past: [key(migration, 0), key(migration, 1)],
	});
	await expect(sidebar(page).locator(`[data-decision-past="${storage}"]`)).toContainText("On disk");
	expect(await page.evaluate(() => (window as unknown as { both?: boolean }).both ?? false))
		.toBe(false);
	await sidebar(page).locator(`[data-decision-past="${storage}"]`).click();
	await expect(page.locator(`[data-past-card="${storage}"]`)).toContainText("Answered by @");
});
