/**
 * A long Chat stays quick to hover, to type beside and to resize. Each test counts what the page
 * does, not how long it takes, so that a busy machine cannot fail it and a regression cannot pass:
 *
 * - the pointer crossing messages restyles a message or two, not the whole transcript;
 * - scrolling under a resting pointer, and sweeping it, lays out nothing the page's own scripts ask
 *   for and restyles the rows the pointer leaves and reaches, tens of elements, not hundreds;
 * - a key typed in the composer renders none of the transcript's messages again;
 * - a word streamed into a reply, a reaction or a tool call renders the one message it changes;
 * - a step of a Chat resize lays the page out a few times, not once for each message;
 * - opening it mounts the newest messages first, so the document and the newest line are not held
 *   back by the whole history, and the older ones follow.
 */

import { chatInput } from "./chat-input";
import { authenticate, expect, ready, test } from "./room";
import { createChannel, documentPath, ownProject, seedChannel } from "./database";

import type { SeedState } from "../apps/server/src/testing/plan";
import type { Chat } from "../packages/protocol/index";
import type { CDPSession, Locator, Page } from "@playwright/test";

const MESSAGES = 160;

test.use({ trace: "off", viewport: { width: 1440, height: 900 } });

declare global {
	interface Window {
		__timeFormats: number;
	}
}

function transcript(): Chat.Entry[] {
	return Array.from({ length: MESSAGES }, (_, index) => ({
		id: `message-${index}`,
		author: index % 4 === 3
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: ["ana", "ben", "cy"][index % 3]! },
		text: `Message ${index} about the rollout plan, and what it still needs from each team before `
			+ "the next one begins.",
		ts: 1_700_000_000 + index * 120,
		...(index % 3 === 0 ? { reactions: [{ emoji: "👍", handles: ["ben"] }] } : {}),
	}));
}

function chatOf(page: Page): Locator {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

const SOURCE = "# Long Chat\n\nThe rollout goes team by team.\n";

function opened(seed: (source: string, state?: SeedState) => Promise<void>) {
	return seed(SOURCE, { transcript: transcript() });
}

/**
 * Opens the long Chat as its document's only reader, in a project of the test's own: the sidebar
 * beside it lists that one document. Beside the shared project's, every other test's documents, a
 * busy server's late answer for that list restyled several hundred elements inside a trace.
 */
async function openedAlone(page: Page, baseURL: string): Promise<void> {
	let { repository, writer } = ownProject();
	let port = Number(new URL(baseURL).port);
	let id = crypto.randomUUID();
	await createChannel(port, id, repository);
	await seedChannel(port, id, SOURCE, { transcript: transcript() });
	await authenticate(page, writer("ana"), baseURL);
	// In the sidebar from the first, rather than once the visit has added it.
	let added = await page.request.post("/api/navigation/projects", {
		data: { owner: repository.owner, repository: repository.name },
		headers: { origin: baseURL },
	});
	expect(added.status()).toBe(201);
	await page.goto(documentPath(repository, id));
	await ready(page);
}

/** Two frames, so that anything the last event scheduled for the next frame has happened. */
function settle(page: Page) {
	return page.evaluate(() =>
		new Promise<void>(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 100)))
		)
	);
}

/** The older messages are mounted after the newest; the whole transcript is there. */
function complete(chat: Locator) {
	return expect(chat.locator("[data-chat-message-id]")).toHaveCount(MESSAGES);
}

/** A frame of a script's stack in Chromium's trace; a script Playwright injects names no URL. */
type Frame = { functionName: string; url: string; lineNumber: number; columnNumber: number };

async function layouts(cdp: CDPSession): Promise<number> {
	let { metrics } = await cdp.send("Performance.getMetrics");
	return metrics.find(metric => metric.name === "LayoutCount")!.value;
}

/**
 * Wait for the Projects sidebar's initial document list to mount so a slow server under parallel
 * workers does not land that mount (~10 elements per sibling channel in the shared repository)
 * inside a trace of Chat's own hover and scroll work.
 */
async function sidebarReady(page: Page) {
	await expect(page.locator(".project-sidebar-documents")).toBeVisible();
}

/**
 * The browser keeps its copy of the document once the document has been quiet for two seconds, and
 * keeping it draws the document's first screen, which reads the page's layout and styles a copy of
 * the page. A trace of Chat's own work starts once the copy is kept, however slow the runner.
 */
