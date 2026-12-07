/**
 * A person can always send to Chopin while it works. A message to Chopin while its turn runs is in
 * the Chat at once and given to that turn, which reads it at its next step; where the turn cannot
 * take it, it waits in line, Queued, and starts a turn of its own; where the machine is away, the
 * message says why and nothing was kept. `HARNESS=remote` needs a server of its own, started here
 * against a database of its own, and a machine that is a client of the agent connection.
 */
import { spawn } from "node:child_process";

import { SQL } from "bun";

import { connectAgent } from "../packages/agent-link/src/client";
import { finishTurn } from "../apps/server/src/testing/agent-link";
import { sessionContextOf } from "../apps/server/src/chat/session-context";
import { isSafeProcessGroupId, signalProcessGroup } from "../scripts/process-group";
import { chatInput, expectChatValue, fillChat } from "./chat-input";
import { createChannel, registerTestDatabase, seedChannel } from "./database";
import { authenticate, expect, ready, roomPath, test } from "./room";
import { e2eDatabaseName, e2ePort } from "./ports";
import { HOST, ROOT } from "./servers";

import type { Browser, Locator, Page } from "@playwright/test";
import type { AgentClient, AgentHandlers } from "../packages/agent-link/src/client";

const PORT = e2ePort("steering");
const ORIGIN = `http://${HOST}:${PORT}`;
const DATABASE = e2eDatabaseName("chopin_steering");
const HANDLE = "mona";
const NO_MACHINE = "No machine for this session yet, so this message wasn't sent.";

function databaseUrls() {
	let cluster = new URL(
		process.env.E2E_DATABASE_URL_3
			|| "postgresql://chopin:chopin@127.0.0.1:5436/chopin?sslmode=disable",
	);
	let own = new URL(cluster);
	own.pathname = `/${DATABASE}`;
	return { cluster: cluster.href, own: own.href };
}

async function freshDatabase(): Promise<string> {
	let { cluster, own } = databaseUrls();
	let admin = new SQL(cluster);
	try {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
		await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
	} finally {
		await admin.close();
	}
	return own;
}

const ENV = {
	SERVER_HOST: HOST,
	PORT: String(PORT),
	APP_ORIGIN: ORIGIN,
	STORAGE_DRIVER: "postgres",
	JEV_API_KEY: "e2e-jev-only",
	GITHUB_APP_SLUG: "chopin-e2e",
	GITHUB_APP_CLIENT_ID: "e2e",
	GITHUB_APP_CLIENT_SECRET: "e2e",
	GITHUB_ALLOWED_USERS: "",
	GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
	SESSION_ENCRYPTION_KEY: process.env.SESSION_ENCRYPTION_KEY!,
};

async function migrate(database: string): Promise<void> {
	let child = Bun.spawn(["bun", "apps/server/src/storage/migrate.ts"], {
		cwd: ROOT,
		env: { ...process.env, ...ENV, DATABASE_URL: database },
		stdout: "ignore",
		stderr: "pipe",
	});
	if (await child.exited !== 0) {
		throw new Error(`migration failed: ${(await new Response(child.stderr).text()).slice(-800)}`);
	}
}

let processes: ReturnType<typeof spawn>[] = [];

// One disposable database and application port, so the tests take turns.
test.describe.configure({ mode: "default" });

