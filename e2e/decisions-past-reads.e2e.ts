import { expect, test } from "./room";

import type { Page, WebSocketRoute } from "@playwright/test";
import type {
	DecisionHistoryCard,
	DecisionHistoryPage,
	DecisionInboxCard,
} from "../packages/protocol/decision-inbox";

/**
 * When the Decisions list reads its past decisions again, in the real navigation: only once a card
 * leaves the open list, one read at a time, so a Show more and a refresh never undo or drop each
 * other, and a repository GitHub refuses takes its past decisions with it at once. The inbox's
 * routes answer from what each test holds; the sidebar socket is the server's, with the frames a
 * test sends added.
 */
const PAGE = 25;

function settled(room: string, id: string, repositoryId = "R_score"): DecisionHistoryCard {
	return {
		id,
		channelId: room,
		documentTitle: "Release plan",
		path: `/documents/octo-org/score/${id}`,
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: repositoryId === "R_score" ? "score" : "other",
		title: `Settled ${id}`,
		prompt: `What about ${id}?`,
		questions: 1,
		status: "answered",
		answer: `Answer ${id}`,
		origin: "planner",
	};
}

function open(room: string, id: string, draft = false): DecisionInboxCard {
	return {
		id,
		generation: 1,
		channelId: room,
		channelRevision: 1,
		documentTitle: "Release plan",
		path: `/documents/octo-org/score/${id}`,
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		projectPosition: 0,
		title: `Open ${id}`,
		prompt: `What about ${id}?`,
		questions: 1,
		unanswered: 1,
		status: "open",
		origin: "planner",
		draft,
		canAnswer: true,
		seen: true,
	};
}

type Asked = { cursor: string | null; q: string | null };

/**
 * The inbox's routes for `room`: its open cards and the past decisions, pages of 25 after the
 * cursor "p2", which a test changes as it goes; a request it holds waits until let go.
 */
async function routes(page: Page, room: string) {
	let state = {
		open: [open(room, "x")],
		revision: 1,
		past: Array.from(
			{ length: 27 },
			(_, index) => settled(room, `p${String(index).padStart(2, "0")}`),
		),
	};
	let asked: Asked[] = [];
	let holds: Array<{ match: (asked: Asked) => boolean; started: () => void; gate: Promise<void> }> =
		[];
	await page.route(url => url.pathname === "/api/decisions", async route => {
		let channelId = new URL(route.request().url()).searchParams.get("channel");
		await route.fulfill({
			json: channelId
				? {
					channelId,
					channelRevision: state.revision,
					cards: state.open.filter(card => card.channelId === channelId)
						.map(card => ({ ...card, channelRevision: state.revision })),
				}
				: { cards: state.open, total: state.open.length, unavailable: [], refused: [] },
		});
	});
	await page.route("**/api/decisions/history*", async route => {
		let params = new URL(route.request().url()).searchParams;
		let request = { cursor: params.get("cursor"), q: params.get("q") };
		asked.push(request);
		let hold = holds.find(value => value.match(request));
		if (hold) {
			holds.splice(holds.indexOf(hold), 1);
			hold.started();
			await hold.gate;
		}
		let from = request.cursor === "p2" ? PAGE : 0;
		let body: DecisionHistoryPage = {
			cards: state.past.slice(from, from + PAGE),
			...(from === 0 && state.past.length > PAGE ? { next: "p2" } : {}),
			unavailable: [],
			refused: [],
		};
		// One the page let go of has nobody to answer.
		await route.fulfill({ json: body }).catch(() => {});
	});
	let socket: WebSocketRoute | undefined;
	await page.routeWebSocket(url => url.pathname === "/ws/sidebar", route => {
		socket = route;
		let server = route.connectToServer();
		route.onMessage(message => server.send(message));
		server.onMessage(message => route.send(message));
	});
	return {
		state,
		asked,
		/** Holds the next request that matches until the returned `release`, once it is sent. */
		hold(match: (asked: Asked) => boolean) {
			let gate = Promise.withResolvers<void>();
			let started = Promise.withResolvers<void>();
			holds.push({ match, started: started.resolve, gate: gate.promise });
			return { started: started.promise, release: () => gate.resolve() };
		},
		/** The server says the room's open cards changed, at the next revision. */
		changed() {
			state.revision++;
			socket!.send(JSON.stringify({
				kind: "sidebar:cards",
				ts: 0,
				repositoryId: "R_score",
				channelId: room,
				revision: state.revision,
			}));
		},
		unwatched(repositoryIds: string[]) {
			socket!.send(JSON.stringify({ kind: "sidebar:unwatched", ts: 0, repositoryIds }));
		},
	};
}