function documentKept(page: Page) {
	return expect.poll(() =>
		page.evaluate(async () => {
			let names = await indexedDB.databases();
			if (!names.some(item => item.name === "chopin-documents")) return false;
			return new Promise<boolean>(resolve => {
				let request = indexedDB.open("chopin-documents");
				request.addEventListener("error", () => resolve(false));
				request.addEventListener("success", () => {
					let db = request.result;
					// Not kept yet while the page is still making its store.
					if (!db.objectStoreNames.contains("states")) {
						db.close();
						resolve(false);
						return;
					}
					let all = db.transaction("states").objectStore("states").count();
					all.addEventListener("error", () => {
						db.close();
						resolve(false);
					});
					all.addEventListener("success", () => {
						db.close();
						resolve(all.result > 0);
					});
				});
			});
		}), { timeout: 15_000 }).toBe(true);
}

test("the pointer crossing a long Chat's messages restyles them, not the whole transcript", async ({ baseURL, page }) => {
	await page.routeWebSocket("**/ws/sidebar", () => {});
	await openedAlone(page, baseURL!);
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();
	await complete(chat);
	await sidebarReady(page);
	await documentKept(page);
	await settle(page);
	let elements = await chat.evaluate(element => element.querySelectorAll("*").length);
	let box = (await chat.locator("[data-chat-scroll]").boundingBox())!;
	await page.mouse.move(box.x + box.width / 2, box.y + 80);
	await settle(page);

	let browser = page.context().browser()!;
	await browser.startTracing(page, { categories: ["devtools.timeline", "blink.user_timing"] });
	await page.evaluate(() => performance.mark("chat-trace-target"));
	for (let y = box.y + 80; y < box.y + box.height - 120; y += 12) {
		await page.mouse.move(box.x + box.width / 2, y);
		await settle(page);
	}
	let trace = JSON.parse((await browser.stopTracing()).toString()) as {
		traceEvents: { name: string; pid?: number; args?: { elementCount?: number } }[];
	};
	let pid = trace.traceEvents.find(event => event.name === "chat-trace-target")?.pid;
	expect(pid).toBeDefined();
	let restyled = trace.traceEvents
		.filter(event => event.pid === pid && event.name === "UpdateLayoutTree")
		.map(event => event.args?.elementCount ?? 0);
	expect(restyled.length).toBeGreaterThan(0);
	// Hiding every other message's toolbar with `:has()` of the transcript restyled all of it, and
	// the page around it, on each move: more elements than the transcript has.
	expect(Math.max(...restyled)).toBeLessThan(elements / 4);
});

test("scrolling a long Chat under the pointer and sweeping it forces no layout and restyles only the rows the pointer crosses", async ({ baseURL, page }) => {
	// The sidebar's socket would bring the list again whenever any document changes.
	await page.routeWebSocket("**/ws/sidebar", () => {});
	await openedAlone(page, baseURL!);
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();
	await complete(chat);
	await sidebarReady(page);
	await documentKept(page);
	let scroller = chat.locator(".chat-split-main [data-chat-scroll]");
	// A row is drawn the first time the reader comes near it (`content-visibility: auto`), which styles
	// and lays it out once. What is counted is a scroll over rows the reader has already been near.
	await scroller.evaluate(async node => {
		let frame = () => new Promise(resolve => requestAnimationFrame(resolve));
		let bottom = node.scrollTop;
		for (let step = 0; step < 24; step++) {
			node.scrollTop -= 90;
			await frame();
			await frame();
		}
		node.scrollTop = bottom;
		await frame();
	});
	let box = (await scroller.boundingBox())!;
	let x = box.x + box.width / 2;
	await page.mouse.move(x, box.y + box.height / 2);
	for (let frame = 0; frame < 4; frame++) await settle(page);

	let browser = page.context().browser()!;
	await browser.startTracing(page, {
		categories: [
			"devtools.timeline",
			"blink.user_timing",
			"disabled-by-default-devtools.timeline.stack",
		],
	});
	await page.evaluate(() => performance.mark("chat-trace-target"));
	// The wheel scrolls the rows under the resting pointer, which moves its hover from row to row.
	for (let step = 0; step < 20; step++) {
		await page.mouse.wheel(0, -90);
		await settle(page);
	}
	for (let step = 0; step < 30; step++) {
		await page.mouse.move(x, box.y + 60 + step * (box.height - 120) / 30);
		await settle(page);
	}
	let trace = JSON.parse((await browser.stopTracing()).toString()) as {
		traceEvents: {
			name: string;
			ph?: string;
			pid?: number;
			args?: { elementCount?: number; beginData?: { stackTrace?: Frame[] } };
		}[];
	};
	let pid = trace.traceEvents.find(event => event.name === "chat-trace-target")?.pid;
	expect(pid).toBeDefined();
	let pageEvents = trace.traceEvents.filter(event => event.pid === pid);
	// A layout or a style pass a script of the page asked for carries its stack, whose innermost frame
	// of a script the page loaded says whose. Playwright's own scripts name no URL.
	let forced = [
		...new Set(
			pageEvents
				.filter(event => event.name === "Layout" || event.name === "UpdateLayoutTree")
				.flatMap(event => {
					let frame = event.args?.beginData?.stackTrace?.find(value => value.url);
					return frame
						? [
							`${event.name} ${
								frame.functionName || "(anonymous)"
							} ${frame.url}:${frame.lineNumber}:${frame.columnNumber}`,
						]
						: [];
				}),
		),
	];
	let restyled = pageEvents
		.filter(event => event.name === "UpdateLayoutTree" && event.ph === "X")
		.map(event => event.args?.elementCount ?? 0);
	// The rows moved and the last one swept shows its toolbar.
	expect(await scroller.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight))
		.toBeGreaterThan(900);
	await expect(chat.locator(".chat-split-main .chat-message-body:hover .chat-message-toolbar"))
		.toHaveCSS("opacity", "1");
	// Each step read where the transcript was scrolled to after the hover had restyled it, which laid
	// the page out again; and every element a moved hover restyled resolved each of the document's
	// highlights as well, a row's toolbar and all: four hundred elements a step.
	expect(forced, "scripts of the page that forced a layout or a style pass").toEqual([]);
	expect(restyled.length).toBeGreaterThan(0);
	expect(Math.max(...restyled)).toBeLessThan(100);
});

