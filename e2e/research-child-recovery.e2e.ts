import { withDocumentTitle } from "../packages/dialect/src/index";
import {
	countChildChannels,
	createChannel,
	documentPath,
	ownProject,
	readSource,
	seedChannel,
	seedChildChannel,
	seedLinkedChildChannel,
} from "./database";
import {
	markResearchPublished,
	seedCompletedResearchWorkspace,
	seedPendingInlineResearchRequest,
	updateResearchJobState,
} from "./research-recovery-database";
import { authenticate, content, expect, ready, test } from "./room";
import { researchReportSource } from "../apps/server/src/research/publication";

import type { Chat, Research } from "../packages/protocol/index";
import type { Page } from "@playwright/test";

const PARENT_SOURCE = `# Parent document

${Array.from({ length: 36 }, (_, index) => `Parent passage ${index + 1}.`).join("\n\n")}
`;

const CHILD_SOURCE = `# Source review

This ordinary child has its own editable document, Decisions, and inline comments.
`;

function port(baseURL: string): number {
	return Number(new URL(baseURL).port);
}

type ScriptedRequest = {
	child?: Research.ReadyChild;
	error?: string;
	id: string;
	jobId: string;
	question: string;
	sources: Research.Source[];
	stage: Research.RequestStage;
};

function requestView(room: string, request: ScriptedRequest): Research.RequestView {
	let base: Research.RequestViewBase = {
		id: request.id,
		channelId: room,
		question: request.question,
		sources: request.sources,
		createdAt: "2026-08-24T09:00:00.000Z",
		updatedAt: new Date().toISOString(),
	};
	if (request.stage === "ready") {
		if (!request.child) throw new Error("ready scripted research requires a child");
		return { ...base, state: "completed", stage: "ready", child: request.child };
	}
	if (request.stage === "failed") {
		return {
			...base,
			state: "failed",
			stage: "failed",
			error: request.error ?? "Research could not be completed.",
		};
	}
	if (request.stage === "cancelled") {
		return { ...base, state: "cancelled", stage: "cancelled" };
	}
	let state: Research.ActiveRequestState = request.stage === "queued" ? "pending" : "running";
	return { ...base, state, stage: request.stage };
}