async function remoteServer(database: string) {
	// The reply check of the real server asks a model; the fake one answers it, as in the other servers.
	let child = spawn(process.execPath, [
		"--preload",
		"./e2e/github.ts",
		"--preload",
		"./e2e/jev.ts",
		"apps/server/src/main.ts",
	], {
		cwd: ROOT,
		detached: true,
		env: {
			...process.env,
			...ENV,
			DATABASE_URL: database,
			AGENT: "on",
			HARNESS: "remote",
			DECISIONS_MODEL: "typesafe/jev-latest",
			BACKGROUND_JOBS: "off",
			WEB_RESEARCH: "off",
			CONVERSATION_PLAN: "off",
			DEV_QUESTIONS: "",
			DEV_COMMENTS: "",
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	let errors = "";
	child.stderr?.on("data", chunk => {
		errors += String(chunk).slice(-2_000);
	});
	processes.push(child);
	for (let index = 0; index < 150; index++) {
		if (child.exitCode !== null) {
			throw new Error(`remote Planner server exited with ${child.exitCode}: ${errors.slice(-800)}`);
		}
		try {
			if ((await fetch(`${ORIGIN}/api/health/ready`)).ok) return;
		} catch { /* Not bound yet. */ }
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error("remote Planner server did not become ready");
}

test.afterEach(async () => {
	for (let child of processes.splice(0)) {
		if (child.exitCode !== null || !isSafeProcessGroupId(child.pid)) continue;
		let exit = new Promise<void>(resolve => child.once("close", () => resolve()));
		signalProcessGroup(child.pid, "SIGTERM");
		await exit;
	}
});

/** A document on a fresh server, opened by `HANDLE`, with no machine yet. */
async function open(page: Page): Promise<string> {
	let database = await freshDatabase();
	await migrate(database);
	await remoteServer(database);
	registerTestDatabase(PORT, database);
	let room = crypto.randomUUID();
	await createChannel(PORT, room);
	await seedChannel(PORT, room, "# Steering\nThe score is in draft.\n");
	await authenticate(page, HANDLE, ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	return room;
}

/** How many rows an earlier release kept for requests that waited: nothing writes them now. */
async function heldRows(): Promise<number> {
	let database = new SQL(databaseUrls().own);
	try {
		let [row] = await database<{ count: number }[]>`
			SELECT count(*)::int AS count FROM planner_deferred_turns
		`;
		return row!.count;
	} finally {
		await database.close();
	}
}

/** A teammate who has the document open too. */
async function teammate(browser: Browser, room: string, handle: string): Promise<Page> {
	let context = await browser.newContext();
	let page = await context.newPage();
	await authenticate(page, handle, ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	return page;
}

/** What the Planner says in Chat, as stream parts. */
function speak(context: Parameters<AgentHandlers["turn"]>[0], id: string, text: string): void {
	context.emit({ type: "text-start", id });
	context.emit({ type: "text-delta", id, delta: text });
	context.emit({ type: "text-end", id });
}

/**
 * A machine whose Planner reads the plan, says so, and then waits for what a person gives its turn
 * before its next step, which says what it was given. `prompts` are the turns it was started for,
 * and `steered` what its running turns were given. Without `steers` it offers no way to take a
 * message mid-run. `release` lets a turn that was given nothing end; a Stop ends it as ever.
 */
async function machine(
	room: string,
	options: {
		steers?: boolean;
		holdJob?: boolean;
		/**
		 * Runs each turn on its own person's AI accounts (`ai-credentials` and `turn-launches`), so a
		 * teammate's turns run on it too; without it only its owner's do.
		 */
		ownAccounts?: boolean;
	} = { steers: true },
) {
	let prompts: string[] = [];
	/** When each prompt in `prompts` reached the machine. */
	let received: number[] = [];
	let steered: string[] = [];
	let aborted = 0;
	let jobs = 0;
	let jobsStopped = 0;
	let jobRunning = Promise.withResolvers<void>();
	let arrived = Promise.withResolvers<void>();
	let released = Promise.withResolvers<void>();
	let handlers: AgentHandlers = {
		...(options.ownAccounts ? { ai() {} } : {}),
		async turn(context) {
			// Chopin's own upkeep of the document runs through the same Planner; it is not a message.
			// With `holdJob` the first one works until it is stopped, as a slow title would.
			if (context.message.prompt.startsWith("[Background job")) {
				context.emit({ type: "stream-start", modelId: "scripted" });
				if (options.holdJob && ++jobs === 1) {
					jobRunning.resolve();
					await new Promise<void>(resolve =>
						context.signal.addEventListener("abort", () => resolve(), { once: true })
					);
					jobsStopped++;
					return;
				}
				return finishTurn(context);
			}
			prompts.push(context.message.prompt);
			if (context.message.prompt.includes("FAIL")) {
				context.emit({ type: "stream-start", modelId: "scripted" });
				context.end("failed", "The provider went away.");
				return;
			}
			received.push(Date.now());
			context.emit({ type: "stream-start", modelId: "scripted" });
			speak(context, "first", "Reading the plan.");
			let stopped = new Promise<void>(resolve =>
				context.signal.addEventListener("abort", () => resolve(), { once: true })
			);
			await Promise.race([arrived.promise, released.promise, stopped]);
			if (context.signal.aborted) {
				aborted++;
				return;
			}
			if (steered.length) speak(context, "next", `Next step, as asked: ${steered.join(" | ")}`);
			finishTurn(context);
			// Ready for the next turn's own steering.
			arrived = Promise.withResolvers<void>();
		},
		...(options.steers
			? {
				steer(message) {
					steered.push(message.prompt);
					arrived.resolve();
				},
			}
			: {}),
	};
	let client: AgentClient = await connectAgent({
		url: ORIGIN,
		token: `ghu_e2e_${HANDLE}_1`,
		document: room,
		handlers,
	});
	return {
		client,
		prompts,
		received,
		steered,
		aborted: () => aborted,
		jobs: () => jobs,
		jobsStopped: () => jobsStopped,
		jobRunning: jobRunning.promise,
		release: () => released.resolve(),
	};
}

function chat(page: Page): Locator {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

/**
 * Everything the Chat shows of one message a person sent to Chopin, which leads with its mention:
 * not the Planner's own lines, which may repeat what it was told, mentions and all.
 */
function message(page: Page, text: string): Locator {
	return chat(page).locator("[data-chat-message-id]")
		.filter({ has: page.locator("[data-chat-mention-lead]") })
		.filter({ hasText: text });
}

/** What the Planner's next step said it was given. The page shows a handle as its person's name. */
function nextStep(page: Page, said: string): Locator {
	return chat(page).getByText(new RegExp(`Next step, as asked: .*${said}`));
}

async function say(page: Page, text: string): Promise<void> {
	let input = chatInput(page);
	await fillChat(input, `@chopin ${text}`);
	await input.press("Enter");
}

const READING = (page: Page) => chat(page).getByText("Reading the plan.", { exact: true });

test("a message sent while Chopin works is in the Chat at once, given to that turn, and read at its next step", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let planner = await machine(room);
	let input = chatInput(page);
	try {
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		await expect(chat(page).getByRole("button", { name: "Stop generating" })).toBeVisible();

		// Typing a second message while the turn runs turns the one button into Send, which steers
		// the running turn as an ordinary message at once and returns the empty draft to Stop.
		await fillChat(input, "@chopin and cover the rollback too");
		let send = chat(page).getByRole("button", { name: "Send message" });
		await expect(send).toBeEnabled();
		await send.click();
		let steering = message(page, "cover the rollback too");
		await expect(steering).toHaveCount(1);
		await expectChatValue(input, "");
		await expect(steering.locator("[data-chat-failed]")).toHaveCount(0);
		await expect(chat(page).locator('[data-chat-state="queued"]')).toHaveCount(0);
		await expect(chat(page).getByText("queued", { exact: true })).toHaveCount(0);

		// The turn that was running reads it at its next step, and says so: no second turn began.
		await expect(nextStep(page, "and cover the rollback too")).toHaveCount(1);
		expect(planner.steered).toEqual([`@${HANDLE}: and cover the rollback too`]);
		expect(planner.prompts).toHaveLength(1);
		await expect(chat(page).getByRole("button", { name: "Stop generating" })).toHaveCount(0);

		// Still there, once, after a reload: it was kept as a message, not as something to run.
		await page.reload();
		await ready(page);
		await expect(message(page, "cover the rollback too")).toHaveCount(1);
		await page.waitForTimeout(500);
		expect(planner.prompts).toHaveLength(1);
		expect(planner.steered).toHaveLength(1);
	} finally {
		await planner.client.detach();
	}
});

test("Stop with an empty draft ends the running turn, and the draft being empty is all it asks", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let planner = await machine(room);
	let input = chatInput(page);
	try {
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		await expectChatValue(input, "");
		let stop = chat(page).getByRole("button", { name: "Stop generating" });
		await expect(stop).toBeVisible();
		await stop.click();
		await expect(chat(page).getByText(/stopped the turn\./)).toBeVisible();
		await expect.poll(planner.aborted).toBe(1);
		await expect(stop).toHaveCount(0);
		// What was said stays; nothing was given to a turn that was stopped, and nothing is left waiting.
		expect(planner.steered).toEqual([]);
		await expect(message(page, "outline the plan")).toHaveCount(1);
		// Chopin takes the next message as a turn of its own.
		await say(page, "try once more");
		await expect.poll(() => planner.prompts.length).toBe(2);
		planner.release();
	} finally {
		await planner.client.detach();
	}
});

test("a message sent while Chopin writes the title starts its turn at once: the title waits and is written after", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let planner = await machine(room, { steers: true, holdJob: true });
	let input = chatInput(page);
	try {
		// The first message's turn ends, and the title job it asked for begins and keeps working.
		planner.release();
		await say(page, "outline the plan");
		await expect.poll(() => planner.prompts.length).toBe(1);
		await planner.jobRunning;
		// The job's turn is quiet: no working row and no Stop while it keeps the title.
		await expect(chat(page).getByRole("button", { name: "Stop generating" })).toHaveCount(0);
		await expect(chat(page).getByText("Getting oriented")).toHaveCount(0);

		let sent = Date.now();
		await say(page, "what about the rollback?");
		await expect.poll(() => planner.prompts.length).toBe(2);
		let waited = planner.received[1]! - sent;
		test.info().annotations.push({ type: "send-to-turn-ms", description: String(waited) });
		console.log(`send to the person's turn while a title job runs: ${waited} ms`);
		expect(planner.prompts[1]).toContain("what about the rollback?");
		expect(planner.jobsStopped()).toBe(1);
		await expect(chat(page).locator("[data-quiet-note]")).toHaveCount(0);
		await expect(message(page, "what about the rollback?").locator("[data-chat-failed]"))
			.toHaveCount(0);
		await expectChatValue(input, "");

		// Once the person's turn is over, the title job runs again, and this time finishes, quietly.
		await expect.poll(planner.jobs).toBeGreaterThanOrEqual(2);
		expect(planner.prompts).toHaveLength(2);
		await expect(chat(page).getByRole("button", { name: "Stop generating" })).toHaveCount(0);
		await expect(chat(page).getByText("Getting oriented")).toHaveCount(0);
		await expect(chat(page).locator("[data-quiet-note]")).toHaveCount(0);
	} finally {
		await planner.client.detach();
	}
});

test("a message to a machine that is away is refused with the draft kept, nothing is saved, and sending again when the machine is back answers once", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let input = chatInput(page);

	// No machine is connected to take it: chopin says so in its quiet row, and the typed text stays in
	// the draft so nothing is lost.
	await say(page, "outline the plan");
	let refusal = chat(page).locator("[data-quiet-note]");
	await expect(refusal).toContainText(
		"No machine for this session yet, so this message wasn't sent.",
	);
	await expect(refusal.getByRole("button", { name: "How to fix" })).toBeVisible();
	await expectChatValue(input, "@chopin outline the plan");
	await expect(message(page, "outline the plan")).toHaveCount(0);
	await expect(chat(page).locator('[data-chat-state="queued"]')).toHaveCount(0);

	// The server kept nothing: after a reload there is no message in Chat and no deferred row.
	expect(await heldRows()).toBe(0);
	await page.reload();
	await ready(page);
	await expect(message(page, "outline the plan")).toHaveCount(0);
	await expectChatValue(input, "@chopin outline the plan");

	// The machine comes back: pressing Enter on the kept draft sends it and answers once.
	let planner = await machine(room);
	try {
		await input.press("Enter");
		await expect(READING(page)).toBeVisible();
		await expect(refusal).toHaveCount(0);
		await expectChatValue(input, "");
		expect(planner.prompts).toHaveLength(1);
		expect(planner.prompts[0]).toContain("outline the plan");
		planner.release();
	} finally {
		await planner.client.detach();
	}
});

test("someone with no AI account chopin can use is told so where only they see it, with a link to AI accounts, and their words return to the draft", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room);
	let other = await teammate(browser, room, "no-copilot-ana");
	try {
		await say(other, "outline the plan");
		let refusal = chat(other).locator("[data-quiet-note]");
		await expect(refusal).toContainText("Only visible to you");
		await expect(refusal).toContainText(
			"chopin needs an AI account to answer, so this message wasn't sent. Add one, then send it again.",
		);
		await expect(refusal).not.toContainText(/subscription/i);
		await expect(refusal.getByRole("link", { name: "Open AI accounts", exact: true }))
			.toHaveAttribute("href", "/ai-accounts");
		await expectChatValue(chatInput(other), "@chopin outline the plan");
		await expect(message(other, "outline the plan")).toHaveCount(0);
		await expect(chat(other).locator("[data-chat-failed]")).toHaveCount(0);

		await expect(chat(page).locator("[data-quiet-note]")).toHaveCount(0);
		await expect(message(page, "outline the plan")).toHaveCount(0);
		expect(planner.prompts).toEqual([]);

		// The link is followed in place, as the page's own links are: no new page load.
		await other.evaluate(() => Object.assign(window, { stayedOnPage: true }));
		await refusal.getByRole("link", { name: "Open AI accounts", exact: true }).click();
		await expect(other).toHaveURL(`${ORIGIN}/ai-accounts`);
		expect(await other.evaluate(() => "stayedOnPage" in window)).toBe(true);
	} finally {
		await planner.client.detach();
	}
});

test("a reply in a thread from someone with no AI account is refused where only they see it, with a link to AI accounts, and stays in the thread's draft", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room);
	let other = await teammate(browser, room, "no-copilot-ana");
	try {
		let input = chatInput(page);
		await fillChat(input, "The rollback needs a plan.");
		await input.press("Enter");
		let root = chat(other).locator(".chat-message-body", { hasText: "The rollback needs a plan." });
		await root.hover();
		await root.getByRole("button", { name: "Reply in thread" }).click();
		let panel = other.locator("[data-thread-panel]");
		await expect(panel).toBeVisible();

		let reply = chatInput(panel);
		await fillChat(reply, "@chopin draft the rollback");
		await reply.press("Enter");
		let refusal = panel.locator("[data-quiet-note]");
		await expect(refusal).toContainText("Only visible to you");
		await expect(refusal).toContainText(
			"chopin needs an AI account to answer, so this message wasn't sent. Add one, then send it again.",
		);
		await expect(refusal.getByRole("link", { name: "Open AI accounts", exact: true }))
			.toHaveAttribute("href", "/ai-accounts");
		await expectChatValue(reply, "@chopin draft the rollback");
		await expect(panel.locator('[data-slot="error-state"]')).toHaveCount(0);
		await expect(panel.locator(".chat-message-body", { hasText: "draft the rollback" }))
			.toHaveCount(0);
		await expect(page.locator("[data-quiet-note]")).toHaveCount(0);
		expect(planner.prompts.filter(prompt => prompt.includes("draft the rollback"))).toEqual([]);
	} finally {
		await planner.client.detach();
	}
});