test("a key typed in the composer of a long Chat renders none of its messages again", async ({ join, page, seed }) => {
	await opened(seed);
	// Each message's heading formats its time as it renders, so the formats count the renders.
	await page.addInitScript(() => {
		window.__timeFormats = 0;
		let format = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "format")!;
		Object.defineProperty(Intl.DateTimeFormat.prototype, "format", {
			...format,
			get() {
				window.__timeFormats++;
				return format.get!.call(this);
			},
		});
		let time = Date.prototype.toLocaleTimeString;
		Date.prototype.toLocaleTimeString = function(
			...args: Parameters<typeof Date.prototype.toLocaleTimeString>
		) {
			window.__timeFormats++;
			return time.apply(this, args);
		};
	});
	await join("ana");
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();
	await complete(chat);
	let input = chatInput(chat);
	await input.click();
	await settle(page);
	let before = await page.evaluate(() => window.__timeFormats);

	await page.keyboard.type("The lease renews every few seconds", { delay: 20 });
	await settle(page);

	// Rendering the transcript again formats each message's time at least once: 160 for each key.
	let formats = await page.evaluate(() => window.__timeFormats);
	expect(formats - before).toBeLessThan(MESSAGES);
});

test("a step of a Chat resize lays the page out a few times, not once for each message", async ({ join, page, seed }) => {
	await opened(seed);
	await join("ana");
	let chat = chatOf(page);
	let handle = page.getByRole("separator", { name: "Resize chat" });
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();
	await complete(chat);
	await settle(page);
	let cdp = await page.context().newCDPSession(page);
	await cdp.send("Performance.enable");
	let start = (await handle.boundingBox())!;
	let x = start.x + start.width / 2;
	let y = start.y + start.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await settle(page);
	let before = await layouts(cdp);

	let steps = 10;
	for (let step = 1; step <= steps; step++) {
		await page.mouse.move(x - step * 6, y);
		await settle(page);
	}

	// Each message measured itself and wrote what it found as the pane changed width, so each step
	// laid the page out once for every message: over a thousand layouts for these ten steps.
	expect(await layouts(cdp) - before).toBeLessThan(steps * 4);
	await page.mouse.up();
});

test("opening a long Chat mounts its newest messages first and the older ones after", async ({ join, page, seed }) => {
	await opened(seed);
	// The messages mounted by the first commit that mounts any, counted as it lands.
	await page.addInitScript(() => {
		let w = window as unknown as { __firstMounted?: string[] };
		new MutationObserver(() => {
			if (w.__firstMounted) return;
			let mounted = [...document.querySelectorAll<HTMLElement>("[data-chat-message-id]")];
			if (mounted.length > 0) w.__firstMounted = mounted.map(item => item.dataset.chatMessageId!);
		}).observe(document, { childList: true, subtree: true });
	});
	await join("ana");
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();

	let first = await page.evaluate(() =>
		(window as unknown as { __firstMounted: string[] }).__firstMounted
	);
	// A tall pane shows about a dozen of these; rendering all of them with the document kept both
	// off the screen for seconds on a long Chat.
	expect(first.length).toBeLessThanOrEqual(40);
	expect(first).toContain(`message-${MESSAGES - 1}`);
	await complete(chat);
	// In order, oldest first, with the newest line still in view.
	let ids = await chat.locator("[data-chat-message-id]").evaluateAll(items =>
		items.map(item => (item as HTMLElement).dataset.chatMessageId)
	);
	expect(ids).toEqual(transcript().map(entry => entry.id));
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeInViewport();
});

