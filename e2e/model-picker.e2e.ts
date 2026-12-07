/**
 * The Chat composer's model and reasoning control, under `HARNESS=remote`: the models come from
 * the client attached to the document, so this file starts a server of its own against a database
 * of its own and attaches a scripted client over the real agent connection.
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

import AxeBuilder from "@axe-core/playwright";
import { SQL } from "bun";

import { connectAgent } from "../packages/agent-link/src/client";
import { finishTurn } from "../apps/server/src/testing/agent-link";
import { isSafeProcessGroupId, signalProcessGroup } from "../scripts/process-group";
import { connectionBanner } from "./banner";
import { chatInput, fillChat } from "./chat-input";
import { createChannel, registerTestDatabase } from "./database";
import { announced, NONE } from "./planner-status";
import { e2eDatabaseName, e2ePort } from "./ports";
import { expectInsideViewport, expectNoHorizontalOverflow } from "./responsive";
import { authenticate, content, expect, ready, roomPath, test } from "./room";
import { HOST, ROOT } from "./servers";

import type { Browser, Locator, Page, WebSocketRoute } from "@playwright/test";
import type { TurnContext } from "../packages/agent-link/src/client";
import type { CapabilityCatalog } from "../packages/agent-link/src/protocol";

const PORT = e2ePort("model-picker");
const ORIGIN = `http://${HOST}:${PORT}`;
const DATABASE = e2eDatabaseName("chopin_model_picker");
const HANDLE = "mona";
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 };
const PHONE = {
	hasTouch: true,
	isMobile: true,
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 3,
};
/** Set to a directory to keep the screenshots a pull request shows. */
const SHOTS = process.env.CHOPIN_SHOTS;

const LARGE = {
	id: "acme/large",
	name: "Large",
	provider: { id: "acme", name: "Acme" },
	description: "Slower and more careful.",
	thinkingLevels: ["off", "low", "high", "xhigh"],
};
const SMALL = {
	id: "acme/small",
	name: "Small",
	provider: { id: "acme", name: "Acme" },
	description: "Fast for short questions.",
};
const DEEP = {
	id: "beta/deep",
	name: "Deep",
	provider: { id: "beta", name: "Beta" },
	description: "Reads the whole repository first.",
	thinkingLevels: ["low", "medium", "high"],
};
const CATALOG: CapabilityCatalog = {
	models: { available: [LARGE, SMALL, DEEP], default: { id: "acme/small" } },
};
/** What the banner says of a machine that went after it had answered a turn: its work is kept. */
const HELD = /^This session's machine stepped away\. Your work is kept until \d{1,2}:\d{2}[^.]*\.$/;
const WITHOUT_LARGE: CapabilityCatalog = {
	models: { available: [SMALL, DEEP], default: { id: "acme/small" } },
};

function databaseUrls() {
	let cluster = new URL(
		process.env.E2E_DATABASE_URL_3
			|| "postgresql://chopin:chopin@127.0.0.1:5436/chopin?sslmode=disable",
	);
	let own = new URL(cluster);
	own.pathname = `/${DATABASE}`;
	return { cluster: cluster.href, own: own.href };
}

/**
 * Makes the server's read of the documents' stored model choices fail, or work again, by renaming
 * their table in this file's own database.
 */
