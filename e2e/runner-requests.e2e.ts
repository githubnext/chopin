import { SQL } from "bun";
import { connectAgent } from "../packages/agent-link/src/client";
import { finishTurn } from "../apps/server/src/testing/agent-link";
import { chatInput } from "./chat-input";
import { createChannel, databaseUrl, seedChannel } from "./database";
import { deckSeed } from "./decision-deck-fixtures";
import { connectAi, freePort, operatorPage, poolChopin, poolConnection } from "./pool";
import { authenticate, content, expect, ready, roomPath, test as roomTest, written } from "./room";

import type { Page } from "@playwright/test";

const MEMBER = "runner-request-reader";

const test = roomTest.extend<{
	pool: {
		origin: string;
		port: number;
		state: () => Promise<{ queued: number; leased: number }>;
		leaseOne: () => Promise<void>;
		plannerCredential: (document: string) => Promise<string>;
		restart: () => Promise<void>;
	};
}>({
	pool: async ({ browser }, use, info) => {
		let port = freePort();
		let chopin = await poolChopin(port, `runner_requests_${info.workerIndex}`, "remote");
		try {
			let operator = await operatorPage(browser, chopin.origin);
			try {
				let first = await poolConnection({ origin: chopin.origin, operator }, true);
				await poolConnection({ origin: chopin.origin, operator }, true);
				let state = async () => {
					let response = await operator.request.get(`${chopin.origin}/api/pool/demand`);
					expect(response.ok()).toBe(true);
					let { queued, machines } = await response.json() as {
						queued: number;
						machines: Array<{ leased: boolean }>;
					};
					return { queued, leased: machines.filter(machine => machine.leased).length };
				};
				await use({
					origin: chopin.origin,
					port,
					state,
					plannerCredential: doc => first.plannerCredential(doc),
					async restart() {
						await chopin.stop();
						await chopin.start();
						first = await poolConnection({ origin: chopin.origin, operator }, true);
					},
					async leaseOne() {
						await expect.poll(state).toEqual({ queued: 1, leased: 0 });
						expect((await first.tool("wait_for_work", { planners: [] })).planners).toHaveLength(1);
						await expect.poll(state).toEqual({ queued: 0, leased: 1 });
					},
				});
			} finally {
				await operator.context().close();
			}
		} finally {
			await chopin.remove();
		}
	},
});

async function open(page: Page, pool: { origin: string }, id: string) {
	await authenticate(page, MEMBER, pool.origin);
	await page.goto(`${pool.origin}${roomPath(id)}`);
	await ready(page);
}

test("opening, reading, and reconnecting to a document leases no machine", async ({ pool, page }) => {
	let id = crypto.randomUUID();
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n\nNotes to read.\n");
	let planner: string[] = [];
	page.on("websocket", ws =>
		ws.on("framereceived", ({ payload }) => {
			if (typeof payload !== "string") return;
			let frame = JSON.parse(payload);
			if (frame.kind === "session:planner") planner.push(frame.planner.state);
		}));
	await open(page, pool, id);
	await expect(content(page).getByText("Notes to read.")).toBeVisible();
	await page.reload();
	await ready(page);
	await expect.poll(() => planner.length).toBeGreaterThanOrEqual(2);
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	expect(new Set(planner)).toEqual(new Set(["none"]));
});

test("a new document leases no machine until its first message", async ({ pool, page }) => {
	await authenticate(page, MEMBER, pool.origin);
	let project = await page.request.post(`${pool.origin}/api/navigation/projects`, {
		data: { owner: "octo-org", repository: "score" },
		headers: { origin: pool.origin },
	});
	expect(project.status()).toBe(201);
	await page.goto(pool.origin);
	await page.getByRole("complementary", { name: "Projects", exact: true })
		.getByRole("button", { name: "New document", exact: true }).click();
	await ready(page);
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	let chat = page.getByRole("complementary", { name: "Chat" });
	await chatInput(chat).fill("@chopin Please draft the first paragraph.");
	await chat.getByRole("button", { name: "Send message", exact: true }).click();
	await pool.leaseOne();
});

test("a message kept across a server restart gets a runner without anyone opening the document", async ({ pool, page }) => {
	let id = crypto.randomUUID();
	let entry = "waiting-message";
	await authenticate(page, MEMBER, pool.origin);
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n", {
		transcript: [{
			id: entry,
			author: { kind: "member", handle: MEMBER },
			text: "Review the score",
			ts: Math.floor(Date.now() / 1000),
			queued: { rev: 1, position: 1 },
		}],
	});
	let database = new SQL(databaseUrl(pool.port));
	try {
		await database`
			INSERT INTO chat_queue (channel_id, entry_id, user_id, handle, repository, created_at)
			VALUES (${id}, ${entry}, ${`U_${MEMBER}`}, ${MEMBER},
				${
			JSON.stringify({ id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" })
		}::jsonb,
				${new Date()})
		`;
	} finally {
		await database.close();
	}
	await pool.restart();
	await pool.leaseOne();
});