test("a Retry refused because its sender no longer has an AI account keeps the failed reply, says why and points to AI accounts", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room, { steers: true, ownAccounts: true });
	let other = await teammate(browser, room, "no-copilot-ana");
	let key = `${ORIGIN}/api/ai/credentials/openai`;
	try {
		let added = await other.request.put(key, {
			headers: { origin: ORIGIN },
			data: { kind: "api-key", secret: "sk-e2e-ana-0001" },
		});
		expect(added.ok()).toBe(true);
		await say(other, "FAIL the outline");
		let failure = chat(other).locator('[data-slot="error-state"]');
		// The machine's words for the failure are told by their kind, never as written.
		await expect(failure).toContainText("The model or its provider failed for another reason.");
		let retry = failure.getByRole("button", { name: "Retry", exact: true });
		await expect(retry).toBeVisible();

		expect((await other.request.delete(key, { headers: { origin: ORIGIN } })).status()).toBe(204);
		await retry.click();
		await expect(failure).toContainText(
			"chopin needs an AI account to answer, so this message wasn't sent. Add one, then send it again.",
		);
		await expect(failure).toContainText("Couldn't finish the reply.");
		await expect(failure.getByRole("link", { name: "Open AI accounts", exact: true }))
			.toHaveAttribute("href", "/ai-accounts");
		await expect(retry).toBeVisible();
		await expect(message(other, "FAIL the outline")).toHaveCount(1);
		await expect(message(page, "FAIL the outline")).toHaveCount(1);
		expect(planner.prompts).toHaveLength(1);
	} finally {
		await planner.client.detach();
	}
});