function sidebar(page: Page) {
	return page.getByRole("complementary", { name: "Projects" });
}

/** Opens the Decisions list, its first page of past decisions shown. */
async function decisions(page: Page) {
	await sidebar(page).getByRole("tablist", { name: "Show in sidebar" }).getByRole("tab", {
		name: /^Decisions/,
	}).click();
	await expect(sidebar(page).locator("[data-decision-row]")).toHaveCount(1);
	await expect(sidebar(page).locator("[data-decision-past]")).toHaveCount(PAGE);
}

/** The past rows shown: how many, the first, and whether more can be shown. */
async function pastShown(page: Page) {
	let rows = sidebar(page).locator("[data-decision-past]");
	let keys = await rows.evaluateAll(found =>
		found.map(row => row.getAttribute("data-decision-past")!.split("/")[1])
	);
	let more = await sidebar(page).getByRole("button", { name: "Show more past decisions" }).count();
	return { count: keys.length, first: keys[0], more: more > 0 };
}

/** The room's open card is answered: it leaves the open cards and is the newest past decision. */
function answer(inbox: Awaited<ReturnType<typeof routes>>, room: string) {
	inbox.state.open = [];
	inbox.state.past = [settled(room, "x"), ...inbox.state.past];
	inbox.changed();
}

test("a refresh that lands after Show more was asked keeps the page Show more reads", async ({ join, page, room }) => {
	let inbox = await routes(page, room);
	page = await join("ana");
	await decisions(page);

	let refresh = inbox.hold(asked => asked.cursor === null);
	answer(inbox, room);
	await refresh.started;
	// Asked for while the refresh is on its way: it waits for it rather than racing it.
	await sidebar(page).getByRole("button", { name: "Show more past decisions" }).click();
	refresh.release();
	await expect.poll(() => pastShown(page)).toEqual({ count: 28, first: "x", more: false });
});

test("a refresh asked while Show more is on its way never drops it, and reads both pages again", async ({ join, page, room }) => {
	let inbox = await routes(page, room);
	page = await join("ana");
	await decisions(page);

	let more = inbox.hold(asked => asked.cursor === "p2");
	await sidebar(page).getByRole("button", { name: "Show more past decisions" }).click();
	await more.started;
	answer(inbox, room);
	// The open card leaves; the past decisions are read again once the page on its way lands.
	await expect(sidebar(page).locator("[data-decision-row]")).toHaveCount(0);
	more.release();
	await expect.poll(() => pastShown(page)).toEqual({ count: 28, first: "x", more: false });
});

test("past decisions are read again only when a card leaves the open list", async ({ join, page, room }) => {
	let inbox = await routes(page, room);
	page = await join("ana");
	await decisions(page);
	// Settled: one read of the first page, however the open list's first read fell.
	await page.waitForTimeout(800);
	expect(inbox.asked).toEqual([{ cursor: null, q: null }]);

	// Someone starts an answer on the open card: its document is read again, and nothing leaves.
	inbox.state.open = [open(room, "x", true)];
	let documentRead = page.waitForRequest(request =>
		new URL(request.url()).searchParams.get("channel") === room
	);
	inbox.changed();
	await documentRead;
	await page.waitForTimeout(800);
	expect(inbox.asked).toHaveLength(1);

	// It is answered: it leaves, and the past decisions are read again.
	answer(inbox, room);
	await expect.poll(() => pastShown(page)).toMatchObject({ count: PAGE, first: "x" });
	expect(inbox.asked).toEqual([{ cursor: null, q: null }, { cursor: null, q: null }]);
});

test("a repository GitHub refuses takes its past decisions with it at once", async ({ join, page, room }) => {
	let inbox = await routes(page, room);
	inbox.state.past = [
		...inbox.state.past.slice(0, 20),
		settled(room, "elsewhere", "R_other"),
	];
	page = await join("ana");
	await sidebar(page).getByRole("tablist", { name: "Show in sidebar" }).getByRole("tab", {
		name: /^Decisions/,
	}).click();
	let past = sidebar(page).locator("[data-decision-past]");
	await expect(past).toHaveCount(21);

	// Whatever is read next is held: the rows leave before it, not with it.
	let refresh = inbox.hold(asked => asked.cursor === null);
	inbox.state.open = [];
	inbox.state.past = inbox.state.past.filter(card => card.repositoryId !== "R_score");
	inbox.unwatched(["R_score"]);
	await expect(past).toHaveCount(1);
	await expect(past.first()).toHaveAttribute("data-decision-past", `${room}/elsewhere`);
	refresh.release();
	await expect(past).toHaveCount(1);
});
