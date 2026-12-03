/**
 * A burst of quick tool calls is one stretch of work: chopin's working row keeps its pen scribble
 * and its words steady through it rather than flashing at every call, and the turn ending still
 * clears it at once. A scripted Planner sends each burst on a fixed clock (20 calls, one every
 * 30ms, each running for 15ms); the page records the row at every change to the document and at
 * every frame, and the counts are of what it drew.
 */

import AxeBuilder from "@axe-core/playwright";

import { chatInput, fillChat } from "./chat-input";
import { expect, test } from "./room";

import type { Chat } from "../packages/protocol/index";
import type { Page } from "@playwright/test";

function chatPane(page: Page) {
	return page.getByRole("complementary", { includeHidden: true, name: "Chat" });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** How long a pass of the scribble's stroke takes (`--duration-linger` four times). */
const STROKE_MS = 2_400;

async function scriptPlanner(page: Page) {
	let send: ((frame: Record<string, unknown>) => void) | undefined;
	let started = Promise.withResolvers<void>();
	let calls = 0;
	await page.route("**/api/session", async route => {
		let response = await route.fetch();
		await route.fulfill({
			response,
			json: { ...await response.json() as Record<string, unknown>, agent: true },
		});
	});
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		send = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => {
			if (typeof message !== "string") return server.send(message);
			let frame = JSON.parse(message) as { kind?: string; rid?: string; text?: string };
			if (frame.kind !== "chat:send") return server.send(message);
			send?.({ kind: "chat:send", ts: 0, rid: frame.rid, id: "sent" });
			send?.({
				kind: "chat:message",
				ts: 0,
				entry: {
					id: "sent",
					author: { kind: "member", handle: "ana" },
					text: frame.text ?? "",
					ts: 1_700_000_000,
					to: "planner",
				},
			});
			let turn: Chat.Turn = {
				id: "turn-1",
				handle: "ana",
				started: 1_700_000_001,
				entryOffset: 1,
				responded: false,
			};
			send?.({ kind: "chat:state", ts: 0, busy: true, turn });
			// The entry the turn's calls are filed on, as the server makes one: until a call is on it,
			// the turn's row is drawn on a placeholder of its own.
			send?.({
				kind: "chat:message",
				ts: 0,
				entry: { id: "calls", author: { kind: "agent" }, text: "", ts: 1_700_000_001 },
			});
			started.resolve();
		});
		server.onMessage(message => route.send(message));
	});

	let tool = (activity: Chat.Activity) =>
		send?.({ kind: "chat:tool", ts: 0, entry: "calls", activity });

	return {
		started: started.promise,
		/** `count` calls, one every `every` ms, each running for `runs` ms. */
		async burst(count = 20, every = 30, runs = 15) {
			for (let index = 0; index < count; index++) {
				let id = `call-${++calls}`;
				tool({ id, name: "read_plan", status: "running", args: "{}" });
				await sleep(runs);
				tool({ id, name: "read_plan", status: "done", result: "Read.", took: runs });
				await sleep(every - runs);
			}
		},
		end() {
			send?.({
				kind: "chat:message",
				ts: 0,
				entry: { id: "answer", author: { kind: "agent" }, text: "Done.", ts: 1_700_000_002 },
			});
			send?.({ kind: "chat:state", ts: 0, busy: false });
		},
	};
}

type Window = {
	/** The headline's scribble drawn or not, and its words, each time either changed. */
	samples: { scribble: boolean; label: string }[];
	/** Headline words brought in (drawn faded as they rose), and scribbles put on the calls' lines. */
	entered: number;
	rowScribbles: number;
	/** Frames that drew the headline's words faded (below 90% opacity). */
	faint: number;
	frames: number;
	/** What the polite live region said, each time it changed. */
	spoken: string[];
	/** Times, on the page's clock, at which the headline scribble's stroke went back to its start. */
	restarts: number[];
};

/** Records chopin's working row on every change to the page and every frame, from now on. */
async function record(page: Page) {
	await page.evaluate(() => {
		let ids = new WeakMap<Element, number>();
		let next = 0;
		let id = (element: Element) => {
			if (!ids.has(element)) ids.set(element, ++next);
			return ids.get(element)!;
		};
		let window_ = {
			samples: [] as { scribble: boolean; label: string }[],
			entered: new Set<number>(),
			rowScribbles: new Set<number>(),
			faint: 0,
			frames: 0,
			spoken: [] as string[],
			restarts: [] as number[],
		};
		let seen = { entered: new Set<number>(), rowScribbles: new Set<number>() };
		let stroke: number | undefined;
		let sample = (framed: boolean) => {
			let work = document.querySelector(".chat-work[data-work-active='true']");
			let row = work?.querySelector(".chat-work-row");
			let scribble = row?.querySelector("[data-slot='trace-scribble']");
			let title = row?.querySelector("[data-slot='trace-title']");
			for (
				let line of work?.querySelectorAll(
					"[data-slot='trace-collapsible-content'] [data-slot='trace-scribble']",
				) ?? []
			) {
				if (seen.rowScribbles.has(id(line))) continue;
				seen.rowScribbles.add(id(line));
				window_.rowScribbles.add(id(line));
			}
			let entry = { scribble: !!scribble, label: title?.textContent ?? "" };
			let last = window_.samples.at(-1);
			if (!last || last.scribble !== entry.scribble || last.label !== entry.label) {
				window_.samples.push(entry);
			}
			let spoken = document.querySelector("[data-chat-work-announcer]")?.textContent ?? "";
			if (window_.spoken.at(-1) !== spoken) window_.spoken.push(spoken);
			if (!framed) return;
			if (title) {
				window_.frames++;
				if (Number(getComputedStyle(title).opacity) < 0.9) {
					window_.faint++;
					if (!seen.entered.has(id(title))) {
						seen.entered.add(id(title));
						window_.entered.add(id(title));
					}
				}
			}
			let path = scribble?.querySelector("path");
			let offset = path ? Number.parseFloat(getComputedStyle(path).strokeDashoffset) : undefined;
			// The stroke runs from 1 (nothing drawn) to -1 (wiped): going back up is a new pass.
			if (offset !== undefined && stroke !== undefined && offset > stroke + 0.5) {
				window_.restarts.push(performance.now());
			}
			stroke = offset;
		};
		sample(false);
		new MutationObserver(() => sample(false)).observe(document.body, {
			attributes: true,
			characterData: true,
			childList: true,
			subtree: true,
		});
		let frame = () => {
			sample(true);
			requestAnimationFrame(frame);
		};
		requestAnimationFrame(frame);
		(globalThis as unknown as { workWindow: () => unknown }).workWindow = () => {
			let read = {
				...window_,
				entered: window_.entered.size,
				rowScribbles: window_.rowScribbles.size,
			};
			window_.samples = window_.samples.slice(-1);
			window_.entered = new Set();
			window_.rowScribbles = new Set();
			window_.faint = 0;
			window_.frames = 0;
			window_.spoken = window_.spoken.slice(-1);
			window_.restarts = [];
			return read;
		};
	});
	return () =>
		page.evaluate(() => (globalThis as unknown as { workWindow: () => Window }).workWindow());
}