test("alone, a message without the mention is Chopin's: refused while no machine is there, then a turn at once, and given to the turn that runs", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let input = chatInput(page);
	let sent = (text: string) =>
		chat(page).locator("[data-chat-message-id]").getByText(text, { exact: true });
	await expect(input).toHaveAttribute("data-placeholder", "Message chopin");

	// With nobody else here the message is for Chopin, so no machine means the same refusal.
	await fillChat(input, "outline the plan");
	await input.press("Enter");
	let refusal = chat(page).locator("[data-quiet-note]");
	await expect(refusal).toContainText(
		"No machine for this session yet, so this message wasn't sent.",
	);
	await expectChatValue(input, "outline the plan");
	await expect(sent("outline the plan")).toHaveCount(0);

	let planner = await machine(room);
	try {
		await input.press("Enter");
		await expect(READING(page)).toBeVisible();
		await expect(refusal).toHaveCount(0);
		await expectChatValue(input, "");
		expect(planner.prompts).toHaveLength(1);
		expect(sessionContextOf(planner.prompts[0]!).turn).toContain("outline the plan");

		// While its turn runs, the next one is given to that turn, as a mention's would be.
		await fillChat(input, "and cover the rollback too");
		await input.press("Enter");
		await expect(nextStep(page, "and cover the rollback too")).toHaveCount(1);
		expect(planner.steered).toEqual([`@${HANDLE}: and cover the rollback too`]);
		expect(planner.prompts).toHaveLength(1);
		await expect(sent("and cover the rollback too")).toHaveCount(1);
	} finally {
		await planner.client.detach();
	}
});