async function choicesReadable(readable: boolean) {
	let db = new SQL(databaseUrls().own);
	try {
		await db.unsafe(
			readable
				? "ALTER TABLE planner_model_choices_hidden RENAME TO planner_model_choices"
				: "ALTER TABLE planner_model_choices RENAME TO planner_model_choices_hidden",
		);
	} finally {
		await db.close();
	}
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

let server: ReturnType<typeof spawn> | undefined;

// One server and database for the file; each test makes a document of its own.
test.describe.configure({ mode: "default" });

test.beforeAll(async () => {
	let { cluster, own } = databaseUrls();
	let admin = new SQL(cluster);
	try {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
		await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
	} finally {
		await admin.close();
	}
	let migrated = Bun.spawn(["bun", "apps/server/src/storage/migrate.ts"], {
		cwd: ROOT,
		env: { ...process.env, ...ENV, DATABASE_URL: own },
		stdout: "ignore",
		stderr: "pipe",
	});
	if (await migrated.exited !== 0) {
		throw new Error(
			`migration failed: ${(await new Response(migrated.stderr).text()).slice(-800)}`,
		);
	}
	await startServer();
	registerTestDatabase(PORT, own);
});

/** Starts this file's server on its database and waits until it answers. */
async function startServer() {
	let { own } = databaseUrls();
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
			DATABASE_URL: own,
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
	server = child;
	for (let index = 0; index < 150; index++) {
		if (child.exitCode !== null) {
			throw new Error(`model picker server exited with ${child.exitCode}: ${errors.slice(-800)}`);
		}
		try {
			if ((await fetch(`${ORIGIN}/api/session`)).ok) break;
		} catch { /* Not bound yet. */ }
		await new Promise(resolve => setTimeout(resolve, 100));
	}
}

test.afterAll(stopServer);

/** Stops this file's server as a deploy does, with SIGTERM, and waits until it has exited. */
async function stopServer() {
	let child = server;
	server = undefined;
	if (!child || child.exitCode !== null || !isSafeProcessGroupId(child.pid)) return;
	let exit = new Promise<void>(resolve => child.once("close", () => resolve()));
	signalProcessGroup(child.pid, "SIGTERM");
	await exit;
}

/** What the attached scripted client was asked to run, turn by turn. */
type Asked = { model?: string; thinkingLevel?: string; prompt: string };

/** The turn that answered `text`: a background job's turn for the same document comes between. */
function turnFor(asked: Asked[], text: string): Asked {
	let found = asked.findLast(turn =>
		turn.prompt.includes(text) && !turn.prompt.startsWith("[Background")
	);
	if (!found) throw new Error(`no turn answered ${text}`);
	return found;
}

/**
 * Makes the next link this process opens drop the first `capabilities` frame it sends, so the
 * client asks for the catalog and never reports one. The link is made synchronously by
 * `connectAgent`, so the global is put back before anything else can open a socket.
 */
function dropFirstReport(): () => void {
	let Original = globalThis.WebSocket;
	let dropped = false;
	globalThis.WebSocket = class extends Original {
		override send(data: Parameters<WebSocket["send"]>[0]) {
			if (!dropped && typeof data === "string" && JSON.parse(data).type === "capabilities") {
				dropped = true;
				return;
			}
			super.send(data);
		}
	} as typeof WebSocket;
	return () => {
		globalThis.WebSocket = Original;
	};
}

/**
 * `silent` is a client that offers `capability-catalog` and never reports its models, until its
 * own `client.report`, as a client that is slow or has none ready.
 */
async function attachClient(
	room: string,
	capabilities?: CapabilityCatalog,
	options: { silent?: boolean; turn?: (context: TurnContext) => Promise<void>; handle?: string } =
		{},
) {
	let asked: Asked[] = [];
	let restore = options.silent ? dropFirstReport() : undefined;
	let connecting = connectAgent({
		url: ORIGIN,
		token: `ghu_e2e_${options.handle ?? HANDLE}_1`,
		document: room,
		resumable: false,
		...(capabilities ? { capabilities } : {}),
		handlers: {
			async turn(context) {
				if (options.turn) return options.turn(context);
				asked.push({
					prompt: context.message.prompt,
					...(context.message.model ? { model: context.message.model } : {}),
					...(context.message.thinkingLevel
						? { thinkingLevel: context.message.thinkingLevel }
						: {}),
				});
				context.emit({ type: "stream-start", modelId: "scripted" });
				context.emit({ type: "text-start", id: "reply" });
				context.emit({ type: "text-delta", id: "reply", delta: "Done." });
				context.emit({ type: "text-end", id: "reply" });
				finishTurn(context);
			},
		},
	});
	restore?.();
	let client = await connecting;
	return { client, asked };
}

/** What the pages threw, so a control that crashes is told as a crash and not as a missing element. */
let thrown: string[] = [];
test.afterEach(() => {
	let errors = thrown.splice(0);
	expect(errors).toEqual([]);
});

async function open(browser: Browser, handle: string, room: string, options: object) {
	let context = await browser.newContext(options);
	let page = await context.newPage();
	page.on("pageerror", error => thrown.push(error.message));
	await authenticate(page, handle, ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	return page;
}

/**
 * A page whose room socket the test can cut and give back, as a network that fails and returns
 * does: while it is cut, every socket the page opens is closed at once.
 */
async function openCuttable(browser: Browser, handle: string, room: string, options: object) {
	let context = await browser.newContext(options);
	let page = await context.newPage();
	page.on("pageerror", error => thrown.push(error.message));
	let away = false;
	let sockets: WebSocketRoute[] = [];
	await page.routeWebSocket("**/ws?**", socket => {
		if (away) return void socket.close();
		let upstream = socket.connectToServer();
		socket.onMessage(message => upstream.send(message));
		upstream.onMessage(message => socket.send(message));
		sockets.push(socket);
	});
	await authenticate(page, handle, ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	return {
		page,
		cut: async () => {
			away = true;
			await sockets.at(-1)!.close();
		},
		restore: async () => {
			away = false;
			await page.evaluate(() => dispatchEvent(new Event("online")));
		},
	};
}

async function newRoom() {
	let room = crypto.randomUUID();
	await createChannel(PORT, room);
	return room;
}

function chat(page: Page) {
	return page.getByRole("complementary", { name: "Chat", exact: true });
}

/**
 * The composer's own notice about the model, a notice and not a banner: `strip` finds the
 * connection banner that can be drawn above it, and the two are different causes.
 */
function notice(page: Page) {
	return page.locator(".chat-composer .composer-notice:not([data-banner])");
}

/** The pill in the composer's toolbar: named for the model that will run and its level. */
function trigger(page: Page) {
	return chat(page).getByRole("button", { name: /^Model: / });
}

/** The pill of the list the machine reports now: not marked as the list from last time. */
function liveTrigger(page: Page) {
	return trigger(page).and(page.locator(":not([data-last-known])"));
}

/** The pill of the list from last time, shown while the machine has yet to list its models. */
function keptTrigger(page: Page) {
	return trigger(page).and(page.locator("[data-last-known]"));
}

function popover(page: Page) {
	return page.getByRole("dialog", { name: "Model and reasoning", exact: true });
}

function search(page: Page) {
	return popover(page).getByRole("combobox", { name: "Search models", exact: true });
}

function option(page: Page, name: string) {
	return popover(page).getByRole("option", { name: new RegExp(`^${name}\\b`) });
}

/** The element's check, which only the chosen model's row draws. */
function checked(page: Page, name: string) {
	return option(page, name).locator("span.absolute");
}

function levels(page: Page) {
	return popover(page).getByRole("radiogroup", { name: "Thinking", exact: true });
}

function level(page: Page, name: string) {
	return levels(page).getByRole("radio", { name, exact: true });
}

/**
 * Waits for the popover's entrance, which scales it in from `--dropdown-pre-scale`, to end. A read
 * of its geometry before that sees the drawn box a few percent short (a 36px row as 34.92px).
 */
async function settled(menu: Locator) {
	await menu.evaluate(element =>
		Promise.all(element.getAnimations().map(animation => animation.finished))
	);
}

async function openPicker(page: Page) {
	await trigger(page).click();
	await expect(popover(page)).toBeVisible();
	await expect(search(page)).toBeFocused();
}

/** The pill's name: the first thing in it, which gives way to an ellipsis. */
function name(model: Locator) {
	return model.locator("span").first();
}

/** Say `text` to Chopin and wait until it has been answered. */
async function ask(page: Page, text: string, answers: number) {
	let input = chatInput(chat(page));
	await fillChat(input, `@chopin ${text}`);
	await input.press("Enter");
	await expect(chat(page).getByText("Done.")).toHaveCount(answers, { timeout: 20_000 });
}

async function shoot(page: Page | Locator, name: string) {
	if (!SHOTS) return;
	await mkdir(SHOTS, { recursive: true });
	await new Promise(resolve => setTimeout(resolve, 400));
	await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function expectAccessible(page: Page) {
	let result = await new AxeBuilder({ page }).include('[data-slot="model-selector-content"]')
		.analyze();
	expect(result.violations.map(violation => `${violation.id}: ${violation.help}`)).toEqual([]);
}

/**
 * How long after the composer is first drawn a brand-new document's pill may take to list the
 * person's own models. The target is 300 ms (about 150 ms on a quiet machine), checked only where
 * timing is what a run measures: `E2E_PERF=1` on a quiet machine. A loaded CI runner has drawn it
 * after 500 ms, and a busy developer machine after 330 ms, which is noise no run should be judged
 * on, so every other run allows 3 s: what the bound guards there is that the list is the server's
 * own and comes at once, never one a Planner brings later.
 */
const MODELS_AFTER_COMPOSER_MS = process.env.E2E_PERF === "1" ? 300 : 3_000;

test("shows a brand-new document's models from the person's AI accounts at once after the composer, with no Planner attached", async ({ browser }) => {
	test.setTimeout(60_000);
	let room = await newRoom();
	let context = await browser.newContext(DESKTOP);
	let page = await context.newPage();
	page.on("pageerror", error => thrown.push(error.message));
	// When the composer is first drawn, when its pill first lists the person's own models, and what
	// each model state and word about the Planner said, in the page's own clock.
	await page.addInitScript(() => {
		let seen: {
			composer?: number;
			models?: number;
			states: Array<{ at: number; catalog: boolean; accounts: boolean }>;
			planner: string[];
		} = { states: [], planner: [] };
		(window as unknown as { seen: typeof seen }).seen = seen;
		let look = () => {
			if (!seen.composer && document.querySelector(".chat-composer")) {
				seen.composer = performance.now();
			}
			if (!seen.models && document.querySelector(".composer-model-pill[data-from-accounts]")) {
				seen.models = performance.now();
			}
		};
		new MutationObserver(look).observe(document, {
			childList: true,
			subtree: true,
			attributes: true,
		});
		let Socket = window.WebSocket;
		window.WebSocket = class extends Socket {
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				this.addEventListener("message", event => {
					let frame: {
						kind?: string;
						catalog?: unknown;
						accounts?: unknown;
						planner?: { state?: string };
					};
					try {
						frame = JSON.parse(String(event.data));
					} catch {
						return;
					}
					if (frame.kind === "chat:model") {
						seen.states.push({
							at: performance.now(),
							catalog: frame.catalog !== undefined,
							accounts: frame.accounts !== undefined,
						});
					}
					if (frame.kind === "session:planner") seen.planner.push(String(frame.planner?.state));
				});
			}
		} as typeof WebSocket;
	});
	await authenticate(page, "copilot-lister-new", ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	let pill = chat(page).getByRole("button", { name: /^Model: / }).and(
		page.locator("[data-from-accounts]"),
	);
	await expect(pill).toBeVisible();
	let seen = await page.evaluate(() =>
		(window as unknown as {
			seen: {
				composer: number;
				models: number;
				states: Array<{ at: number; catalog: boolean; accounts: boolean }>;
				planner: string[];
			};
		}).seen
	);
	// No Planner was ever there, and no model state ever carried a Planner's list: the pill's list is
	// the one the server computed from the person's accounts, drawn from the state that carried it.
	expect(seen.planner.length).toBeGreaterThan(0);
	expect(new Set(seen.planner)).toEqual(new Set(["none"]));
	expect(seen.states.filter(state => state.catalog)).toEqual([]);
	let carried = seen.states.find(state => state.accounts);
	expect(carried).toBeDefined();
	expect(seen.models).toBeGreaterThanOrEqual(carried!.at);
	expect(seen.models - seen.composer).toBeLessThanOrEqual(MODELS_AFTER_COMPOSER_MS);
	// Drawn from the person's accounts without extra waiting copy, never as a list from last time.
	await expect(pill).toHaveAccessibleName("Model: Choose a model");
	await expect(pill).toHaveAttribute("title", "Model: Choose a model");
	await expect(page.locator(".composer-model-pill[data-last-known]")).toHaveCount(0);
	await pill.click();
	await expect(popover(page)).toBeVisible();
	await expect(popover(page).getByRole("status")).toHaveCount(0);
	await expect(
		popover(page).getByText(
			"These models are from your AI accounts, until the machine lists its own.",
		),
	).toHaveCount(0);
	// The catalog's name for the model it describes, the account's own for the one only its list has,
	// and never the one the account's list hides.
	await expect(option(page, "E2E Large")).toBeVisible();
	await expect(option(page, "E2E Own")).toBeVisible();
	await expect(popover(page).getByRole("option")).toHaveCount(2);
	// A pick from it waits for the machine's own list, which nobody is attached to give.
	await option(page, "E2E Own").click();
	await expect(notice(page)).toHaveText(
		"The machine's models are still loading, so this choice wasn't saved. Choose again once they're in.",
	);
	await shoot(page, "accounts-models");
	await context.close();
});

test("shows the person's models from their AI accounts on each of the ten documents a Planner turn creates, opened at once, none with a Planner", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, "copilot-lister-burst", room, DESKTOP);
	let made: string[] = [];
	await attachClient(room, CATALOG, {
		handle: "copilot-lister-burst",
		async turn(context) {
			let key = crypto.randomUUID().slice(0, 8);
			for (let index = 0; index < 10; index++) {
				let result = await context.callHostTool("create_document", {
					idempotencyKey: `burst-${key}-${index}`,
					title: `Burst ${key} ${index}`,
					brief: {
						goal: `Part ${index} of the work`,
						constraints: [],
						settledDecisions: [],
						openQuestions: [],
						repositoryFindings: [],
					},
					document: `# Burst ${index}\n\nOne part of the work.\n`,
				});
				let output = typeof result.output === "string"
					? JSON.parse(result.output)
					: result.output as { document?: { url?: string } };
				if (output?.document?.url) made.push(output.document.url);
			}
			context.emit({ type: "stream-start", modelId: "scripted" });
			context.emit({ type: "text-start", id: "reply" });
			context.emit({ type: "text-delta", id: "reply", delta: "Done." });
			context.emit({ type: "text-end", id: "reply" });
			finishTurn(context);
		},
	});
	await ask(page, "split this into ten documents", 1);
	expect(made).toHaveLength(10);
	// All ten opened at once, each in a tab of its own, as a person opening them from the Chat does.
	let tabs = await Promise.all(made.map(async url => {
		let tab = await page.context().newPage();
		tab.on("pageerror", error => thrown.push(error.message));
		await tab.goto(url);
		return tab;
	}));
	for (let tab of tabs) {
		await expect(
			chat(tab).getByRole("button", { name: /^Model: / }).and(tab.locator("[data-from-accounts]")),
		).toBeVisible({ timeout: 20_000 });
		await expect(tab.locator(".composer-model-pill[data-last-known]")).toHaveCount(0);
	}
	await page.context().close();
});

/**
 * Connects, in another tab of the page's person, a GitHub token of another account for Copilot,
 * whose list has a preview model the lister's sign-in lacks (`E2E Neon`).
 */
async function connectPreviewToken(page: Page) {
	let accounts = await page.context().newPage();
	accounts.on("pageerror", error => thrown.push(error.message));
	await accounts.goto(`${ORIGIN}/ai-accounts`);
	let copilot = accounts.getByRole("main").getByRole("listitem").filter({
		has: accounts.getByRole("heading", { name: "GitHub Copilot", exact: true }),
	});
	await copilot.getByRole("button", { name: "More actions for GitHub Copilot" }).click();
	await accounts.getByRole("menuitem", { name: "Use a token instead" }).click();
	let dialog = accounts.getByRole("dialog", { name: "Use a GitHub token for Copilot" });
	await dialog.getByLabel("GitHub token").fill("github_pat_e2e_preview_account_9b9b");
	await dialog.getByRole("button", { name: "Use token" }).click();
	await expect(copilot.getByText("Token ending 9b9b", { exact: true })).toBeVisible();
	await accounts.close();
}

test("follows a token of another account the person connects while their document's Planner is attached, without a reload", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	// Their own person, so a retry starts on their sign-in again.
	let handle = `copilot-lister-switch-${crypto.randomUUID().slice(0, 8)}`;
	let page = await open(browser, handle, room, DESKTOP);
	// A Planner on the person's accounts: it lists its models through each catalog launch Chopin
	// hands it and names that launch in its report. What it tells on attach names none.
	let launches: string[] = [];
	let client = await connectAgent({
		url: ORIGIN,
		token: `ghu_e2e_${handle}_1`,
		document: room,
		resumable: false,
		capabilities: CATALOG,
		catalogLaunches: true,
		handlers: {
			turn: finishTurn,
			ai() {},
			aiCatalog(message) {
				if (message.catalogLaunch) launches.push(message.catalogLaunch);
			},
		},
	});
	expect(client.features).toContain("catalog-launches");
	await expect.poll(() => launches.length).toBe(1);
	client.report(CATALOG, launches[0]);
	await expect(liveTrigger(page)).toHaveAccessibleName("Model: Small");
	await expect(page.locator(".composer-model-pill[data-from-accounts]")).toHaveCount(0);
	// Marks the page, which a reload would lose.
	await page.evaluate(() => (window as unknown as { kept: boolean }).kept = true);

	// In another tab, the person connects a GitHub token of another account, whose Copilot list
	// has a preview model their sign-in's lacks.
	await connectPreviewToken(page);

	// The document's picker follows at once: the Planner's list was of the sign-in's account, so
	// it shows the token's account's models, marked as from their accounts, preview included.
	let fromAccounts = trigger(page).and(page.locator("[data-from-accounts]"));
	await expect(fromAccounts).toHaveAccessibleName(
		"Model: Choose a model. These models are from your AI accounts. The machine's own list is still loading.",
	);
	await fromAccounts.click();
	await expect(option(page, "E2E Neon")).toBeVisible();
	await expect(option(page, "E2E Large")).toBeVisible();
	await expect(popover(page).getByRole("option")).toHaveCount(2);
	await page.keyboard.press("Escape");
	expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);

	// A late report through the sign-in's launch changes nothing; one through the token's wins.
	await expect.poll(() => launches.length).toBe(2);
	client.report(CATALOG, launches[0]);
	await page.waitForTimeout(500);
	await expect(fromAccounts).toBeVisible();
	let neon: CapabilityCatalog = {
		models: {
			available: [
				{ id: "github-copilot/e2e-neon", name: "Neon", thinkingLevels: ["low", "high"] },
				SMALL,
			],
			default: { id: "github-copilot/e2e-neon" },
		},
	};
	client.report(neon, launches[1]);
	await expect(liveTrigger(page)).toHaveAccessibleName("Model: Neon");
	await expect(page.locator(".composer-model-pill[data-from-accounts]")).toHaveCount(0);
	expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
	await client.detach();
	await page.context().close();
});