async function scriptResearch(
	page: Page,
	room: string,
	databasePort: number,
	options: { planner?: boolean } = {},
) {
	let requests = new Map<string, ScriptedRequest>();
	let retries: string[] = [];
	let cancellations: string[] = [];
	let reads: string[] = [];
	let chatSends: { channelId: string; text: string; to: Chat.Destination }[] = [];
	let sendToClient: ((frame: Research.Changed) => void) | undefined;
	if (options.planner) {
		await page.route("**/api/session", async route => {
			let response = await route.fetch();
			let session = await response.json() as Record<string, unknown>;
			await route.fulfill({ response, json: { ...session, agent: true } });
		});
	}
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		let channelId = new URL(route.url()).searchParams.get("channel");
		sendToClient = frame => route.send(JSON.stringify(frame));
		route.onMessage(message => {
			if (typeof message === "string" && channelId) {
				try {
					let frame = JSON.parse(message) as Partial<Chat.Send>;
					if (
						frame.kind === "chat:send"
						&& typeof frame.text === "string"
						&& (frame.to === "room" || frame.to === "planner")
					) chatSends.push({ channelId, text: frame.text, to: frame.to });
				} catch {
					// The real server remains authoritative for malformed and non-chat frames.
				}
			}
			server.send(message);
		});
		server.onMessage(message => route.send(message));
	});
	let prefix = `/api/channels/${room}/research-requests`;
	await page.route("**/api/channels/*/research-requests**", async route => {
		let request = route.request();
		let path = new URL(request.url()).pathname;
		if (!path.startsWith(prefix)) {
			await route.continue();
			return;
		}
		let suffix = path.slice(prefix.length);
		if (request.method() === "POST" && suffix === "") {
			let body = request.postDataJSON() as { question: string; requestId: string };
			let { jobId, workspaceId } = await seedPendingInlineResearchRequest(
				databasePort,
				room,
				body.question,
				body.requestId,
			);
			let created: ScriptedRequest = {
				id: workspaceId,
				jobId,
				question: body.question,
				sources: [],
				stage: "queued",
			};
			requests.set(created.id, created);
			await route.fulfill({
				json: { repeated: false, request: requestView(room, created) },
				status: 201,
			});
			return;
		}
		let match = /^\/([^/]+)(?:\/(retry|cancel))?$/.exec(suffix);
		let current = match ? requests.get(decodeURIComponent(match[1]!)) : undefined;
		if (!current) {
			await route.fulfill({ json: { error: "research workspace not found" }, status: 404 });
			return;
		}
		if (request.method() === "POST" && match?.[2] === "retry") {
			retries.push(current.id);
			await updateResearchJobState(databasePort, room, current.jobId, "pending");
			current.stage = "queued";
			current.error = undefined;
			current.sources = [];
			current.child = undefined;
			await route.fulfill({ json: requestView(room, current) });
			return;
		}
		if (request.method() === "POST" && match?.[2] === "cancel") {
			cancellations.push(current.id);
			await updateResearchJobState(databasePort, room, current.jobId, "cancelled");
			current.stage = "cancelled";
			current.error = undefined;
			await route.fulfill({ json: requestView(room, current) });
			return;
		}
		if (request.method() === "GET" && match?.[2] === undefined) {
			reads.push(current.id);
			await route.fulfill({ json: requestView(room, current) });
			return;
		}
		await route.fulfill({ json: { error: "unsupported research fixture request" }, status: 405 });
	});

	let byQuestion = (question: string) => {
		let found = [...requests.values()].find(request => request.question === question);
		if (!found) throw new Error(`missing scripted research request for ${question}`);
		return found;
	};
	return {
		cancellations,
		chatSends: (): readonly { channelId: string; text: string; to: Chat.Destination }[] =>
			chatSends.map(send => ({ ...send })),
		reads,
		requests,
		retries,
		async advance(
			question: string,
			stage: Research.RequestStage,
			overrides: Partial<ScriptedRequest> = {},
		) {
			let request = byQuestion(question);
			if (stage === "failed") {
				await updateResearchJobState(databasePort, room, request.jobId, "failed");
			}
			Object.assign(request, overrides, { stage });
		},
		invalidate(question: string) {
			let request = byQuestion(question);
			if (!sendToClient) throw new Error("research socket is not connected");
			sendToClient({
				kind: "research:changed",
				revision: 1,
				ts: 0,
				workspaceId: request.id,
			});
		},
		async publish(question: string, title: string) {
			let request = byQuestion(question);
			let child = await seedChildChannel(
				databasePort,
				room,
				crypto.randomUUID(),
				title,
				CHILD_SOURCE,
			);
			await markResearchPublished(databasePort, room, request.id, child.id);
			await updateResearchJobState(databasePort, room, request.jobId, "completed");
			request.stage = "ready";
			request.error = undefined;
			request.child = {
				id: child.id,
				slug: child.slug,
				sourceCount: request.sources.length,
				summary: "A complete report grounded in the discovered sources.",
				title,
			};
			return child;
		},
	};
}