test("Build plan on a sleeping Planner is kept through a restart, asking one runner, until cancelled", async ({ pool, page }) => {
	let id = crypto.randomUUID();
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n\nAdd tuning notes for the harp.\n");
	await open(page, pool, id);
	let build = page.getByRole("button", { name: "Build plan", exact: true });
	await expect(build).toBeEnabled();
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	await build.click();
	// No machine runs the session yet: the press is kept, and says what it waits for.
	let queued = page.getByRole("button", { name: "Queued", exact: true });
	await expect(queued).toHaveAccessibleDescription(
		"Waiting for this session to start. It builds once the session runs, or stops after an hour.",
	);
	await expect.poll(pool.state).toEqual({ queued: 1, leased: 0 });
	// A restart keeps it, and the process that starts asks for its one runner again.
	await pool.restart();
	await page.reload();
	await ready(page);
	await expect(queued).toBeVisible();
	await expect.poll(pool.state).toEqual({ queued: 1, leased: 0 });
	// Cancelling gives it up, with the runner it asked for, and Chat says who did.
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(build).toBeEnabled();
	await expect(
		page.getByRole("complementary", { name: "Chat" })
			// The login reads as a mention, without its @.
			.getByText(new RegExp(`Build didn’t start: @?${MEMBER} cancelled it\\.`)),
	).toBeVisible();
	await expect.poll(pool.state).toEqual({ queued: 0, leased: 0 });
});

test("Build plan on a sleeping Planner drafts once its Planner attaches, with no second press", async ({ pool, page }) => {
	test.setTimeout(70_000);
	let id = crypto.randomUUID();
	await authenticate(page, MEMBER, pool.origin);
	await connectAi(page, pool.origin);
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n\nAdd tuning notes for the harp.\n");
	await page.goto(`${pool.origin}${roomPath(id)}`);
	await ready(page);
	await page.getByRole("button", { name: "Build plan", exact: true }).click();
	await expect(page.getByRole("button", { name: "Queued", exact: true })).toBeVisible();
	await pool.leaseOne();
	let drafts = 0;
	let client = await connectAgent({
		url: pool.origin,
		token: await pool.plannerCredential(id),
		document: id,
		handlers: {
			ai() {},
			turn(context) {
				if (context.message.prompt.includes("Prepare an implementation graph")) drafts++;
				// It saves no tasks, so the build can't start, and the press says why.
				context.emit({ type: "text-start", id: "answer" });
				context.emit({ type: "text-delta", id: "answer", delta: "Done." });
				context.emit({ type: "text-end", id: "answer" });
				finishTurn(context);
			},
		},
	});
	try {
		await expect(page.getByRole("button", { name: "Build stopped", exact: true }))
			.toHaveAccessibleDescription(
				"Build didn’t start: chopin couldn’t break the plan into tasks. Select Build plan to try once more.",
			);
		expect(drafts).toBe(1);
		expect(await pool.state()).toEqual({ queued: 0, leased: 1 });
	} finally {
		await client.detach();
	}
});

test("drafting a comment leases nothing; sending it to the Planner leases one", async ({ pool, page }) => {
	let id = crypto.randomUUID();
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n\nThe harp needs new strings.\n");
	await open(page, pool, id);
	await content(page).locator("p").first().selectText();
	await page.getByRole("button", { name: "Comment on this passage", exact: true }).click();
	let card = page.getByRole("dialog", { name: "New comment" });
	await card.getByRole("textbox", { name: "Comment" }).pressSequentially("@chopin Explain this");
	await expect(card.getByRole("checkbox", { name: "Send to chopin" })).toBeChecked();
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	await card.getByRole("button", { name: "Post comment", exact: true }).click();
	await pool.leaseOne();
});

test("answering a Decision from the Planner leases one machine", async ({ pool, page }) => {
	let id = crypto.randomUUID();
	let { source, state } = deckSeed({ before: "# The score" }, 1);
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, source, state);
	await open(page, pool, id);
	let card = page.getByRole("article", { name: "Decision", exact: true });
	await card.getByText("Option 1", { exact: true }).click();
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	await card.getByRole("button", { name: "Save", exact: true }).click();
	await pool.leaseOne();
});