test("says the machine needs an update when the person switches accounts under a Planner that doesn't name its catalog launches", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let handle = `copilot-lister-older-${crypto.randomUUID().slice(0, 8)}`;
	let page = await open(browser, handle, room, DESKTOP);
	// A Planner on the person's accounts from before catalog launches were named: it lists its
	// models through the first one and never again.
	let handed = 0;
	let client = await connectAgent({
		url: ORIGIN,
		token: `ghu_e2e_${handle}_1`,
		document: room,
		resumable: false,
		capabilities: CATALOG,
		handlers: {
			turn: finishTurn,
			ai() {},
			aiCatalog() {
				handed++;
			},
		},
	});
	expect(client.features).not.toContain("catalog-launches");
	await expect.poll(() => handed).toBe(1);
	client.report(CATALOG);
	await expect(liveTrigger(page)).toHaveAccessibleName("Model: Small");

	await connectPreviewToken(page);
	// The person's new accounts' list, and the truth about the machine: never an endless wait.
	let fromAccounts = trigger(page).and(page.locator("[data-from-accounts]"));
	await expect(fromAccounts).toHaveAccessibleName(
		"Model: Choose a model. These models are from your AI accounts. The machine needs an update to switch AI accounts.",
	);
	await fromAccounts.click();
	await option(page, "E2E Neon").click();
	await expect(notice(page)).toHaveText(
		"The machine needs an update to switch AI accounts, so this choice wasn't saved.",
	);
	await client.detach();
	await page.context().close();
});

test("offers a choice only while the attached client reports models", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// Nobody is attached: there is no catalog, so nothing is offered that nobody could honor.
	await expect(chatInput(chat(page))).toBeVisible();
	await expect(announced(page)).toHaveText(NONE);
	await expect(trigger(page)).toHaveCount(0);

	// A client from before the catalog reports nothing, so the composer hides the control.
	let older = await attachClient(room);
	await expect(announced(page)).toHaveText("");
	await expect(trigger(page)).toHaveCount(0);
	await older.client.detach();

	let { client } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	await expect(trigger(page)).toHaveAttribute("aria-expanded", "false");
	await expect(trigger(page)).toContainText("Small");

	// The client withdraws its models, then offers them again: the control follows it live.
	client.report({});
	await expect(trigger(page)).toHaveCount(0);
	client.report(CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	client.report({ commands: [{ name: "notes", kind: "skill" }] });
	await expect(trigger(page)).toHaveCount(0);
	client.report(CATALOG);
	await expect(trigger(page)).toBeVisible();

	// Somebody who can only read the document is offered no choice.
	let readerContext = await browser.newContext(DESKTOP);
	let reader = await readerContext.newPage();
	await authenticate(reader, `score-reader-${room.slice(0, 8)}`, ORIGIN);
	await reader.goto(`${ORIGIN}${roomPath(room)}`);
	await expect(content(reader)).toHaveAttribute("contenteditable", "false");
	await expect(trigger(reader)).toHaveCount(0);
	await client.detach();
	// The list is now the one from last time, marked as such, to this person alone.
	await expect(liveTrigger(page)).toHaveCount(0);
	await expect(keptTrigger(page)).toBeVisible();
});

test("lists models by provider, filters them, and chooses with the mouse, reasoning following the model", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await shoot(chat(page), "model-picker-closed-desktop");

	await openPicker(page);
	await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
	let list = popover(page).getByRole("listbox");
	await expect(list.getByRole("group", { name: "Acme" }).getByRole("option")).toHaveCount(2);
	await expect(list.getByRole("group", { name: "Beta" }).getByRole("option")).toHaveCount(1);
	await expect(list.getByRole("option")).toHaveText([
		/^Large\s*Slower and more careful\.$/,
		/^Small\s*Fast for short questions\.$/,
		/^Deep\s*Reads the whole repository first\.$/,
	]);
	// The model that will run has the element's check; no other does.
	await expect(checked(page, "Small")).toHaveCount(1);
	await expect(checked(page, "Large")).toHaveCount(0);
	// Small has no reasoning levels, so the control is not drawn; three models fit, so no scrollbar is.
	await expect(levels(page)).toHaveCount(0);
	await expect(popover(page).locator(".model-scroll-track:not([data-idle])")).toHaveCount(0);
	await shoot(page, "model-picker-open-desktop");
	await expectAccessible(page);

	// Search narrows the list by name, id, provider or description, and says when nothing is left.
	await search(page).fill("careful");
	await expect(list.getByRole("option")).toHaveCount(1);
	await search(page).fill("beta");
	await expect(list.getByRole("option")).toHaveText([/^Deep/]);
	await search(page).fill("zzz");
	await expect(list.getByRole("option")).toHaveCount(0);
	await expect(popover(page).getByText("No matching models.", { exact: true })).toBeVisible();
	await search(page).fill("");

	// Choosing closes the popover, returns to the trigger and names the model.
	await option(page, "Large").click();
	await expect(popover(page)).toHaveCount(0);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large");
	await expect(trigger(page)).toBeFocused();

	// A model with levels offers them, and only them. The client names no level its default runs
	// at, so none is checked until one is chosen. A level is a setting: it stays open.
	await openPicker(page);
	await expect(levels(page).getByRole("radio")).toHaveText(["off", "low", "high", "xhigh"]);
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(0);
	await level(page, "high").click();
	await expect(level(page, "high")).toHaveAttribute("aria-checked", "true");
	await expect(popover(page)).toBeVisible();
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(trigger(page)).toContainText("high");
	await shoot(page, "model-picker-reasoning-desktop");
	// Escape closes it from the level just chosen, and the trigger has the focus again.
	await expect(level(page, "high")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(popover(page)).toHaveCount(0);
	await expect(trigger(page)).toBeFocused();
	await openPicker(page);

	// Another model that offers the level keeps it; one that does not drops it, and hides the control.
	await option(page, "Deep").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep, reasoning high");
	await openPicker(page);
	await expect(levels(page).getByRole("radio")).toHaveText(["low", "medium", "high"]);
	await option(page, "Small").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	await openPicker(page);
	await expect(levels(page)).toHaveCount(0);
	await page.keyboard.press("Escape");

	// The next turn, and only it, carries the choice the room holds: Small, chosen by name though it
	// is the client's default, so the document keeps it if the client's default changes.
	await ask(page, "first", 1);
	expect(turnFor(asked, "first").model).toBe("acme/small");
	expect(turnFor(asked, "first").thinkingLevel).toBeUndefined();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "low").click();
	await page.keyboard.press("Escape");
	await ask(page, "second", 2);
	expect(turnFor(asked, "second")).toMatchObject({ model: "acme/large", thinkingLevel: "low" });
	await client.detach();
});

test("opens, searches, moves and chooses from the keyboard", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();

	// Enter opens it with the search field focused and the model that will run highlighted.
	await trigger(page).focus();
	await trigger(page).press("Enter");
	await expect(search(page)).toBeFocused();
	let active = async () =>
		(await popover(page).locator('[cmdk-item][data-selected="true"]').first().innerText())
			.split("\n")[0]!;
	await expect.poll(active).toBe("Small");

	// The arrow keys move the highlighted row, and stop at either end; the field keeps the focus.
	await search(page).press("ArrowDown");
	await expect.poll(active).toBe("Deep");
	await search(page).press("ArrowDown");
	await expect.poll(active).toBe("Deep");
	await search(page).press("ArrowUp");
	await expect.poll(active).toBe("Small");
	await expect(search(page)).toBeFocused();

	// Typing filters, Enter chooses the active row, closes, and focus returns to the trigger.
	await search(page).fill("deep");
	await search(page).press("Enter");
	await expect(popover(page)).toHaveCount(0);
	await expect(trigger(page)).toBeFocused();
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep");

	// Escape closes without choosing, and returns to the trigger.
	await trigger(page).press("Space");
	await expect(search(page)).toBeFocused();
	await search(page).fill("large");
	await search(page).press("Escape");
	await expect(popover(page)).toHaveCount(0);
	await expect(trigger(page)).toBeFocused();
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep");

	// Tab from the search field reaches the levels, the arrow keys choose the next, and Tab out of
	// the popover closes it.
	await trigger(page).press("Enter");
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(0);
	await search(page).press("Tab");
	await expect(level(page, "low")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(level(page, "medium")).toHaveAttribute("aria-checked", "true");
	await expect(level(page, "medium")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(level(page, "high")).toHaveAttribute("aria-checked", "true");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	await expect(level(page, "low")).toHaveAttribute("aria-checked", "true");
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep, reasoning low");
	await page.keyboard.press("ArrowRight");
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep, reasoning medium");
	await page.keyboard.press("Tab");
	await expect(popover(page)).toHaveCount(0);

	// A pointer outside the popover closes it and leaves the draft's focus alone.
	await trigger(page).click();
	await expect(popover(page)).toBeVisible();
	// A corner of the draft that the popover does not cover: it opens level with the pill, which the
	// row's other controls (the + and the microphone among them) push along the box, so it may cover
	// the far corner and leave the near one.
	let draft = chatInput(chat(page));
	let corner = (await draft.boundingBox())!;
	let covered = (await popover(page).boundingBox())!;
	let near = covered.x > corner.x + 12;
	await draft.click({ position: { x: near ? 6 : corner.width - 6, y: 6 } });
	await expect(popover(page)).toHaveCount(0);
	await expect(draft).toBeFocused();
	await client.detach();
});

/**
 * How an element is drawn on the popover: its background laid over the popover's (white where it
 * has none), its text, and their contrast with each other and with the popover, as WCAG measures.
 */
async function drawn(target: Locator, text: Locator = target) {
	return await target.evaluate(async (element, words) => {
		// A shade eases in: it is read once it has.
		await Promise.all(element.getAnimations().map(animation => animation.finished));
		let canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
		let rgba = (colour: string, under?: number[]) => {
			canvas.clearRect(0, 0, 1, 1);
			if (under) {
				canvas.fillStyle = `rgb(${under.join(" ")})`;
				canvas.fillRect(0, 0, 1, 1);
			}
			canvas.fillStyle = colour;
			canvas.fillRect(0, 0, 1, 1);
			let [red, green, blue] = canvas.getImageData(0, 0, 1, 1).data;
			return [red!, green!, blue!];
		};
		let linear = (value: number) => {
			let channel = value / 255;
			return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
		};
		let luminance = (rgb: number[]) =>
			0.2126 * linear(rgb[0]!) + 0.7152 * linear(rgb[1]!) + 0.0722 * linear(rgb[2]!);
		let ratio = (one: number[], two: number[]) => {
			let a = luminance(one);
			let b = luminance(two);
			return Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 100) / 100;
		};
		let popup = element.closest("[data-slot='model-selector-content']")!;
		let page = rgba(getComputedStyle(popup).backgroundColor, [255, 255, 255]);
		let ground = rgba(getComputedStyle(element).backgroundColor, page);
		let ink = rgba(getComputedStyle(words as Element).color, ground);
		return {
			shaded: ground.join() !== page.join(),
			ground: ground.join(),
			step: ratio(ground, page),
			text: ratio(ink, ground),
			cursor: getComputedStyle(element).cursor,
		};
	}, await text.elementHandle());
}