test("when a newer draft is already in the composer, a refused earlier message offers Try again and Delete on itself, and Delete takes it away from this browser only", async ({ page }) => {
	test.setTimeout(90_000);
	let hold = true;
	let release: (() => void) | undefined;
	await page.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		route.onMessage(raw => {
			if (hold && typeof raw === "string" && raw.includes('"chat:send"')) {
				hold = false;
				release = () => server.send(raw);
				return;
			}
			server.send(raw);
		});
		server.onMessage(raw => route.send(raw));
	});
	await open(page);
	let input = chatInput(page);
	await say(page, "outline the plan");
	await expect.poll(() => release !== undefined).toBe(true);
	await fillChat(input, "another thought");
	release!();

	let sent = message(page, "outline the plan");
	await expect(sent.locator("[data-chat-failed]")).toContainText("Couldn't send.");
	await expectChatValue(input, "another thought");
	// Delete is in the message's menu, from the toolbar a pointer on the message brings up.
	await sent.hover();
	await sent.getByRole("button", { name: "Message actions" }).click();
	await page.getByRole("menu", { name: "Message actions" }).getByRole("menuitem", {
		name: "Delete",
	})
		.click();
	await expect(sent).toHaveCount(0);
	await input.fill("");
	await page.reload();
	await ready(page);
	await expect(sent).toHaveCount(0);
});