test("a stored automatic instruction waits for a separate turn after someone's request", async ({ pool, page }) => {
	test.setTimeout(70_000);
	let id = crypto.randomUUID();
	let personText = "Review how the harp is tuned";
	let systemText = "Check the tuning notes afterwards";
	await authenticate(page, MEMBER, pool.origin);
	await connectAi(page, pool.origin);
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n");
	let invoke = async () => {
		let response = await fetch(`${pool.origin}/mcp`, {
			method: "POST",
			headers: { authorization: `Bearer ghu_e2e_${MEMBER}_1`, "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "invoke_planner",
					arguments: { id, instruction: systemText, as: "system", idempotencyKey: "tuning-notes" },
				},
			}),
		});
		let wire = await response.json();
		expect(wire.result, JSON.stringify(wire)).toMatchObject({ structuredContent: { id } });
	};
	await invoke();
	await invoke();
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	await pool.restart();
	let followups: string[] = [];
	page.on("websocket", ws =>
		ws.on("framereceived", ({ payload }) => {
			if (typeof payload !== "string") return;
			let frame = JSON.parse(payload);
			if (
				frame.kind === "chat:message" && frame.entry.author.kind === "system"
				&& frame.entry.text === `Automatic follow-up requested by @${MEMBER}.`
			) {
				followups.push(frame.entry.id);
			}
		}));
	await open(page, pool, id);
	expect(await pool.state()).toEqual({ queued: 0, leased: 0 });
	await chatInput(page).fill(`@chopin ${personText}`);
	await page.getByRole("button", { name: "Send message", exact: true }).click();
	await pool.leaseOne();
	let prompts: string[] = [];
	let client = await connectAgent({
		url: pool.origin,
		token: await pool.plannerCredential(id),
		document: id,
		handlers: {
			ai() {},
			turn(context) {
				let prompt = context.message.prompt;
				if (prompt.includes(systemText)) prompts.push("automatic");
				else if (prompt.includes(personText) && !prompts.includes("member")) prompts.push("member");
				context.emit({ type: "text-start", id: "answer" });
				context.emit({ type: "text-delta", id: "answer", delta: "Done." });
				context.emit({ type: "text-end", id: "answer" });
				finishTurn(context);
			},
		},
	});
	try {
		await expect.poll(() => prompts).toEqual(["member", "automatic"]);
		await expect.poll(() => followups.length).toBe(1);
	} finally {
		await client.detach();
	}
});

test("an automatic instruction waiting before a message kept across a restart runs after that message", async ({ pool, page }) => {
	test.setTimeout(70_000);
	let id = crypto.randomUUID();
	let entry = "waiting-message";
	let personText = "Review the score";
	let systemText = "Check the tuning notes afterwards";
	await authenticate(page, MEMBER, pool.origin);
	await connectAi(page, pool.origin);
	await createChannel(pool.port, id, undefined, MEMBER);
	let now = Date.now();
	await seedChannel(pool.port, id, "# The score\n", {
		transcript: [{
			id: entry,
			author: { kind: "member", handle: MEMBER },
			text: personText,
			ts: Math.floor(now / 1000),
			queued: { rev: 1, position: 1 },
		}],
	});
	let database = new SQL(databaseUrl(pool.port));
	try {
		await database`
			INSERT INTO planner_system_instructions
				(channel_id, entry_id, request_key, instruction, queued_at, expires_at)
			VALUES (${id}, 'tuning-notes', 'tuning-notes', ${
			JSON.stringify({ userId: `U_${MEMBER}`, handle: MEMBER, text: systemText })
		}::jsonb, ${new Date(now - 60_000)}, ${new Date(now + 60 * 60_000)})
		`;
		await database`
			INSERT INTO chat_queue (channel_id, entry_id, user_id, handle, repository, created_at)
			VALUES (${id}, ${entry}, ${`U_${MEMBER}`}, ${MEMBER},
				${
			JSON.stringify({ id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" })
		}::jsonb,
				${new Date(now)})
		`;
	} finally {
		await database.close();
	}
	await pool.restart();
	await pool.leaseOne();
	let prompts: string[] = [];
	let client = await connectAgent({
		url: pool.origin,
		token: await pool.plannerCredential(id),
		document: id,
		handlers: {
			ai() {},
			turn(context) {
				let prompt = context.message.prompt;
				if (prompt.includes(systemText)) prompts.push("automatic");
				else if (prompt.includes(personText) && !prompts.includes("member")) prompts.push("member");
				context.emit({ type: "text-start", id: "answer" });
				context.emit({ type: "text-delta", id: "answer", delta: "Done." });
				context.emit({ type: "text-end", id: "answer" });
				finishTurn(context);
			},
		},
	});
	try {
		await expect.poll(() => prompts).toEqual(["member", "automatic"]);
		expect(await pool.state()).toEqual({ queued: 0, leased: 1 });
	} finally {
		await client.detach();
	}
});

test("a background plan check doesn't start a sleeping Planner", async ({ pool, page }) => {
	test.setTimeout(60_000);
	let id = crypto.randomUUID();
	await createChannel(pool.port, id, undefined, MEMBER);
	await seedChannel(pool.port, id, "# The score\n\nThe harp needs new strings.\n", {
		revision: 1,
		planState: {
			state: "ready",
			reason: "Ready to build",
			revision: 1,
			by: { kind: "planner" },
			at: new Date().toISOString(),
			seq: 1,
			keys: ["initial-ready"],
		},
	});
	await open(page, pool, id);
	await content(page).locator("p").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(" Use nylon.");
	await written(page, id, /Use nylon\./);
	let deadline = performance.now() + 32_000;
	await expect.poll(async () => {
		let state = await pool.state();
		return { ...state, afterCheck: performance.now() >= deadline };
	}, { timeout: 36_000, intervals: [1_000] }).toEqual({ queued: 0, leased: 0, afterCheck: true });
});