test("shades the model or level under the pointer, and the keyboard's active model, apart from the chosen one", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client } = await attachClient(room, CATALOG);
	await openPicker(page);
	await settled(popover(page));
	let row = (name: string) => option(page, name);
	let words = (name: string) => row(name).locator("span.text-muted-foreground");

	// The keyboard's active row, Small as the popover opens, is shaded; the others lie on the popover.
	await expect.poll(async () => (await drawn(row("Small"))).shaded).toBe(true);
	expect((await drawn(row("Large"))).shaded).toBe(false);
	expect((await drawn(row("Deep"))).shaded).toBe(false);

	// The pointer moves the shade to the row under it: a step the eye sees, the words on it at AA,
	// the pointer cursor. The chosen model keeps its check, and it alone.
	await row("Deep").hover();
	await expect.poll(async () => (await drawn(row("Deep"))).shaded).toBe(true);
	await expect.poll(async () => (await drawn(row("Small"))).shaded).toBe(false);
	let hovered = await drawn(row("Deep"));
	expect(hovered.step).toBeGreaterThanOrEqual(1.15);
	expect(hovered.cursor).toBe("pointer");
	expect((await drawn(row("Deep"), name(row("Deep")))).text).toBeGreaterThanOrEqual(4.5);
	expect((await drawn(row("Deep"), words("Deep"))).text).toBeGreaterThanOrEqual(4.5);
	await expect(checked(page, "Small")).toHaveCount(1);
	await expect(checked(page, "Deep")).toHaveCount(0);
	await shoot(page, "model-picker-row-hover-desktop");

	// The arrow keys move the same shade, and a search's results take it too.
	await page.mouse.move(0, 0);
	await search(page).press("ArrowUp");
	await expect.poll(async () => (await drawn(row("Small"))).shaded).toBe(true);
	await expect.poll(async () => (await drawn(row("Deep"))).shaded).toBe(false);
	expect((await drawn(row("Small"))).ground).toBe(hovered.ground);
	await search(page).fill("acme");
	await row("Large").hover();
	await expect.poll(async () => (await drawn(row("Large"))).shaded).toBe(true);
	await search(page).fill("");

	// A level under the pointer is shaded, and the chosen level a step past it in its own ink.
	await row("Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await level(page, "low").hover();
	await expect.poll(async () => (await drawn(level(page, "low"))).shaded).toBe(true);
	let pointed = await drawn(level(page, "low"));
	let chosen = await drawn(level(page, "high"));
	let resting = await drawn(level(page, "off"));
	expect(resting.shaded).toBe(false);
	expect(pointed.step).toBeGreaterThanOrEqual(1.15);
	expect(chosen.ground).not.toBe(pointed.ground);
	expect(chosen.step).toBeGreaterThan(pointed.step);
	for (let state of [pointed, chosen, resting]) expect(state.text).toBeGreaterThanOrEqual(4.5);
	expect(pointed.cursor).toBe("pointer");
	await shoot(page, "model-picker-level-hover-desktop");
	await page.keyboard.press("Escape");
	await client.detach();
});

test("leaves the popover from the level an arrow key chose, even when Tab follows at once", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// A busy page runs animation frames late. Here they come a second late, so whatever waits for
	// the next frame has not happened when the next key arrives.
	await page.addInitScript(() => {
		let frame = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = callback =>
			frame(() => setTimeout(() => callback(performance.now()), 1_000));
	});
	await page.reload();
	await ready(page);
	let { client } = await attachClient(room, CATALOG);
	await trigger(page).press("Enter");
	await search(page).fill("deep");
	await search(page).press("Enter");
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep");
	await trigger(page).press("Enter");
	await expect(search(page)).toBeFocused();
	await search(page).press("Tab");
	await expect(level(page, "low")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep, reasoning medium");
	await page.keyboard.press("Tab");
	await expect(popover(page)).toHaveCount(0);
	await client.detach();
});

test("lists a catalog that repeats a model or a level as the client reported it", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// Valid on the wire, so kept as written: a model listed three times, a level listed twice and one
	// named `default`, a provider whose id has a space and another whose id is what no provider is called.
	let { client, asked } = await attachClient(room, {
		models: {
			available: [
				{
					id: "echo/one",
					name: "Echo one",
					provider: { id: "the echo lab", name: "Echo Lab" },
					thinkingLevels: ["high", "off", "high", "default"],
				},
				{ id: "none/two", name: "Two", provider: { id: "none", name: "None" } },
				{ id: "echo/one", name: "Echo again", provider: { id: "the echo lab", name: "Echo Lab" } },
				{ id: "echo/one", name: "Echo third" },
			],
			default: { id: "echo/one" },
		},
	});
	await expect(trigger(page)).toHaveAccessibleName("Model: Echo one");
	await openPicker(page);

	// Every entry is listed in the order given, and only the first of an id is the model that runs.
	let rows = popover(page).getByRole("option");
	await expect(rows).toHaveCount(4);
	await expect(rows).toHaveText([/^Echo one$/, /^Echo again$/, /^Two$/, /^Echo third$/]);
	await expect(popover(page).getByRole("option").locator("span.absolute")).toHaveCount(1);
	await expect(rows.first().locator("span.absolute")).toHaveCount(1);
	// Each group is named by its own heading, whatever its provider's id is made of.
	await expect(popover(page).getByRole("group", { name: "Echo Lab" })).toHaveCount(1);
	await expect(popover(page).getByRole("group", { name: "None" })).toHaveCount(1);
	await expect(popover(page).getByRole("group", { name: "Other" })).toHaveCount(1);

	// Every level as listed; only the first of a repeated level is the one chosen, and a level named
	// `default` is a level like the others.
	let radios = levels(page).getByRole("radio");
	await expect(radios).toHaveText(["high", "off", "high", "default"]);
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(0);
	await radios.nth(2).click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Echo one, reasoning high");
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(1);
	await expect(radios.nth(0)).toHaveAttribute("aria-checked", "true");
	await radios.nth(3).click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Echo one, reasoning default");
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(1);
	await expect(radios.nth(3)).toHaveAttribute("aria-checked", "true");
	await expectAccessible(page);
	await page.keyboard.press("Escape");
	await ask(page, "default level", 1);
	expect(turnFor(asked, "default level")).toMatchObject({
		model: "echo/one",
		thinkingLevel: "default",
	});
	await client.detach();
});

test("shows each level exactly as reported, so levels that read alike stay two, and sends exactly the one chosen", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// Distinct strings a client may list side by side: Atomic's `xhigh` and a spelling in words, a
	// word and its capitalised copy, and a letter whose capital is two letters.
	let reported = ["xhigh", "extra high", "high", "High", "\u00df-fast", "SS-fast"];
	let { client, asked } = await attachClient(room, {
		models: {
			available: [{ id: "acme/odd", name: "Odd", thinkingLevels: reported }],
			default: { id: "acme/odd" },
		},
	});
	await expect(trigger(page)).toHaveAccessibleName("Model: Odd");
	await openPicker(page);

	// Every level is offered as written, in the order given, and no two are read or named alike.
	let radios = levels(page).getByRole("radio");
	await expect(radios).toHaveText(reported);
	for (let [position, label] of reported.entries()) {
		await expect(radios.nth(position)).toHaveAccessibleName(label);
	}
	expect(new Set(reported).size).toBe(reported.length);
	await expectAccessible(page);
	await shoot(page, "model-picker-levels-alike-desktop");
	await page.keyboard.press("Escape");

	// Each pick is the string that was listed: the trigger says it, one radio is checked, and the
	// next turn carries it.
	for (let [position, level] of reported.entries()) {
		await openPicker(page);
		await radios.nth(position).click();
		await expect(trigger(page)).toHaveAccessibleName(`Model: Odd, reasoning ${level}`);
		await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(1);
		await expect(radios.nth(position)).toHaveAttribute("aria-checked", "true");
		await page.keyboard.press("Escape");
		let word = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"][position]!;
		await ask(page, `level ${word}`, position + 1);
		// The client's own model, kept with the level, runs at exactly the level that was chosen.
		expect(turnFor(asked, `level ${word}`).thinkingLevel).toBe(level);
		expect(turnFor(asked, `level ${word}`).model).toBe("acme/odd");
	}

	// The last of them, `SS-fast`, is the one still chosen after a reload; `ß-fast` is not.
	await page.reload();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName("Model: Odd, reasoning SS-fast");
	await openPicker(page);
	await expect(radios.nth(5)).toHaveAttribute("aria-checked", "true");
	await expect(radios.nth(4)).toHaveAttribute("aria-checked", "false");
	await client.detach();
});

test("lists a level named Default as the level it is, by sight and by name, and sends it exactly", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, {
		models: {
			available: [
				{ id: "acme/plain", name: "Plain", thinkingLevels: ["low", "high"] },
				{
					id: "acme/odd",
					name: "Odd",
					thinkingLevels: ["Default", "default", "high", "High"],
				},
			],
			default: { id: "acme/plain", thinkingLevel: "low" },
		},
	});
	// The client's own model and level, named as they are, with nothing called Default.
	await expect(trigger(page)).toHaveAccessibleName("Model: Plain, reasoning low");
	await openPicker(page);
	await expect(levels(page).getByRole("radio")).toHaveText(["low", "high"]);
	await expect(level(page, "low")).toHaveAttribute("aria-checked", "true");
	await expect(popover(page).getByText("Default")).toHaveCount(0);
	// Odd lists no level called low, so it is chosen alone and no level is checked.
	await option(page, "Odd").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Odd");
	await openPicker(page);

	// Odd lists levels named Default and default, and high beside High: each is the string the
	// client reported, and no two share a name.
	let radios = levels(page).getByRole("radio");
	await expect(radios).toHaveText(["Default", "default", "high", "High"]);
	for (let name of ["Default", "default", "high", "High"]) {
		await expect(level(page, name)).toHaveCount(1);
	}
	await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(0);
	await expectAccessible(page);
	await shoot(page, "model-picker-level-named-default-desktop");
	await page.keyboard.press("Escape");

	// Each choice asks for exactly what its radio says.
	for (let [position, radio] of ["Default", "default", "High", "high"].entries()) {
		await openPicker(page);
		await level(page, radio).click();
		await expect(trigger(page)).toHaveAccessibleName(`Model: Odd, reasoning ${radio}`);
		await expect(levels(page).locator('[aria-checked="true"]')).toHaveCount(1);
		await expect(level(page, radio)).toHaveAttribute("aria-checked", "true");
		await page.keyboard.press("Escape");
		let word = ["one", "two", "three", "four"][position]!;
		await ask(page, `pick ${word}`, position + 1);
		let turn = turnFor(asked, `pick ${word}`);
		expect(turn.model).toBe("acme/odd");
		expect(turn.thinkingLevel).toBe(radio);
	}
	await client.detach();
});