test("a machine that takes no message mid-run keeps one sent while it works in line, shows it Queued, and starts its own turn when the running one ends", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let planner = await machine(room, { steers: false });
	let input = chatInput(page);
	try {
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		await say(page, "and cover the rollback too");
		let waiting = message(page, "cover the rollback too");
		await expect(waiting).toHaveCount(1);
		await expectChatValue(input, "");
		await expect(waiting.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 1st in line",
		);
		await expect(chat(page).locator("[data-quiet-note]")).toHaveCount(0);
		await expect(waiting.locator("[data-chat-failed]")).toHaveCount(0);
		expect(planner.steered).toEqual([]);
		expect(planner.prompts).toHaveLength(1);

		// Still waiting, once, after a reload: it was kept with its place.
		await page.reload();
		await ready(page);
		await expect(waiting.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 1st in line",
		);

		// The running turn ends; the waiting message starts its own, and says when it did.
		planner.release();
		await expect.poll(() => planner.prompts.length).toBe(2);
		expect(planner.prompts[1]).toContain("cover the rollback too");
		await expect(waiting.locator('[data-chat-queued="started"]')).toContainText("Started");
		await expect(chat(page).getByText(/did not read/)).toHaveCount(0);
	} finally {
		await planner.client.detach();
	}
});