function counted({ samples, spoken }: Window) {
	let shows = 0;
	let hides = 0;
	let labels = 0;
	for (let index = 1; index < samples.length; index++) {
		let before = samples[index - 1]!;
		let after = samples[index]!;
		if (!before.scribble && after.scribble) shows++;
		if (before.scribble && !after.scribble) hides++;
		if (before.label !== after.label) labels++;
	}
	return { shows, hides, labels, spoken: spoken.length - 1 };
}

async function startTurn(page: Page, join: (handle: string) => Promise<Page>) {
	let planner = await scriptPlanner(page);
	let chat = chatPane(await join("ana"));
	await fillChat(chatInput(chat), "@chopin Read the plan closely.");
	await chatInput(chat).press("Enter");
	await planner.started;
	let work = chat.locator(".chat-work[data-work-active='true']");
	await expect(work.locator(".chat-work-row [data-slot='trace-scribble']")).toHaveCount(1);
	await expect(work).toContainText("Getting oriented");
	// The turn's first words have risen in, so what is counted from here is the burst's alone.
	await expect.poll(() =>
		work.locator(".chat-work-row [data-slot='trace-title']").evaluate(title =>
			getComputedStyle(title).opacity
		)
	).toBe("1");
	return { chat, planner, work };
}

/** Each burst: the scribble shown and hidden at most once, and its words changed at most twice. */
function expectSteady(window: Window) {
	let { hides, labels, shows, spoken } = counted(window);
	expect(shows).toBeLessThanOrEqual(1);
	expect(hides).toBeLessThanOrEqual(1);
	// Into the burst's work, then out of it once the turn has sat between calls for the hold.
	expect(labels).toBeLessThanOrEqual(2);
	expect(window.entered).toBeLessThanOrEqual(2);
	expect(spoken).toBeLessThanOrEqual(2);
}

test("a burst of quick tool calls keeps chopin's working row and its scribble steady", async ({ join, page }) => {
	let { planner, work } = await startTurn(page, join);
	let read = await record(page);
	// chopin thinks before its first call, so the scribble is well into its stroke as its row moves
	// to the message that holds the calls.
	await sleep(1_000);

	await planner.burst();
	await sleep(1_500);
	let first = await read();
	expectSteady(first);
	expect(first.samples.at(-1)).toEqual({ scribble: true, label: "Reviewing the next step" });

	await planner.burst();
	await sleep(1_500);
	let second = await read();
	expectSteady(second);

	// Every scribble keeps the page's time: each pass of its stroke starts on the page's beat, never
	// over again from the start as its row is drawn anew.
	let passes = [...first.restarts, ...second.restarts];
	expect(passes.length).toBeGreaterThanOrEqual(2);
	for (let at of passes) expect(at % STROKE_MS).toBeLessThan(100);

	// A real end of the turn clears the row at once, the words of the burst still within their dwell.
	await planner.burst(5);
	planner.end();
	await expect(work).toHaveCount(0, { timeout: 500 });
});

test("an open list of calls draws no scribble for calls quicker than the hold", async ({ join, page }) => {
	let { planner, work } = await startTurn(page, join);
	await planner.burst(1);
	await work.getByRole("button", { name: /Getting oriented|Gathering context|Reviewing/ }).click();
	await expect(work.getByText("Read plan", { exact: true })).toBeVisible();
	let read = await record(page);

	await planner.burst();
	await sleep(1_500);
	let window = await read();
	expectSteady(window);
	expect(window.rowScribbles).toBe(0);
	await expect(work.getByRole("listitem")).toHaveCount(21);
	let results = await new AxeBuilder({ page }).include(".chat-work").analyze();
	expect(results.violations).toEqual([]);
	planner.end();
	await expect(work).toHaveCount(0, { timeout: 500 });
});

test("under reduced motion a burst changes nothing that moves, and the same few words", async ({ join, page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	let { planner, work } = await startTurn(page, join);
	let read = await record(page);

	await planner.burst();
	await sleep(1_500);
	let window = await read();
	expectSteady(window);
	expect(window.faint).toBe(0);
	expect(window.restarts).toEqual([]);
	planner.end();
	await expect(work).toHaveCount(0, { timeout: 500 });
});