test("lists and runs a catalog of any spelling as the client wrote it, skipping a model with no id, and keeps the client attached", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// Nothing says how a client spells a model or a level, or how long either is.
	let long = `lab/${"l".repeat(300)}`;
	let { client, asked } = await attachClient(room, {
		models: {
			available: [
				{
					id: long,
					name: "Long",
					provider: { id: "lab", name: "Lab" },
					description: "d".repeat(4_001),
					thinkingLevels: ["", "extra high", "\u4f4e", "constructor"],
				},
				// A model with no id cannot be named in a turn: it is skipped and nothing else is.
				{ id: "", name: "Blank", provider: { id: "lab" }, thinkingLevels: ["low"] },
				{ id: "lab/plain", name: "", provider: { id: "lab" }, description: "", thinkingLevels: [] },
			],
			default: { id: "lab/plain" },
		},
	});
	// An empty name reads as the id, and an empty list of levels as no reasoning control.
	await expect(trigger(page)).toHaveAccessibleName("Model: lab/plain");
	await openPicker(page);
	await expect(popover(page).getByRole("option")).toHaveText([
		/^Long\s*d+$/,
		/^lab\/plain$/,
	]);
	await expect(popover(page).getByRole("option", { name: /Blank/ })).toHaveCount(0);
	await expect(levels(page)).toHaveCount(0);
	await option(page, "Long").click();
	await openPicker(page);
	// An empty level is not one: it is not listed. Each level is as the client wrote it.
	await expect(levels(page).getByRole("radio")).toHaveText([
		"extra high",
		"\u4f4e",
		"constructor",
	]);
	await level(page, "constructor").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Long, reasoning constructor");
	await level(page, "extra high").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Long, reasoning extra high");
	await page.keyboard.press("Escape");
	await ask(page, "as spelled", 1);
	expect(turnFor(asked, "as spelled")).toMatchObject({ model: long, thinkingLevel: "extra high" });
	await client.detach();
});

test("lists every model of a catalog as large as two gateways' together, and searches it", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// 403 and 307 models: what Atomic offers a person with keys for OpenRouter and the Vercel gateway.
	let { client, asked } = await attachClient(room, {
		models: {
			available: Array.from({ length: 710 }, (_, index) => ({
				id: `${index < 403 ? "openrouter" : "gateway"}/model-${index}`,
				name: `Model ${index}`,
				provider: index < 403
					? { id: "openrouter", name: "OpenRouter" }
					: { id: "gateway", name: "AI Gateway" },
			})),
			default: { id: "openrouter/model-0" },
		},
	});
	await expect(trigger(page)).toHaveAccessibleName("Model: Model 0");
	await openPicker(page);
	await expect(popover(page).getByRole("option")).toHaveCount(710);
	await expect(popover(page).locator("[cmdk-group]")).toHaveCount(2);
	await search(page).fill("model 709");
	await expect(popover(page).getByRole("option")).toHaveCount(1);
	await search(page).press("Enter");
	await expect(trigger(page)).toHaveAccessibleName("Model: Model 709");
	await ask(page, "last of them", 1);
	expect(turnFor(asked, "last of them").model).toBe("gateway/model-709");
	await client.detach();
});

/** 112 models, each with six levels: what an agent with several gateways can report. */
const WIDE: CapabilityCatalog = {
	models: {
		available: Array.from({ length: 112 }, (_, index) => ({
			id: `gateway/model-${index}`,
			name: `Model ${index}`,
			provider: { id: `p${index % 4}`, name: `Provider ${index % 4}` },
			description: "Reasons at seven levels.",
			thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		})),
		default: { id: "gateway/model-0", thinkingLevel: "minimal" },
	},
};

/**
 * Whether a level is wholly in sight: inside the levels' scroll lane, the popover and the screen,
 * so nothing clips any of it.
 */
function inSight(radio: Locator) {
	return radio.evaluate(element => {
		let box = element.getBoundingClientRect();
		let lane = element.closest("[role='radiogroup']")!.getBoundingClientRect();
		let popup = element.closest("[data-slot='model-selector-content']")!.getBoundingClientRect();
		let screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
		return [lane, popup, screen].every(edge =>
			box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5 && box.top >= edge.top - 0.5
			&& box.bottom <= edge.bottom + 0.5
		);
	});
}

/**
 * The selector's own scrollbar along `axis`, drawn only while what it scrolls overflows: the model
 * list's down its side, the Thinking levels' under them.
 */
function scrollThumb(page: Page, axis: "x" | "y") {
	return popover(page).locator(
		`.model-scroll-track[data-axis="${axis}"]:not([data-idle]) > .model-scroll-thumb`,
	);
}

/**
 * Whether a scrollbar's thumb says what its scroller shows: its length is the share of the content
 * in view (or the thumb's floor), and its place along the lane is how far the scroller has moved.
 */
async function thumbFollows(thumb: Locator, scroller: Locator, axis: "x" | "y") {
	return await scroller.evaluate((view, [bar, axis]) => {
		let across = axis === "x";
		let thumb = bar as HTMLElement;
		let lane = thumb.parentElement!.getBoundingClientRect();
		let box = thumb.getBoundingClientRect();
		let length = across ? lane.width : lane.height;
		let size = across ? box.width : box.height;
		let at = across ? box.left - lane.left : box.top - lane.top;
		let shown = across ? view.clientWidth : view.clientHeight;
		let whole = across ? view.scrollWidth : view.scrollHeight;
		let offset = across ? view.scrollLeft : view.scrollTop;
		let floor = parseFloat(getComputedStyle(thumb)[across ? "minWidth" : "minHeight"]);
		let expected = Math.max(floor, length * shown / whole);
		let place = (length - size) * offset / (whole - shown);
		return whole > shown + 1 && size < length && Math.abs(size - expected) <= 1.5
			&& Math.abs(at - place) <= 1.5;
	}, [await thumb.elementHandle(), axis] as const);
}

/** A finger drawn across `target` from its centre by `dx` and `dy`, as the touch screen sends it. */
async function swipe(page: Page, target: Locator, dx: number, dy: number) {
	let box = (await target.boundingBox())!;
	let x = box.x + box.width / 2;
	let y = box.y + box.height / 2;
	let touch = await page.context().newCDPSession(page);
	await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	for (let step = 1; step <= 10; step++) {
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [{ x: x + dx * step / 10, y: y + dy * step / 10 }],
		});
	}
	await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await touch.detach();
}