test("its sender edits a queued message in place and takes another out of the line, and the edited words start the next turn", async ({ page }) => {
	test.setTimeout(90_000);
	let room = await open(page);
	let planner = await machine(room, { steers: false });
	try {
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		await say(page, "first ask");
		await say(page, "second ask");
		let first = message(page, "first ask");
		let second = message(page, "second ask");
		await expect(first.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 1st in line",
		);
		await expect(second.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 2nd in line",
		);

		// Edit opens the words in place; Enter saves them and keeps the place in line.
		await first.hover();
		await first.getByRole("button", { name: "Message actions" }).click();
		await page.getByRole("menu", { name: "Message actions" }).getByRole("menuitem", {
			name: "Edit",
		}).click();
		let field = chat(page).getByRole("textbox", { name: "Edit your queued message" });
		await expect(field).toHaveValue("first ask");
		await field.fill("first ask, sharper");
		await field.press("Enter");
		let edited = message(page, "first ask, sharper");
		await expect(edited.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 1st in line edited",
		);

		// Remove from queue takes the second out of the line and the transcript.
		await second.hover();
		await second.getByRole("button", { name: "Message actions" }).click();
		await page.getByRole("menu", { name: "Message actions" }).getByRole("menuitem", {
			name: "Remove from queue",
		}).click();
		await expect(second).toHaveCount(0);

		planner.release();
		await expect.poll(() => planner.prompts.length).toBe(2);
		expect(planner.prompts[1]).toContain("first ask, sharper");
		await page.waitForTimeout(500);
		expect(planner.prompts).toHaveLength(2);
	} finally {
		await planner.client.detach();
	}
});

test("chopin's note only one person sees stays at its own time, above what is said after it", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let other = await teammate(browser, room, "hubot");
	// No machine is connected to take it: chopin says so in a row only this person sees.
	await say(page, "outline the plan");
	let refusal = chat(page).locator("[data-quiet-note]");
	await expect(refusal).toContainText(NO_MACHINE);

	// A later second than the note's, so that the order is the note's time and not a tie.
	await page.waitForTimeout(1_100);
	let otherInput = chatInput(other);
	await fillChat(otherInput, "sounds good to me");
	await otherInput.press("Enter");
	let later = chat(page).locator("[data-chat-message-id]").filter({
		hasText: "sounds good to me",
	});
	await expect(later).toHaveCount(1);
	await expect(refusal).toHaveCount(1);
	let noteFirst = await refusal.evaluate(
		(note, after) =>
			!!(note.compareDocumentPosition(after as Node) & Node.DOCUMENT_POSITION_FOLLOWING),
		await later.elementHandle(),
	);
	expect(noteFirst).toBe(true);
});