async function startInlineResearch(page: Page, question: string) {
	let editor = content(page);
	await editor.getByRole("heading", { level: 1 }).click();
	await expect(editor).toBeFocused();
	await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
	await expect.poll(() =>
		editor.evaluate(element => {
			let selection = getSelection();
			if (!selection?.isCollapsed || !selection.anchorNode) return false;
			if (!element.contains(selection.anchorNode)) return false;
			let remaining = document.createRange();
			remaining.selectNodeContents(element);
			remaining.setStart(selection.anchorNode, selection.anchorOffset);
			return remaining.toString() === "";
		})
	).toBe(true);
	// Let the browser's selectionchange reach Lexical before the next keydown.
	await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
	await page.keyboard.press("Enter");
	await page.keyboard.type("/research");
	await page.keyboard.press("Enter");
	let composer = page.getByRole("region", { name: "Research question", exact: true });
	await composer.getByRole("textbox", { name: "Research question", exact: true }).fill(question);
	await expect(composer).toHaveCSS("transform", "none");
	let authoredOrder = await page.locator("[data-research-draft-anchor]").evaluate(anchor => {
		let editor = anchor.closest('[role="textbox"][aria-label="editable markdown"]')!;
		let block = anchor;
		while (block.parentElement !== editor) block = block.parentElement!;
		let next = block.nextElementSibling;
		while (
			next && (next.classList.contains("plan-research-draft-host") || !next.textContent?.trim())
		) {
			next = next.nextElementSibling;
		}
		let previous: Element | null = block;
		while (previous && !previous.textContent?.trim()) previous = previous.previousElementSibling!;
		return {
			next: next?.textContent?.trim() || null,
			previous: previous?.textContent?.trim() || null,
		};
	});
	await page.keyboard.press("Enter");
	await expect(page.getByRole("region", {
		name: "Research question",
		exact: true,
		includeHidden: true,
	})).toHaveCount(0);
	await expect(editor.locator(".plan-research-draft-host")).toHaveCount(0);
	let card = page.getByRole("article", { name: "Research" }).filter({ hasText: question });
	await expect(card).toHaveCount(1);
	expect(
		await card.evaluate(article => {
			let editor = article.closest('[role="textbox"][aria-label="editable markdown"]')!;
			let block = article;
			while (block.parentElement !== editor) block = block.parentElement!;
			let neighbor = (direction: "nextElementSibling" | "previousElementSibling") => {
				let sibling = block[direction];
				while (sibling && !sibling.textContent?.trim()) sibling = sibling[direction];
				return sibling?.textContent?.trim() || null;
			};
			return { next: neighbor("nextElementSibling"), previous: neighbor("previousElementSibling") };
		}),
	).toEqual(authoredOrder);
	await expect(card.getByText("Waiting to start", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Place research", exact: true }))
		.toHaveCount(0);
	await expect(page.getByRole("button", { name: "Search public web", exact: true }))
		.toHaveCount(0);
	return card;
}

test(
	"research drafts and lifecycle cards share the prose column and scroll in document flow",
	async ({ baseURL, join, page, room, seed }, testInfo) => {
		await seed(withDocumentTitle(PARENT_SOURCE, `Test ${room.slice(0, 8)}`));
		let research = await scriptResearch(page, room, port(baseURL!));
		let opened = await join("ana");
		await opened.setViewportSize({ width: 1500, height: 895 });
		let hideChat = opened.getByRole("button", { name: "Expand document", exact: true });
		if (await hideChat.isVisible()) await hideChat.click();
		let editor = content(opened);
		await expect.poll(async () => (await editor.locator("p").first().boundingBox())!.width)
			.toBeCloseTo(650, 0);
		await editor.click();
		await opened.keyboard.press("Enter");
		await opened.keyboard.type("/research");
		await opened.keyboard.press("Enter");
		let composer = opened.getByRole("region", { name: "Research question", exact: true });
		let question = "Compare evidence without moving the research block outside the document.";
		await composer.getByRole("textbox", { name: "Research question", exact: true }).fill(question);
		await expect(composer).toHaveCSS("transform", "none");
		let layout = await composer.evaluate(element => {
			let paragraph = document.querySelector<HTMLElement>("[data-research-draft-anchor]")!;
			let prose = paragraph.getBoundingClientRect();
			let draft = element.getBoundingClientRect();
			// A caret at the start of a passage puts the draft before it, otherwise after.
			let follows = paragraph.nextElementSibling?.contains(element) === true;
			return {
				position: getComputedStyle(element).position,
				proseWidth: prose.width,
				width: draft.width,
				left: draft.left,
				proseLeft: prose.left,
				clear: follows ? draft.top - prose.bottom : prose.top - draft.bottom,
			};
		});
		expect(layout.position).toBe("static");
		expect(layout.proseWidth).toBeCloseTo(650, 0);
		expect(layout.width).toBeCloseTo(layout.proseWidth, 0);
		expect(layout.left).toBeCloseTo(layout.proseLeft, 0);
		expect(layout.clear).toBeGreaterThanOrEqual(0);
		await opened.screenshot({ path: testInfo.outputPath("research-draft-layout.png") });
		let before = await composer.boundingBox();
		let travelled = await editor.evaluate(element => {
			let scroller = element.closest("[data-plan-scroll]")!;
			let before = scroller.scrollTop;
			scroller.scrollTop += 80;
			return scroller.scrollTop - before;
		});
		expect(travelled).toBeCloseTo(80, 0);
		await expect.poll(async () => (await composer.boundingBox())!.y - before!.y)
			.toBeCloseTo(-travelled, 0);
		await expect(composer.getByRole("textbox", { name: "Research question", exact: true }))
			.toBeFocused();
		await opened.keyboard.press("Enter");
		await expect(opened.getByRole("region", {
			name: "Research question",
			exact: true,
			includeHidden: true,
		})).toHaveCount(0);
		await expect(editor.locator(".plan-research-draft-host")).toHaveCount(0);
		let card = opened.getByRole("article", { name: "Research" }).filter({ hasText: question });
		await expect(card).toBeVisible();
		for (let stage of ["queued", "searching", "writing"] as const) {
			if (stage !== "queued") await research.advance(question, stage);
			await expect(card).toHaveAttribute("data-stage", stage);
			expect((await card.boundingBox())!.width).toBeCloseTo(layout.proseWidth, 0);
		}
		await research.publish(question, "Inline research report");
		let ready = opened.getByRole("article", { name: "Research" }).filter({
			has: opened.getByRole("button", { name: "Open Inline research report", exact: true }),
		});
		await expect(ready).toHaveAttribute("data-stage", "ready");
		expect((await ready.boundingBox())!.width).toBeCloseTo(layout.proseWidth, 0);
		await opened.screenshot({ path: testInfo.outputPath("research-ready-layout.png") });
		await opened.setViewportSize({ width: 390, height: 844 });
		await expect.poll(async () => {
			let prose = (await editor.locator("p").first().boundingBox())!.width;
			return Math.abs((await ready.boundingBox())!.width - prose);
		}).toBeLessThan(1);
	},
);

test("a submitted /research card stays in the document through reload", async ({ baseURL, join, page, room, seed }) => {
	await seed(withDocumentTitle(PARENT_SOURCE, `Test ${room.slice(0, 8)}`));
	let databasePort = port(baseURL!);
	let research = await scriptResearch(page, room, databasePort);
	let resets = 0;
	page.on("websocket", socket => {
		socket.on("framereceived", frame => {
			if (String(frame.payload).includes('"kind":"plan:reset"')) resets++;
		});
	});
	let opened = await join("ana");
	let brief = "Compare evidence for keeping submitted research in place.";
	let card = await startInlineResearch(opened, brief);
	let id = [...research.requests.values()].find(request => request.question === brief)!.id;
	await expect.poll(async () => readSource(databasePort, room)).toContain(
		`<Research id="${id}" />`,
	);
	await expect(card).toBeVisible();
	expect(resets).toBe(0);

	await opened.reload();
	await expect(opened.getByRole("article", { name: "Research" }).filter({ hasText: brief }))
		.toBeVisible();
});

test("inline research publishes one ordinary child and opens it", async ({ baseURL, page }) => {
	test.slow();
	// The document is in a project of the test's own, so every read of its catalogue counted here
	// is one this test caused, never one another test's document asked for.
	let { repository, writer } = ownProject();
	let databasePort = port(baseURL!);
	let room = crypto.randomUUID();
	await createChannel(databasePort, room, repository);
	await seedChannel(
		databasePort,
		room,
		withDocumentTitle(PARENT_SOURCE, `Test ${room.slice(0, 8)}`),
	);
	let catalogue = `/api/repositories/octo-org/${repository.name}/channels`;
	let research = await scriptResearch(page, room, databasePort, { planner: true });
	let catalogueReads = 0;
	let staleCatalogue = Promise.withResolvers<void>();
	let staleCatalogueStarted = Promise.withResolvers<void>();
	let heldCatalogue = false;
	await page.route(`**${catalogue}**`, async route => {
		let url = new URL(route.request().url());
		if (heldCatalogue || url.searchParams.get("includeArchived") === "true") {
			await route.continue();
			return;
		}
		heldCatalogue = true;
		let response = await route.fetch();
		staleCatalogueStarted.resolve();
		await staleCatalogue.promise;
		await route.fulfill({ response });
	});
	page.on("request", request => {
		if (
			request.method() === "GET"
			&& new URL(request.url()).pathname === catalogue
		) catalogueReads++;
	});
	let opening = (async () => {
		await authenticate(page, writer("ana"), baseURL!);
		await page.goto(documentPath(repository, room));
		await ready(page);
		return page;
	})();
	await staleCatalogueStarted.promise;
	let opened = await opening;
	let sidebar = opened.getByRole("complementary", { name: "Projects" });
	let childHrefs = () =>
		sidebar.getByRole("link").evaluateAll(links =>
			links
				.map(link => (link as HTMLAnchorElement).href)
				.filter(href => new URL(href).pathname.includes("/children/"))
		);
	let brief = "Compare the public evidence for deterministic child publication.";
	let childTitle = `Lifecycle evidence ${room.slice(0, 8)}`;
	let card = await startInlineResearch(opened, brief);

	await expect(card.getByText("Waiting to start", { exact: true })).toBeVisible();
	await expect(card).toContainText(brief);
	await expect(card.getByRole("button", { name: "Decisions", exact: true })).toHaveCount(0);
	await expect(card.getByRole("complementary", { name: "Chat" })).toHaveCount(0);
	await expect.poll(childHrefs).toEqual([]);
	expect(await countChildChannels(databasePort, room)).toBe(0);
	await expect(opened).toHaveURL(url => !url.pathname.includes("/children/"));

	await research.advance(brief, "searching");
	await expect(card.getByText("Searching sources", { exact: true })).toBeVisible();
	await research.advance(brief, "analyzing", {
		sources: [{ title: "Primary public source", url: "https://example.com/source" }],
	});
	await expect(card.getByText("Reading sources", { exact: true })).toBeVisible();
	await expect(card.locator("xpath=..")).toContainText("1 source found");
	await expect(card).not.toContainText("A complete report grounded in the discovered sources.");
	await research.advance(brief, "writing");
	await expect(card.getByText("Writing report", { exact: true })).toBeVisible();
	await expect.poll(childHrefs).toEqual([]);
	expect(await countChildChannels(databasePort, room)).toBe(0);

	let readsBeforePublication = catalogueReads;
	let child = await research.publish(brief, childTitle);
	let readyCard = opened.getByRole("article", { name: "Research" })
		.filter({ hasText: childTitle });
	await expect(readyCard).toHaveAttribute("data-stage", "ready");
	await expect(readyCard).toContainText("A complete report grounded in the discovered sources.");
	await expect(readyCard).toContainText("1 source");
	expect(catalogueReads).toBe(readsBeforePublication);
	staleCatalogue.resolve();
	let childLink = sidebar.getByRole("link", { name: childTitle, exact: true });
	await expect(childLink).toHaveCount(0);
	await expect.poll(() => catalogueReads).toBe(readsBeforePublication + 1);
	await opened.waitForTimeout(300);
	expect(catalogueReads).toBe(readsBeforePublication + 1);
	await expect.poll(() => countChildChannels(databasePort, room)).toBe(1);

	let open = readyCard.getByRole("button", { name: `Open ${childTitle}`, exact: true });
	await open.focus();
	await open.click();
	let surface = opened.getByRole("region", { name: `Child document: ${childTitle}` });
	await expect(opened).toHaveURL(url => url.pathname === child.path);
	await expect(surface.locator(`[data-workspace-room="${child.id}"]`)).toBeVisible();
	await expect(surface.getByRole("button", { name: `Close ${childTitle}` })).toHaveCount(0);
	await expect(surface.getByText("Discuss this report here.")).toHaveCount(0);
	// The title bar's Back to the root closes the child and refocuses the opener.
	let back = opened.getByRole("button", { name: /^Back to / });
	await surface.evaluate(async element => {
		let finite = element.getAnimations({ subtree: true })
			.filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity);
		await Promise.allSettled(finite.map(animation => animation.finished));
	});
	await back.focus();
	await opened.keyboard.press("Enter");
	await expect(surface).toHaveCount(0);
	await expect(open).toBeFocused();
});

test("failed research retries by identity while cancelled research never publishes", async ({ baseURL, join, page, room, seed }) => {
	await seed(`# Test ${room.slice(0, 8)}\n`);
	let databasePort = port(baseURL!);
	let research = await scriptResearch(page, room, databasePort);
	let opened = await join("ana");
	let sidebar = opened.getByRole("complementary", { name: "Projects" });
	let failedBrief = "Retry this exact failed research brief.";
	let failedCard = await startInlineResearch(opened, failedBrief);
	await expect(failedCard.getByText("Waiting to start", { exact: true })).toBeVisible();
	let failedId =
		[...research.requests.values()].find(request => request.question === failedBrief)!.id;
	// The card can be visible before its initial document placement is durable.
	await expect.poll(async () => readSource(databasePort, room)).toContain(failedId);
	await research.advance(failedBrief, "failed", {
		error: "Research could not be completed safely.",
	});
	await expect(failedCard.getByText("Research failed", { exact: true })).toBeVisible();
	await expect(failedCard).toContainText("Research could not be completed safely.");
	await expect.poll(() => countChildChannels(databasePort, room)).toBe(0);

	let cancelledBrief = "Cancel this exact research brief.";
	let cancelledCard = await startInlineResearch(opened, cancelledBrief);
	await expect(cancelledCard.getByText("Waiting to start", { exact: true })).toBeVisible();
	let cancelledId =
		[...research.requests.values()].find(request => request.question === cancelledBrief)!.id;
	await cancelledCard.getByText("Waiting to start", { exact: true }).click();
	await opened.keyboard.press("Backspace");
	await expect(cancelledCard).toBeVisible();
	await expect.poll(async () =>
		(await readSource(databasePort, room)).match(/<Research\s+id=/g)?.length ?? 0
	).toBe(2);
	await cancelledCard.getByRole("button", { name: "Cancel research" }).click();
	await expect(cancelledCard.getByText("Cancelled", { exact: true })).toBeVisible();
	expect(research.cancellations).toEqual([cancelledId]);

	await failedCard.getByRole("button", { name: "Retry research" }).click();
	await expect(failedCard.getByText("Waiting to start", { exact: true })).toBeVisible();
	expect(research.retries).toEqual([failedId]);
	await research.advance(failedBrief, "writing", {
		sources: [{ title: "Recovery source", url: "https://example.com/recovery" }],
	});
	await expect(failedCard.getByText("Writing report", { exact: true })).toBeVisible();
	let recoveredTitle = `Recovered evidence ${room.slice(0, 8)}`;
	await research.publish(failedBrief, recoveredTitle);
	await expect(sidebar.getByRole("link", { name: recoveredTitle, exact: true })).toHaveCount(0);
	await expect.poll(() => countChildChannels(databasePort, room)).toBe(1);
	let source = await readSource(databasePort, room);
	expect(source.match(/<Research\s+id=/g)).toHaveLength(2);

	// A late worker-shaped update is fetched after a real socket invalidation but remains unobservable.
	await research.advance(cancelledBrief, "ready", {
		child: {
			id: crypto.randomUUID(),
			slug: "late-cancelled-child",
			sourceCount: 0,
			summary: "Late output",
			title: "Late cancelled child",
		},
	});
	let readsBeforeInvalidation = research.reads.filter(id => id === cancelledId).length;
	research.invalidate(cancelledBrief);
	await expect.poll(() => research.reads.filter(id => id === cancelledId).length)
		.toBe(readsBeforeInvalidation + 1);
	await expect(cancelledCard.getByText("Cancelled", { exact: true })).toBeVisible();
	await expect(sidebar.getByRole("link", { name: "Late cancelled child", exact: true }))
		.toHaveCount(0);
	await expect.poll(() => countChildChannels(databasePort, room)).toBe(1);
	await expect.poll(async () =>
		(await readSource(databasePort, room)).match(/<Research\s+id=/g)?.length ?? 0
	).toBe(2);
	source = await readSource(databasePort, room);
	expect(source.match(/<Research\s+id=/g)).toHaveLength(2);
	await expect(sidebar.getByRole("link", { name: recoveredTitle, exact: true })).toHaveCount(0);
	await cancelledCard.getByRole("button", { name: "Remove research reference" }).click();
	await expect(cancelledCard).toHaveCount(0);
	await expect.poll(async () =>
		(await readSource(databasePort, room)).match(/<Research\s+id=/g)?.length ?? 0
	).toBe(1);
});

test("a ready research card and its Chat notice survive reconnect without another child", async ({ baseURL, join, room, seed }) => {
	let databasePort = port(baseURL!);
	let brief = "Compare the evidence for a stable research document.";
	let title = `Persisted research ${room.slice(0, 8)}`;
	let workspaceId = `workspace-${crypto.randomUUID()}`;
	let answerJobId = `job-${crypto.randomUUID()}`;
	let originMessageId = crypto.randomUUID();
	let report = {
		title,
		summary: "A complete report grounded in the discovered sources.",
		findings: [{
			text: "The source supports the report.",
			sourceUrls: ["https://example.com/source"],
		}],
		caveats: ["The evidence has a limited scope."],
	};
	let sources = [{ title: "Primary public source", url: "https://example.com/source" }];
	let child = await seedChildChannel(
		databasePort,
		room,
		crypto.randomUUID(),
		title,
		researchReportSource(report, sources),
	);
	let notice = `Research is ready. [Open the research document](${child.path}).`;
	await seed(`# Test ${room.slice(0, 8)}\n\n<Research id="${workspaceId}" />\n`, {
		transcript: [{
			id: originMessageId,
			author: { kind: "member", handle: "ana" },
			text: `@chopin ${brief}`,
			ts: 1_700_000_000,
		}, {
			id: `research-ready:${workspaceId}:${answerJobId}`,
			author: { kind: "system" },
			text: notice,
			ts: 1_700_000_001,
		}],
	});
	await seedCompletedResearchWorkspace(databasePort, room, {
		workspaceId,
		answerJobId,
		plannerOriginMessageId: originMessageId,
		question: brief,
		report: {
			title,
			summary: report.summary,
			finding: report.findings[0]!.text,
			caveat: report.caveats[0]!,
			source: sources[0]!,
		},
	});
	await markResearchPublished(databasePort, room, workspaceId, child.id);
	let opened = await join("ana");
	let assertRecovered = async () => {
		let card = opened.getByRole("article", { name: "Research" }).filter({ hasText: title });
		await expect(card).toHaveAttribute("data-stage", "ready");
		await expect(card.getByRole("button", { name: `Open ${title}`, exact: true }))
			.toBeVisible();
		await expect(
			opened.getByRole("complementary", { name: "Projects" })
				.getByRole("link", { name: title, exact: true }),
		).toHaveCount(0);
		let chat = opened.getByRole("complementary", { name: "Chat" });
		await expect(chat.getByRole("link", { name: "Open the research document" }))
			.toHaveAttribute("href", child.path);
		await expect(chat.getByText("Research is ready.")).toHaveCount(1);
	};
	await assertRecovered();
	await opened.reload();
	await assertRecovered();

	await opened.getByRole("article", { name: "Research" })
		.getByRole("button", { name: `Open ${title}`, exact: true }).click();
	let surface = opened.getByRole("region", { name: `Child document: ${title}` });
	let provenance = surface.locator("[data-child-provenance]");
	let parentTitle = `Test ${room.slice(0, 8)}`;
	await expect(provenance).toContainText(`Research from ${parentTitle}`);
	await expect(provenance).toContainText("by e2e");
	await expect(provenance).toContainText("1 source");
	let briefToggle = provenance.getByRole("button", { name: "Brief", exact: true });
	await expect(briefToggle).toHaveAttribute("aria-expanded", "false");
	await expect(provenance.getByText(brief, { exact: true })).toBeHidden();
	await briefToggle.click();
	await expect(provenance.getByText(brief, { exact: true })).toBeVisible();
	let briefPanel = opened.locator(`[id="${await briefToggle.getAttribute("aria-controls")}"]`);
	await expect(briefPanel).toHaveAttribute("data-slot", "unfold");
	await expect(briefPanel).toHaveAttribute("data-open", "");
	await briefToggle.click();
	await expect(briefToggle).toHaveAttribute("aria-expanded", "false");
	await expect(provenance.getByText(brief, { exact: true })).toBeHidden();
	await expect(briefToggle).toBeFocused();
	await briefToggle.click();
	await expect(provenance.getByText(brief, { exact: true })).toBeVisible();
	await expect(surface.getByRole("complementary", { name: "Chat" })).toHaveCount(0);
	await expect(opened.getByRole("complementary", { name: "Chat" })).toBeVisible();
	await provenance.getByRole("button", { name: parentTitle, exact: true }).click();
	await expect(surface).toHaveCount(0);
	await expect(
		opened.getByRole("article", { name: "Research" }).filter({ hasText: title }),
	).toBeFocused();
	let response = await opened.context().request.get(
		`/api/channels/${room}/research-requests/${workspaceId}`,
	);
	expect(response.ok()).toBe(true);
	expect(await response.json()).toMatchObject({ stage: "ready", child: { id: child.id } });
	expect(await countChildChannels(databasePort, room)).toBe(1);
});

test("a failed research card and its Chat notice survive reconnect once", async ({ baseURL, join, room, seed }) => {
	let databasePort = port(baseURL!);
	let brief = "Check evidence that cannot be retrieved.";
	let originMessageId = crypto.randomUUID();
	let { jobId, workspaceId } = await seedPendingInlineResearchRequest(
		databasePort,
		room,
		brief,
		crypto.randomUUID(),
		"U_e2e",
		originMessageId,
	);
	await updateResearchJobState(databasePort, room, jobId, "failed");
	let notice = "Research could not be completed. You can retry it from the research card.";
	await seed(`# Test ${room.slice(0, 8)}\n\n<Research id="${workspaceId}" />\n`, {
		transcript: [{
			id: originMessageId,
			author: { kind: "member", handle: "ana" },
			text: `@chopin ${brief}`,
			ts: 1_700_000_000,
		}, {
			id: `research-failed:${workspaceId}:${jobId}`,
			author: { kind: "system" },
			text: notice,
			ts: 1_700_000_001,
		}],
	});
	let opened = await join("ana");
	let assertRecovered = async () => {
		let card = opened.getByRole("article", { name: "Research" }).filter({ hasText: brief });
		await expect(card.getByText("Research failed", { exact: true })).toBeVisible();
		await expect(card.getByRole("button", { name: "Retry research" })).toBeVisible();
		let chat = opened.getByRole("complementary", { name: "Chat" });
		await expect(chat.getByText(notice, { exact: true })).toHaveCount(1);
	};
	await assertRecovered();
	await opened.reload();
	await assertRecovered();
	let response = await opened.context().request.get(
		`/api/channels/${room}/research-requests/${workspaceId}`,
	);
	expect(response.ok()).toBe(true);
	expect(await response.json()).toMatchObject({ stage: "failed" });
	expect(await countChildChannels(databasePort, room)).toBe(0);
});

test("parent metadata keeps a child route while its document is loading", async ({ baseURL, join, room }) => {
	let childTitle = `Pending child ${room.slice(0, 8)}`;
	let child = await seedLinkedChildChannel(
		port(baseURL!),
		room,
		crypto.randomUUID(),
		childTitle,
		CHILD_SOURCE,
	);
	let page = await join("ana");
	let requested!: () => void;
	let childRequested = new Promise<void>(resolve => requested = resolve);
	let release!: () => void;
	let held = new Promise<void>(resolve => release = resolve);
	await page.route(
		url => url.pathname.endsWith(`/documents/${child.slug}`),
		async route => {
			requested();
			await held;
			await route.continue().catch(() => {});
		},
	);
	try {
		await page.getByRole("link", { name: `#${childTitle}`, exact: true }).click();
		await childRequested;
		await expect(page).toHaveURL(url => url.pathname === child.path);
		let title = `Renamed parent ${room.slice(0, 8)}`;
		let response = await page.context().request.patch(`/api/channels/${room}`, {
			headers: { origin: new URL(baseURL!).origin },
			data: { title },
		});
		expect(response.ok()).toBe(true);
		let renamed = (await response.json()) as { channel: { slug: string } };
		await expect(
			page.locator(`[data-workspace-room="${room}"]`).getByRole("group", { name: /^Document: / }),
		).toContainText(title);
		await expect(page).toHaveURL(url =>
			url.pathname === `/documents/octo-org/score/${renamed.channel.slug}/children/${child.slug}`
		);
	} finally {
		release();
	}
	await expect(page.locator(`[data-workspace-room="${child.id}"]`)).toBeVisible();
});