for (
	let [screen, options] of [
		["a desktop", DESKTOP],
		["a short window", { viewport: { width: 1280, height: 400 }, deviceScaleFactor: 2 }],
		["a phone", PHONE],
		["a phone on its side", { ...PHONE, viewport: { width: 844, height: 390 } }],
	] as const
) {
	test(`scrolls a large catalog's models and every Thinking level into reach on ${screen}, inside the screen`, async ({ browser }) => {
		test.setTimeout(120_000);
		let touch = "hasTouch" in options;
		let room = await newRoom();
		let page = await open(browser, HANDLE, room, options);
		let { client } = await attachClient(room, WIDE);
		if (touch) {
			await page.getByRole("navigation", { name: "Workspace view" })
				.getByRole("button", { name: /^Chat/ }).tap();
			await expect.poll(async () => (await chat(page).boundingBox())?.x).toBe(0);
		}
		await expect(trigger(page)).toHaveAccessibleName("Model: Model 0, reasoning minimal");
		await (touch ? trigger(page).tap() : trigger(page).click());
		let menu = popover(page);
		await expect(menu).toBeVisible();
		await settled(menu);
		let list = menu.getByRole("listbox");
		let lane = levels(page);
		await expect(lane.getByRole("radio")).toHaveText([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		// The client's own level is the one checked while nobody chose.
		await expect(level(page, "minimal")).toHaveAttribute("aria-checked", "true");
		// Both overflow, so each draws its scrollbar with no pointer over it, its thumb as long as the
		// share in view and at the start.
		await expect(scrollThumb(page, "y")).toBeVisible();
		await expect(scrollThumb(page, "x")).toBeVisible();
		await expect.poll(() => thumbFollows(scrollThumb(page, "y"), list, "y")).toBe(true);
		await expect.poll(() => thumbFollows(scrollThumb(page, "x"), lane, "x")).toBe(true);
		await expectInsideViewport(scrollThumb(page, "x"));
		await expectInsideViewport(scrollThumb(page, "y"));
		// Each thumb stands out from the popover at 3:1 or more, as a control people need to see does.
		for (let axis of ["x", "y"] as const) {
			expect((await drawn(scrollThumb(page, axis))).step).toBeGreaterThanOrEqual(3);
		}
		// The popover, its search field and the Thinking row are on screen, however short it is.
		await expectInsideViewport(menu);
		await expectInsideViewport(search(page));
		await expectInsideViewport(lane);
		await expectNoHorizontalOverflow(page);
		await shoot(page, `model-picker-levels-${screen.replaceAll(" ", "-")}`);

		// The levels are wider than the popover: the last is out of sight until the lane is moved.
		expect(await inSight(level(page, "off"))).toBe(true);
		expect(await inSight(level(page, "max"))).toBe(false);
		let scrolled = (target: Locator, axis: "scrollLeft" | "scrollTop") =>
			target.evaluate((element, axis) => element[axis], axis);
		if (touch) {
			await swipe(page, lane, -200, 0);
			await expect.poll(() => scrolled(lane, "scrollLeft")).toBeGreaterThan(0);
			await expect.poll(() => inSight(level(page, "max"))).toBe(true);
			await swipe(page, list, 0, -150);
			await expect.poll(() => scrolled(list, "scrollTop")).toBeGreaterThan(0);
		} else {
			// A wheel turned over the row moves the lane sideways; over the list it moves the list.
			await lane.hover();
			await page.mouse.wheel(0, 200);
			await expect.poll(() => scrolled(lane, "scrollLeft")).toBeGreaterThan(0);
			await expect.poll(() => inSight(level(page, "max"))).toBe(true);
			await list.hover();
			await page.mouse.wheel(0, 300);
			await expect.poll(() => scrolled(list, "scrollTop")).toBeGreaterThan(0);
		}
		await expectInsideViewport(menu);
		// Each thumb has moved with what it scrolls.
		await expect.poll(() => thumbFollows(scrollThumb(page, "y"), list, "y")).toBe(true);
		await expect.poll(() => thumbFollows(scrollThumb(page, "x"), lane, "x")).toBe(true);
		if (!touch) {
			// A mouse drags either thumb, and what it scrolls follows.
			for (
				let [axis, target, edge] of [["y", list, "scrollTop"], ["x", lane, "scrollLeft"]] as const
			) {
				let before = await scrolled(target, edge);
				let box = (await scrollThumb(page, axis).boundingBox())!;
				await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
				await page.mouse.down();
				await page.mouse.move(
					box.x + box.width / 2 + (axis === "x" ? -40 : 0),
					box.y + box.height / 2 + (axis === "y" ? 60 : 0),
					{ steps: 4 },
				);
				await page.mouse.up();
				await expect.poll(() => scrolled(target, edge)).not.toBe(before);
				await expect.poll(() => thumbFollows(scrollThumb(page, axis), target, axis)).toBe(true);
			}
		}

		// From the keyboard (a tablet's too, whose tap does not focus): the arrows choose a level and
		// bring it into sight, and the list's End reaches its last model.
		await (touch ? level(page, "off").focus() : level(page, "off").click());
		await expect(level(page, "off")).toBeFocused();
		await expect.poll(() => scrolled(lane, "scrollLeft")).toBe(0);
		for (let name of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
			await page.keyboard.press("ArrowRight");
			await expect(level(page, name)).toHaveAttribute("aria-checked", "true");
			await expect.poll(() => inSight(level(page, name))).toBe(true);
		}
		await expect(level(page, "max")).toBeFocused();
		await expect(level(page, "max")).toHaveAttribute("aria-checked", "true");
		await expect.poll(() => inSight(level(page, "max"))).toBe(true);
		await expect(trigger(page)).toHaveAccessibleName("Model: Model 0, reasoning max");
		await search(page).focus();
		await page.keyboard.press("End");
		await expect(list.getByRole("option").last()).toHaveAttribute("aria-selected", "true");
		await expect.poll(() =>
			list.getByRole("option").last().evaluate(option => {
				let box = option.getBoundingClientRect();
				let edge = option.closest("[role='listbox']")!.getBoundingClientRect();
				return box.top >= edge.top - 0.5 && box.bottom <= edge.bottom + 0.5;
			})
		).toBe(true);
		await page.keyboard.press("Escape");
		await expect(menu).toHaveCount(0);

		// Opened again, the chosen level is already in sight.
		await (touch ? trigger(page).tap() : trigger(page).click());
		await expect(menu).toBeVisible();
		await settled(menu);
		await expect(level(page, "max")).toHaveAttribute("aria-checked", "true");
		await expect.poll(() => inSight(level(page, "max"))).toBe(true);
		await expectInsideViewport(menu);
		await shoot(page, `model-picker-level-chosen-${screen.replaceAll(" ", "-")}`);
		await expectAccessible(page);
		await client.detach();
	});
}

test("keeps the choice across a reload and shows it live in the person's other tab", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");

	await page.reload();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");

	// The person's other tab sees the document's choice too, live. (The machine's list is its
	// person's alone: a teammate is shown their own accounts' models, as the test after this says.)
	let elsewhere = await open(browser, HANDLE, room, DESKTOP);
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Large, reasoning high");
	await openPicker(elsewhere);
	await expect(option(elsewhere, "Large")).toHaveAttribute("aria-selected", "true");
	await expect(level(elsewhere, "high")).toHaveAttribute("aria-checked", "true");
	await elsewhere.keyboard.press("Escape");

	// A change there reaches this tab without a reload, and the next turn runs it.
	await openPicker(elsewhere);
	await option(elsewhere, "Deep").click();
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Deep, reasoning high");
	await expect(trigger(page)).toHaveAccessibleName("Model: Deep, reasoning high");
	await ask(page, "as the room chose", 1);
	expect(turnFor(asked, "as the room chose")).toMatchObject({
		model: "beta/deep",
		thinkingLevel: "high",
	});

	// Small, the client's default, chosen for everyone.
	await openPicker(page);
	await option(page, "Small").click();
	await openPicker(page);
	await expect(levels(page)).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Small");
	await client.detach();
});

test("shows a teammate the models of their own accounts, never the machine's list, and a choice from them is the document's for everyone", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	// A teammate whose own Copilot lists its models: their turns run on those, so it is those they
	// choose from.
	let teammate = await open(
		browser,
		`copilot-lister-${crypto.randomUUID().slice(0, 8)}`,
		room,
		DESKTOP,
	);
	await openPicker(teammate);
	await expect(option(teammate, "E2E Large")).toBeVisible();
	await expect(option(teammate, "E2E Own")).toBeVisible();
	for (let machines of ["Large", "Small", "Deep"]) {
		await expect(option(teammate, machines)).toHaveCount(0);
	}
	// What they choose is the document's: the machine's own person is told of it too, and, their
	// machine not offering it, that it isn't one of theirs.
	await option(teammate, "E2E Own").click();
	await expect(trigger(teammate)).toHaveAccessibleName(/^Model: E2E Own/);
	await expect(notice(page)).toContainText("E2E Own");
	await client.detach();
	await teammate.context().close();
});

test("keeps a model chosen while it was the default when the client's default moves", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	await openPicker(page);
	await option(page, "Small").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");

	// The client now runs Large when a turn names none, and still offers Small.
	client.report({ models: { available: [LARGE, SMALL, DEEP], default: { id: "acme/large" } } });
	await openPicker(page);
	await expect(option(page, "Large")).not.toContainText("Default");
	await expect(option(page, "Small")).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("Escape");
	// The document's choice stands, in a tab the person opens now too, with nothing said as lost.
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	let elsewhere = await open(browser, HANDLE, room, DESKTOP);
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Small");
	await expect(chat(page).getByText("no longer available")).toHaveCount(0);
	await ask(page, "after the default moved", 1);
	expect(turnFor(asked, "after the default moved").model).toBe("acme/small");
	await client.detach();
});

/** A catalog whose default model has levels, at a level of its own, as Atomic's clients report it. */
const LEVELLED: CapabilityCatalog = {
	models: { available: [LARGE, SMALL, DEEP], default: { id: "acme/large", thinkingLevel: "low" } },
};
/** The same models, the client's default moved to another model and level. */
const MOVED: CapabilityCatalog = {
	models: {
		available: [LARGE, SMALL, DEEP],
		default: { id: "beta/deep", thinkingLevel: "medium" },
	},
};

test("names the model and level that will run, and keeps both when a person changes only one of them and the client's default moves", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, LEVELLED);
	// Nobody has chosen: the pill names what the client runs, its model and its level.
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning low");
	await expect(trigger(page)).toHaveText(/^Large\s*low$/);
	await openPicker(page);
	await expect(popover(page).getByText("Default")).toHaveCount(0);
	await expect(levels(page).getByRole("radio")).toHaveText(["off", "low", "high", "xhigh"]);
	await expect(level(page, "low")).toHaveAttribute("aria-checked", "true");

	// A level alone is chosen: the model it was chosen for is kept with it.
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	client.report(MOVED);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await ask(page, "level alone", 1);
	expect(turnFor(asked, "level alone")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});
	await client.detach();

	// A model alone is chosen in another document: the level the pill named is kept with it.
	let other = await newRoom();
	let second = await open(browser, HANDLE, other, DESKTOP);
	let attached = await attachClient(other, LEVELLED);
	await expect(trigger(second)).toHaveAccessibleName("Model: Large, reasoning low");
	await openPicker(second);
	await option(second, "Deep").click();
	await expect(trigger(second)).toHaveAccessibleName("Model: Deep, reasoning low");
	attached.client.report(MOVED);
	await expect(trigger(second)).toHaveAccessibleName("Model: Deep, reasoning low");
	await ask(second, "model alone", 1);
	expect(turnFor(attached.asked, "model alone")).toMatchObject({
		model: "beta/deep",
		thinkingLevel: "low",
	});
	await attached.client.detach();
});

test("keeps each document's own model and level across switching documents, the client coming back, a new catalog, a restart and a reload", async ({ browser }) => {
	test.setTimeout(300_000);
	let first = await newRoom();
	let second = await newRoom();
	let page = await open(browser, HANDLE, first, DESKTOP);
	let clients = [await attachClient(first, LEVELLED), await attachClient(second, LEVELLED)];
	let titled = (room: string) =>
		page.getByRole("complementary", { name: "Projects", exact: true })
			.getByRole("link", { name: `Test ${room.slice(0, 8)}`, exact: true });
	let pick = async (model: string, effort: string) => {
		await openPicker(page);
		await option(page, model).click();
		await openPicker(page);
		await level(page, effort).click();
		await page.keyboard.press("Escape");
	};
	let FIRST = "Model: Large, reasoning high";
	let SECOND = "Model: Deep, reasoning medium";
	await pick("Large", "high");
	await expect(trigger(page)).toHaveAccessibleName(FIRST);

	// The other document, opened from the sidebar, has a choice of its own.
	await titled(second).click();
	await ready(page);
	await expect(page).toHaveURL(new RegExp(second.slice(0, 8)));
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning low");
	await pick("Deep", "medium");
	await expect(trigger(page)).toHaveAccessibleName(SECOND);
	await titled(first).click();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName(FIRST);
	await titled(second).click();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName(SECOND);
	await titled(first).click();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName(FIRST);

	// The client goes and comes back, then reports a catalog whose default has moved.
	await clients[0]!.client.detach();
	// The list is now the one from last time, marked as such, to this person alone.
	await expect(liveTrigger(page)).toHaveCount(0);
	await expect(keptTrigger(page)).toBeVisible();
	clients[0] = await attachClient(first, LEVELLED);
	await expect(trigger(page)).toHaveAccessibleName(FIRST);
	clients[0].client.report(MOVED);
	await expect(trigger(page)).toHaveAccessibleName(FIRST);
	await ask(page, "after the client came back", 1);
	expect(turnFor(clients[0].asked, "after the client came back")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});

	// The server restarts, as a deploy does; the page stays open and the clients attach again.
	for (let { client } of clients) await client.detach();
	await stopServer();
	await startServer();
	await ready(page);
	// The machine attaches once the open page has brought its sign-in back to the new process.
	let reattach = async (room: string) => {
		for (let attempt = 0;; attempt++) {
			try {
				return await attachClient(room, MOVED);
			} catch (error) {
				if (attempt === 50) throw error;
				await new Promise(resolve => setTimeout(resolve, 200));
			}
		}
	};
	clients = [await reattach(first), await reattach(second)];
	await expect(trigger(page)).toHaveAccessibleName(FIRST, { timeout: 30_000 });
	await page.reload();
	await ready(page);
	await expect(trigger(page)).toHaveAccessibleName(FIRST);
	// The person's other tab: the machine's list is theirs alone, so it is theirs that shows it.
	let elsewhere = await open(browser, HANDLE, second, DESKTOP);
	await expect(trigger(elsewhere)).toHaveAccessibleName(SECOND);
	await ask(elsewhere, "after the restart", 1);
	expect(turnFor(clients[1]!.asked, "after the restart")).toMatchObject({
		model: "beta/deep",
		thinkingLevel: "medium",
	});
	for (let { client } of clients) await client.detach();
});