/** A page whose socket is scripted: the test sends frames as the server would, beside its own. */
async function scripted(page: Page) {
	let send: ((frame: Record<string, unknown>) => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		send = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => server.send(message));
		server.onMessage(message => route.send(message));
	});
	return (frame: Record<string, unknown>) => send?.(frame);
}

/**
 * The message rows each commit rendered, found as the DevTools find them: a message is the
 * component given `message` and `headed`, and its group the one given `group` and `entering`.
 * Mounted subtrees count whole; for the rest only fibers that differ from their alternate, since a
 * subtree that bailed out keeps the flags of the last time it rendered.
 */
async function countRows(page: Page) {
	await page.addInitScript(() => {
		type Fiber = {
			alternate: Fiber | null;
			child: Fiber | null;
			sibling: Fiber | null;
			flags: number;
			memoizedProps: Record<string, unknown> | null;
		};
		let rows: string[] = [];
		Object.defineProperty(window, "__rows", { get: () => rows.splice(0) });
		let count = (fiber: Fiber) => {
			let props = fiber.memoizedProps;
			if (!(fiber.flags & 1) || !props || typeof props !== "object") return;
			if ("message" in props && "headed" in props) {
				rows.push(`message ${(props["message"] as { id: string }).id}`);
			} else if ("group" in props && "entering" in props) {
				let messages = (props["group"] as { messages: { id: string }[] }).messages;
				rows.push(`group ${messages.map(message => message.id).join(" ")}`);
			}
		};
		let mounted = (fiber: Fiber) => {
			count(fiber);
			for (let child = fiber.child; child; child = child.sibling) mounted(child);
		};
		let visit = (next: Fiber, previous: Fiber) => {
			count(next);
			if (next.child === previous.child) return;
			for (let child = next.child; child; child = child.sibling) {
				if (child.alternate) visit(child, child.alternate);
				else mounted(child);
			}
		};
		Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
			value: {
				supportsFiber: true,
				renderers: new Map(),
				inject: () => 1,
				onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
					if (root.current.alternate) visit(root.current, root.current.alternate);
					else mounted(root.current);
				},
				onCommitFiberUnmount() {},
				onPostCommitFiberRoot() {},
				checkDCE() {},
			},
		});
	});
	// Every row rendered since it was last asked, once nothing has rendered for a moment.
	return async () => {
		let rows: string[] = [];
		for (let still = 0; still < 6;) {
			await page.waitForTimeout(80);
			let more = await page.evaluate(() => (window as unknown as { __rows: string[] }).__rows);
			still = more.length ? 0 : still + 1;
			rows.push(...more);
		}
		return [...new Set(rows)].sort();
	};
}

test("a word streamed into a long Chat, a reaction and a tool call each render only the message they change", async ({ join, page, seed }) => {
	await opened(seed);
	let rendered = await countRows(page);
	let send = await scripted(page);
	await join("ana");
	let chat = chatOf(page);
	await expect(chat.locator(`[data-chat-message-id="message-${MESSAGES - 1}"]`)).toBeVisible();
	await complete(chat);
	let live = chat.locator('[data-chat-message-id="live"]');
	let entry = {
		id: "live",
		author: { kind: "agent" },
		text: "Looking at",
		ts: 1_700_000_000 + MESSAGES * 120,
		streaming: true,
	};
	await expect.poll(async () => {
		send({ kind: "chat:message", ts: 0, entry });
		return await live.count();
	}).toBe(1);
	await rendered();

	// The reply joins the Planner's last row, which is all that renders for each word: before,
	// every word rendered all 160 messages again.
	let row = `group message-${MESSAGES - 1} live`;
	for (let step = 1; step <= 4; step++) {
		send({ kind: "chat:delta", ts: 0, id: "live", text: ` word${step}` });
		await expect(live).toContainText(`word${step}`);
		expect(await rendered(), `rows rendered for word ${step}`).toEqual([row, "message live"]);
	}

	// A reaction on an old message, and a tool call on the reply, show on their rows alone.
	send({
		kind: "chat:reactions",
		ts: 0,
		id: "message-10",
		reactions: [{ emoji: "🎉", handles: ["ben"] }],
		reactionsSeq: 1,
	});
	await expect(chat.locator('[data-chat-message-id="message-10"] [data-chat-reaction="🎉"]'))
		.toBeVisible();
	expect(await rendered(), "rows rendered for a reaction").toEqual([
		"group message-10",
		"message message-10",
	]);
	send({
		kind: "chat:tool",
		ts: 0,
		entry: "live",
		activity: { id: "call", name: "read_plan", status: "done", order: 0, rev: 1 },
	});
	await expect(live.locator(".chat-work")).toBeVisible();
	expect(await rendered(), "rows rendered for a tool call").toEqual([row, "message live"]);
});