test("two people during one turn: the teammate's message is in both Chats at once, never reaches the turn that runs on another's accounts, and starts a turn of its own on theirs", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room, { steers: true, ownAccounts: true });
	// A teammate whose own Copilot lists models, which their turn runs on.
	let other = await teammate(browser, room, "copilot-lister-hubot");
	try {
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		await expect(READING(other)).toBeVisible();

		await say(other, "keep it short");
		// In both Chats at once, from the teammate, waiting in line rather than given to mona's turn.
		for (let view of [page, other]) {
			await expect(message(view, "keep it short")).toHaveCount(1);
			await expect(message(view, "keep it short").locator("[data-chat-failed]")).toHaveCount(0);
		}
		let waiting = message(other, "keep it short");
		await expect(waiting.locator('[data-chat-queued="waiting"] [aria-hidden]')).toHaveText(
			"Queued 1st in line",
		);
		await page.waitForTimeout(500);
		expect(planner.steered).toEqual([]);
		expect(planner.prompts).toHaveLength(1);

		// Mona's turn ends; the teammate's message starts a turn of its own.
		planner.release();
		await expect.poll(() => planner.prompts.length).toBe(2);
		expect(planner.prompts[1]).toContain("keep it short");
		await expect(waiting.locator('[data-chat-queued="started"]')).toContainText("Started");
		expect(planner.steered).toEqual([]);
		await expect(chat(page).getByRole("button", { name: "Stop generating" })).toHaveCount(0);
	} finally {
		await planner.client.detach();
	}
});

test("on a machine whose Planner runs its own models, a teammate's message starts nothing, and says why in their name", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room);
	let other = await teammate(browser, room, "hubot");
	try {
		await say(other, "keep it short");
		await expect(chat(other).locator('[data-slot="error-state"]')).toContainText(
			"@hubot, this machine's Planner needs an update to run your turn on your own account, so it "
				+ "didn't start. Its owner can update it, or you can run it on your own machine.",
		);
		expect(planner.prompts).toEqual([]);
		// The machine's owner's own turn runs on it as ever.
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();
		expect(planner.prompts).toHaveLength(1);
	} finally {
		await planner.client.detach();
	}
});

test("a reader cannot steer: a message sent for the running turn is refused for want of write access, and reaches nobody", async ({ browser, page }) => {
	test.setTimeout(120_000);
	let room = await open(page);
	let planner = await machine(room);
	let context = await browser.newContext();
	let reader = await context.newPage();
	let refusals: Array<{ kind: string; message?: string }> = [];
	let send: ((frame: Record<string, unknown>) => void) | undefined;
	await reader.routeWebSocket("**/ws?**", route => {
		let server = route.connectToServer();
		send = frame => server.send(JSON.stringify(frame));
		route.onMessage(message => server.send(message));
		server.onMessage(message => {
			if (typeof message === "string") {
				let frame = JSON.parse(message) as { kind: string; message?: string };
				if (frame.kind === "session:error") refusals.push(frame);
			}
			route.send(message);
		});
	});
	try {
		await authenticate(reader, "readonly", ORIGIN);
		await reader.goto(`${ORIGIN}${roomPath(room)}`);
		// A reader's document is not editable, so this waits for the Chat and the connection.
		await expect(chat(reader)).toBeVisible();
		await expect.poll(() => send !== undefined).toBe(true);
		await say(page, "outline the plan");
		await expect(READING(page)).toBeVisible();

		// A hand-made frame, as a custom client would send: the composer offers a reader nothing.
		send!({
			kind: "chat:send",
			ts: 0,
			rid: "reader-steer",
			requestId: crypto.randomUUID(),
			to: "planner",
			text: "@chopin say something else",
		});
		await expect.poll(() => refusals.map(frame => frame.message)).toContain(
			"repository write access is required",
		);
		await page.waitForTimeout(500);
		expect(planner.steered).toEqual([]);
		expect(planner.prompts).toHaveLength(1);
		await expect(message(page, "say something else")).toHaveCount(0);
		await expect(message(reader, "say something else")).toHaveCount(0);
		planner.release();
	} finally {
		await planner.client.detach();
		await context.close();
	}
});