test("falls back to the default with a notice when the chosen model has gone, and restores it when it returns", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(chat(page).getByText("no longer available")).toHaveCount(0);

	// The client no longer offers Large: what will run is the default, and the composer says so.
	client.report(WITHOUT_LARGE);
	// The chosen model keeps the display name the catalog reported.
	let gone = "Large is no longer available, so chopin used its default model.";
	await expect(trigger(page)).toHaveAccessibleName(`Model: Small, ${gone}`);
	// The tooltip stays short: the composer's notice already says why.
	await expect(trigger(page)).toHaveAttribute("title", "Model: Small");
	await expect(notice(page).filter({ hasText: gone })).toBeVisible();
	await shoot(chat(page), "model-picker-gone-desktop");
	await openPicker(page);
	await expect(option(page, "Large")).toHaveCount(0);
	await expect(option(page, "Small")).toHaveAttribute("aria-selected", "true");
	await expect(popover(page).getByRole("status").filter({ hasText: gone })).toBeVisible();
	await page.keyboard.press("Escape");

	// A turn runs the default, with neither the gone model nor its level, and Chat says so once.
	await ask(page, "while it is gone", 1);
	expect(turnFor(asked, "while it is gone").model).toBeUndefined();
	expect(turnFor(asked, "while it is gone").thinkingLevel).toBeUndefined();
	await ask(page, "and again", 2);
	await expect(chat(page).getByText(gone, { exact: true })).toHaveCount(1);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	let said = chat(page).locator("[data-entry-author='system'], li, div").filter({ hasText: gone });
	await expect(said.first()).toBeVisible();

	// The model returns: the stored choice is back in force.
	client.report(CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await ask(page, "restored", 3);
	expect(turnFor(asked, "restored")).toMatchObject({ model: "acme/large", thinkingLevel: "high" });

	// Choosing again replaces what was lost, and a level its model no longer lists falls back alone.
	client.report({
		models: {
			available: [{ ...LARGE, thinkingLevels: ["off", "low"] }, SMALL, DEEP],
			default: { id: "acme/small" },
		},
	});
	let reasoning =
		"high reasoning is no longer available for this model, so chopin used its default.";
	await expect(trigger(page)).toHaveAccessibleName(`Model: Large, ${reasoning}`);
	await ask(page, "level gone", 4);
	expect(turnFor(asked, "level gone")).toMatchObject({ model: "acme/large" });
	expect(turnFor(asked, "level gone").thinkingLevel).toBeUndefined();
	await client.detach();
});

test("says a saved choice has gone once a turn fell back for a client that offered the catalog and never reported it, and not before", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// The person's other tab: the machine's list is theirs alone, so it is theirs that shows it.
	let elsewhere = await open(browser, HANDLE, room, DESKTOP);
	let readerContext = await browser.newContext(DESKTOP);
	let reader = await readerContext.newPage();
	await authenticate(reader, `score-reader-${room.slice(0, 8)}`, ORIGIN);
	await reader.goto(`${ORIGIN}${roomPath(room)}`);
	await expect(content(reader)).toHaveAttribute("contenteditable", "false");
	let first = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Large, reasoning high");
	let gone = "Large is no longer available, so chopin used its default model.";

	// Nobody is attached: the choice is neither gone nor honored, and nothing says it has gone.
	await first.client.detach();
	// The list is now the one from last time, marked as such, to this person alone (in both their
	// tabs), and to nobody else.
	await expect(liveTrigger(page)).toHaveCount(0);
	await expect(keptTrigger(page)).toBeVisible();
	await expect(keptTrigger(elsewhere)).toBeVisible();
	await expect(trigger(reader)).toHaveCount(0);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);

	// A client that offers the catalog and has yet to report is the same: nothing is said yet.
	let silent = await attachClient(room, CATALOG, { silent: true });
	await expect(announced(page).filter({ hasText: NONE })).toHaveCount(0);
	await page.waitForTimeout(500);
	await expect(liveTrigger(page)).toHaveCount(0);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: gone })).toHaveCount(0);

	// A turn runs the client's default and Chat records why once, including after a reload.
	// The composer's duplicate notice goes; the reader has no composer notice either.
	await ask(page, "while it never reports", 1);
	expect(turnFor(silent.asked, "while it never reports").model).toBeUndefined();
	expect(turnFor(silent.asked, "while it never reports").thinkingLevel).toBeUndefined();
	await expect(chat(page).getByText(gone, { exact: true })).toHaveCount(1);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: gone })).toHaveCount(0);
	await expect(trigger(page)).toHaveCount(0);
	await expect(trigger(reader)).toHaveCount(0);
	await expect(notice(reader).filter({ hasText: "no longer available" })).toHaveCount(0);
	await shoot(chat(page), "model-picker-never-reported-desktop");
	await page.reload();
	await ready(page);
	await expect(chat(page).getByText(gone, { exact: true })).toHaveCount(1);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);

	// It reports at last: the picker returns with the choice, and the notice goes.
	silent.client.report(CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: gone })).toHaveCount(0);
	await ask(page, "once it reports", 2);
	expect(turnFor(silent.asked, "once it reports")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});

	// The next client that never reports starts over: what an earlier one fell back on is not said
	// of it before a turn has, and nothing is said once it has gone.
	await silent.client.detach();
	let later = await attachClient(room, CATALOG, { silent: true });
	await expect(announced(page).filter({ hasText: NONE })).toHaveCount(0);
	await page.waitForTimeout(500);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await ask(page, "while the next never reports", 3);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await later.client.detach();
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
});

test("keeps a saved choice's notice until Chat records the fallback when the client withdraws every model or an older client takes its place", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// The person's other tab: the machine's list is theirs alone, so it is theirs that shows it.
	let elsewhere = await open(browser, HANDLE, room, DESKTOP);
	let readerContext = await browser.newContext(DESKTOP);
	let reader = await readerContext.newPage();
	await authenticate(reader, `score-reader-${room.slice(0, 8)}`, ORIGIN);
	await reader.goto(`${ORIGIN}${roomPath(room)}`);
	await expect(content(reader)).toHaveAttribute("contenteditable", "false");
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(notice(page).filter({ hasText: "no longer available" })).toHaveCount(0);
	let gone = "Large is no longer available, so chopin used its default model.";

	// The client withdraws every model: the picker goes, and the saved choice's words stay, to
	// everyone who can write, before any turn. Somebody who can only read sees neither.
	client.report({ models: { available: [] } });
	await expect(trigger(page)).toHaveCount(0);
	await expect(trigger(elsewhere)).toHaveCount(0);
	await expect(notice(page).filter({ hasText: gone })).toBeVisible();
	await expect(notice(elsewhere).filter({ hasText: gone })).toBeVisible();
	await expect(trigger(reader)).toHaveCount(0);
	await expect(notice(reader).filter({ hasText: "no longer available" })).toHaveCount(0);
	await shoot(chat(page), "model-picker-withdrawn-desktop");

	// The default runs, Chat says so once, and the duplicate notice is gone even after a reload.
	await ask(page, "while it is withdrawn", 1);
	expect(turnFor(asked, "while it is withdrawn").model).toBeUndefined();
	expect(turnFor(asked, "while it is withdrawn").thinkingLevel).toBeUndefined();
	await expect(chat(page).getByText(gone, { exact: true })).toHaveCount(1);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await page.reload();
	await ready(page);
	await expect(chat(page).getByText(gone, { exact: true })).toHaveCount(1);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(trigger(page)).toHaveCount(0);

	// The client goes, and an older one that reports no models takes its place. Nothing is said while
	// nobody is attached: the choice is neither gone nor honored, and the machine's status speaks.
	await client.detach();
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	let older = await attachClient(room);
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: gone })).toHaveCount(0);
	await expect(trigger(page)).toHaveCount(0);
	await ask(page, "with an older client", 2);
	expect(turnFor(older.asked, "with an older client").model).toBeUndefined();
	expect(turnFor(older.asked, "with an older client").thinkingLevel).toBeUndefined();
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);

	// A client that offers the model again brings the picker and the choice back, as it was stored.
	await older.client.detach();
	let back = await attachClient(room, CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: gone })).toHaveCount(0);
	await ask(page, "restored", 3);
	expect(turnFor(back.asked, "restored")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});
	await back.client.detach();
});

test("says nothing of a model nobody chose when no model is offered, while a client is attached or not", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// An older client, from the start: no picker, and the default is not a choice to be told as gone.
	let older = await attachClient(room);
	await expect(trigger(page)).toHaveCount(0);
	await expect(notice(page)).toHaveCount(0);
	await ask(page, "with an older client", 1);
	expect(turnFor(older.asked, "with an older client").model).toBeUndefined();
	await expect(notice(page)).toHaveCount(0);
	await expect(chat(page).getByText("no longer available")).toHaveCount(0);
	await older.client.detach();

	// A client that offers models, then withdraws them, with nothing chosen.
	let { client } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	client.report({ models: { available: [] } });
	await expect(trigger(page)).toHaveCount(0);
	await expect(notice(page)).toHaveCount(0);
	client.report(CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Small");
	await expect(notice(page)).toHaveCount(0);
	await client.detach();
	// The list is now the one from last time, marked as such, to this person alone.
	await expect(liveTrigger(page)).toHaveCount(0);
	await expect(keptTrigger(page)).toBeVisible();
	await expect(notice(page).filter({ hasText: "no longer available" })).toHaveCount(0);
});

test("says the default ran when a turn cannot read the document's model choice, to everyone, until one can", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	// The person's other tab: the machine's list is theirs alone, so it is theirs that shows it.
	let elsewhere = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(trigger(elsewhere)).toHaveAccessibleName("Model: Large, reasoning high");

	// The server cannot read the stored choice: the turn runs the client's default, never silently.
	let unread = "This document's model choice couldn't be read, so chopin used its default model.";
	await choicesReadable(false);
	try {
		await ask(page, "while it cannot be read", 1);
		expect(turnFor(asked, "while it cannot be read").model).toBeUndefined();
		expect(turnFor(asked, "while it cannot be read").thinkingLevel).toBeUndefined();
		// Every composer says so in its notice, and Chat says it once on the turn.
		await expect(notice(page).filter({ hasText: unread })).toBeVisible();
		await expect(notice(elsewhere).filter({ hasText: unread })).toBeVisible();
		await expect(chat(page).getByText(unread, { exact: true })).toHaveCount(2);
		await shoot(chat(page), "model-picker-unreadable-desktop");
	} finally {
		await choicesReadable(true);
	}

	// A turn that can read it runs the stored choice again, and the notice goes with the cause.
	await ask(page, "once it can", 2);
	expect(turnFor(asked, "once it can")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});
	await expect(notice(page).filter({ hasText: unread })).toHaveCount(0);
	await expect(notice(elsewhere).filter({ hasText: unread })).toHaveCount(0);
	await expect(chat(page).getByText(unread, { exact: true })).toHaveCount(1);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await client.detach();
});

test("gives way to the room's connection banner and comes back with the connection, and stays beside the machine's own banner", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let { page, cut, restore } = await openCuttable(browser, HANDLE, room, DESKTOP);
	let { client } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await openPicker(page);
	await level(page, "high").click();
	await page.keyboard.press("Escape");
	let gone = "Large is no longer available, so chopin used its default model.";
	let unread = "This document's model choice couldn't be read, so chopin used its default model.";

	// The model has gone: its notice is drawn, and no banner is above it.
	client.report(WITHOUT_LARGE);
	await expect(notice(page).filter({ hasText: gone })).toBeVisible();
	await expect(connectionBanner(page)).toHaveCount(0);

	// The room's own connection is lost: its banner is the one thing said while it lasts, as it is
	// for the composer's other notices, and the picker is still there.
	await cut();
	await expect(connectionBanner(page)).toHaveAttribute("data-layer", "socket", {
		timeout: 20_000,
	});
	await expect(notice(page)).toHaveCount(0);
	await expect(trigger(page)).toBeVisible();

	// It is back: the banner says so and goes, and the notice returns, once.
	await restore();
	await expect(connectionBanner(page)).toHaveCount(0, { timeout: 30_000 });
	await expect(notice(page).filter({ hasText: gone })).toHaveCount(1);
	await expect(trigger(page)).toHaveAccessibleName(`Model: Small, ${gone}`);

	// The saved choice cannot be read: the turn runs the default, and the composer says so.
	client.report(CATALOG);
	await expect(trigger(page)).toHaveAccessibleName("Model: Large, reasoning high");
	await choicesReadable(false);
	try {
		await ask(page, "while it cannot be read", 1);
		await expect(notice(page).filter({ hasText: unread })).toBeVisible();

		// The machine goes. That is another cause, said to a screen reader and never drawn: the
		// notice stays, alone above the composer, and describes the draft.
		await client.detach();
		await expect(announced(page)).toHaveText(HELD);
		await expect(connectionBanner(page)).toHaveCount(0);
		await expect(notice(page).filter({ hasText: unread })).toBeVisible();
		let described = await chatInput(chat(page)).getAttribute("aria-describedby");
		expect(described).toContain((await notice(page).getAttribute("id"))!);
	} finally {
		await choicesReadable(true);
	}

	// A machine returns: the notice stays until a turn can read the choice.
	let again = await attachClient(room, CATALOG);
	await expect(connectionBanner(page)).toHaveCount(0);
	await expect(notice(page).filter({ hasText: unread })).toBeVisible();
	await ask(page, "once it can", 2);
	expect(turnFor(again.asked, "once it can")).toMatchObject({
		model: "acme/large",
		thinkingLevel: "high",
	});
	await expect(notice(page)).toHaveCount(0);
	await again.client.detach();
});

test("names the model on a phone trigger, opens a list as wide as the composer and chooses by touch", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, PHONE);
	// Ten times slower, so a read of the popover's geometry taken before its entrance ends is
	// wrong every time and not only when the machine is busy.
	let animations = await page.context().newCDPSession(page);
	await animations.send("Animation.enable");
	await animations.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
	let { client } = await attachClient(room, CATALOG);
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: /^Chat/ }).tap();
	// Chat slides in from the side; read it once it has settled.
	await expect.poll(async () => (await chat(page).boundingBox())?.x).toBe(0);
	let model = trigger(page);
	await expect(model).toBeVisible();
	await expect(model).toHaveAccessibleName("Model: Small");
	// The pill keeps the model's name, drawn as a 28px ghost pill with a 44px touch target.
	await expect(name(model)).toBeVisible();
	await expect(name(model)).toHaveText("Small");
	let box = (await model.boundingBox())!;
	expect(box.height).toBeCloseTo(28, 0);
	expect(await model.evaluate(element => getComputedStyle(element, "::after").height)).toBe("44px");
	await expectInsideViewport(model);
	await expectNoHorizontalOverflow(page);
	await shoot(page, "model-picker-closed-phone");

	await model.tap();
	await expect(popover(page)).toBeVisible();
	await settled(popover(page));
	await expectInsideViewport(popover(page));
	await expectNoHorizontalOverflow(page);
	await option(page, "Large").tap();
	await expect(popover(page)).toHaveCount(0);
	await expect(model).toHaveAccessibleName("Model: Large");
	await expect(name(model)).toHaveText("Large");
	await expect(name(model)).toBeVisible();

	await model.tap();
	await expect(levels(page).getByRole("radio")).toHaveCount(4);
	await settled(popover(page));
	await expectInsideViewport(levels(page));
	for (let radio of await levels(page).getByRole("radio").all()) {
		await expectInsideViewport(radio);
		// A level is drawn as the element draws it and reached through its 44px target.
		expect(await radio.evaluate(element => getComputedStyle(element, "::after").height)).toBe(
			"44px",
		);
	}
	await level(page, "xhigh").tap();
	await expect(model).toHaveAccessibleName("Model: Large, reasoning xhigh");
	await expect(popover(page)).toBeVisible();
	// The level is in the accessible name and the open list, and in lighter ink beside the name.
	await expect(name(model)).toBeVisible();
	await expect(model.locator("span").nth(1)).toHaveText("xhigh");
	await shoot(page, "model-picker-open-phone");
	await expectAccessible(page);
	await expectNoHorizontalOverflow(page);
	await client.detach();
});

test("keeps the model's name on a touch phone's trigger at every phone width, cutting a long one short", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await newRoom();
	let longName = "Acme Reasoning Ultra with an Extremely Long Name 2.5 Preview";
	let attached: Awaited<ReturnType<typeof attachClient>> | undefined;
	for (let width of [320, 360, 390, 430]) {
		let page = await open(browser, HANDLE, room, {
			...PHONE,
			viewport: { width, height: 844 },
		});
		// The Planner's owner is somebody signed in, so the client attaches once the first page is.
		attached ??= await attachClient(room, {
			models: {
				available: [
					{ id: "acme/small", name: "Small", description: "Fast for short questions." },
					{ id: "acme/long", name: longName, thinkingLevels: ["low", "high"] },
				],
				default: { id: "acme/small" },
			},
		});
		await page.getByRole("navigation", { name: "Workspace view" })
			.getByRole("button", { name: /^Chat/ }).tap();
		await expect.poll(async () => (await chat(page).boundingBox())?.x).toBe(0);
		let model = trigger(page);
		let label = name(model);
		let words = async () =>
			label.evaluate(element => ({
				clipped: element.scrollWidth > element.clientWidth,
				ellipsis: getComputedStyle(element).textOverflow,
			}));
		// The toolbar rests as one row under the draft and every control in it stays inside the phone,
		// apart from the others, with the longest name given way to an ellipsis.
		let row = async () => {
			let mention = chat(page).getByRole("button", { name: "Mention docs" });
			let mode = chat(page).getByRole("button", { name: "Ask chopin", exact: true });
			let send = chat(page).getByRole("button", { name: "Send message" });
			let controls = [mention, mode, model, send];
			let boxes = await Promise.all(controls.map(async control => (await control.boundingBox())!));
			for (let control of controls) await expectInsideViewport(control);
			for (let index = 1; index < boxes.length; index++) {
				let before = boxes[index - 1]!;
				expect(before.x + before.width, `control ${index} at ${width}px`)
					.toBeLessThanOrEqual(boxes[index]!.x + 1);
				expect(Math.abs(before.y + before.height / 2 - boxes[index]!.y - boxes[index]!.height / 2))
					.toBeLessThanOrEqual(2);
			}
			// The draft keeps its own row above them, as wide as the box.
			expect((await chatInput(chat(page)).boundingBox())!.width, `draft at ${width}px`)
				.toBeGreaterThanOrEqual(width - 60);
			expect(boxes[2]!.height).toBeCloseTo(28, 0);
			await expectNoHorizontalOverflow(page);
		};

		await expect(model).toHaveAccessibleName("Model: Small");
		await expect(label).toBeVisible();
		await expect(label).toHaveText("Small");
		// A short name shows whole.
		expect(await words()).toMatchObject({ clipped: false });
		await row();

		// A long one is cut short with an ellipsis, in the same row, and keeps its words in the name.
		await model.tap();
		await expect(popover(page)).toBeVisible();
		await option(page, "Acme Reasoning").tap();
		await expect(popover(page)).toHaveCount(0);
		await expect(model).toHaveAccessibleName(`Model: ${longName}`);
		await expect(label).toBeVisible();
		await expect(label).toHaveText(longName);
		expect(await words()).toEqual({ clipped: true, ellipsis: "ellipsis" });
		await row();
		await shoot(page, `model-picker-long-name-phone-${width}`);

		// Choosing a level keeps the name and the layout, and Small comes back as it was.
		await model.tap();
		await level(page, "high").tap();
		// Touch has no Escape: the trigger that opened the list closes it.
		await model.tap();
		await expect(popover(page)).toHaveCount(0);
		await expect(model).toHaveAccessibleName(`Model: ${longName}, reasoning high`);
		await row();
		await model.tap();
		await option(page, "Small").tap();
		await expect(model).toHaveAccessibleName("Model: Small");
		await expect(label).toHaveText("Small");
		expect(await words()).toMatchObject({ clipped: false });
		await row();
		await page.context().close();
	}
	await attached?.client.detach();
});

test("refuses a choice the catalog does not offer, whatever the browser sends, and keeps the shared one", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await newRoom();
	let page = await open(browser, HANDLE, room, DESKTOP);
	let { client, asked } = await attachClient(room, CATALOG);
	await expect(trigger(page)).toBeVisible();
	await openPicker(page);
	await option(page, "Large").click();
	await expect(trigger(page)).toHaveAccessibleName("Model: Large");

	// A custom client of the same session speaks the wire directly, as the page does.
	let answers = await page.evaluate(async channel => {
		let socket = new WebSocket(`${location.origin.replace("http", "ws")}/ws?channel=${channel}`);
		await new Promise(resolve => socket.addEventListener("open", resolve, { once: true }));
		let replies: Array<{ kind: string; message?: string; choice?: unknown }> = [];
		socket.addEventListener("message", event => {
			let frame = JSON.parse(event.data);
			if (frame.rid?.startsWith("probe-")) replies.push(frame);
		});
		let ask = (rid: string, fields: object) =>
			socket.send(JSON.stringify({ kind: "chat:model", ts: 0, rid, ...fields }));
		ask("probe-1", { model: "evil/not-offered" });
		ask("probe-2", { model: "acme/large", thinkingLevel: "xhigh-plus" });
		ask("probe-3", { model: 7 });
		ask("probe-4", { model: "x".repeat(300) });
		// An empty model or level is in no catalog, so it is refused like any other the catalog lacks.
		ask("probe-5", { model: "" });
		ask("probe-6", { model: "acme/large", thinkingLevel: "" });
		for (let waited = 0; replies.length < 6 && waited < 8_000; waited += 50) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		socket.close();
		return replies;
	}, room);
	expect(answers.map(answer => answer.kind)).toEqual([
		"session:error",
		"session:error",
		"session:error",
		"session:error",
		"session:error",
		"session:error",
	]);
	expect(answers.map(answer => answer.message)).toEqual([
		"That model isn't available.",
		"That model doesn't offer that level of reasoning.",
		"That is not a model choice.",
		// Any string is a choice; only the catalog refuses one it does not list, however long.
		"That model isn't available.",
		"That model isn't available.",
		"That model doesn't offer that level of reasoning.",
	]);
	// Nobody in the room sees any of it, and the next turn still runs the chosen model.
	await expect(trigger(page)).toHaveAccessibleName("Model: Large");
	await ask(page, "after the probes", 1);
	expect(turnFor(asked, "after the probes")).toMatchObject({ model: "acme/large" });
	expect(turnFor(asked, "after the probes").thinkingLevel).toBeUndefined();
	await client.detach();
});
