/**
 * The machine button left of a document's Build plan starts the document's Planner on the machine
 * chosen under `HARNESS=remote`.
 * `HARNESS=remote` needs its own server, so this file starts one against a database of its own.
 */
import { MICROVMS } from "../apps/server/src/testing/microvms";
import { spawn } from "node:child_process";
import AxeBuilder from "@axe-core/playwright";
import { mkdir } from "node:fs/promises";

import { SQL } from "bun";

import { connectAgent } from "../packages/agent-link/src/client";
import type { AgentHandlers } from "../packages/agent-link/src/client";
import {
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SERVICE_HEADER,
	CONNECTOR_VERSION_HEADER,
} from "../packages/protocol/connector";
import { CONNECTOR_PROTOCOL } from "../apps/connector/src/version";
import { startFailureSaid } from "../packages/protocol/planner-start";
import { chatInput, fillChat } from "./chat-input";
import {
	announced,
	connectingDots,
	expectConnectingStill,
	expectConnectingWave,
	expectHealthy,
	expectNoMachineWords,
	expectPlannerAttached,
	expectSaidOnce,
	expectSteadyLayout,
	expectTold,
	heard,
	listenForAnnouncements,
	machineButton,
	NONE,
	strip,
} from "./planner-status";
import { createChannel, registerTestDatabase, seedChannel } from "./database";
import { authenticate, content, expect, ready, roomPath, test } from "./room";
import { GITHUB_APP_ENV } from "./github-app";
import { e2eDatabaseName, e2ePort } from "./ports";
import { RELEASE } from "./release";
import { HOST, ROOT } from "./servers";

import { expectInsideViewport, expectNoHorizontalOverflow } from "./responsive";

import type { Browser, Page } from "@playwright/test";
import type { CapabilityCatalog } from "../packages/agent-link/src/protocol";

const PORT = e2ePort(8794);
const ORIGIN = `http://${HOST}:${PORT}`;
const DATABASE = e2eDatabaseName("chopin_planner_picker");
const DESKTOP = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
const PHONE = {
	hasTouch: true,
	isMobile: true,
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 3,
};
/** Set to a directory to keep the screenshots a pull request shows. */
const SHOTS = process.env.CHOPIN_SHOTS;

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
	// A teammate's work reads GitHub with the App, never with the machine owner's grant.
	...GITHUB_APP_ENV,
	GITHUB_ALLOWED_USERS: "",
	GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
	SESSION_ENCRYPTION_KEY: process.env.SESSION_ENCRYPTION_KEY!,
};

let processes: ReturnType<typeof spawn>[] = [];

// One disposable database and application port for the file.
test.describe.configure({ mode: "default" });

/** The database of the server `remoteServer` started last. */
let serverDatabase = "";

async function remoteServer() {
	let database = await freshDatabase();
	serverDatabase = database;
	let migrated = Bun.spawn(["bun", "apps/server/src/storage/migrate.ts"], {
		cwd: ROOT,
		env: { ...process.env, ...ENV, DATABASE_URL: database },
		stdout: "ignore",
		stderr: "pipe",
	});
	if (await migrated.exited !== 0) {
		throw new Error(
			`migration failed: ${(await new Response(migrated.stderr).text()).slice(-800)}`,
		);
	}
	let child = spawn(process.execPath, ["--preload", "./e2e/github.ts", "apps/server/src/main.ts"], {
		cwd: ROOT,
		detached: true,
		env: {
			...process.env,
			...ENV,
			DATABASE_URL: database,
			AGENT: "on",
			HARNESS: "remote",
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
			if ((await fetch(`${ORIGIN}/api/session`)).ok) break;
		} catch { /* Not bound yet. */ }
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	registerTestDatabase(PORT, database);
	let room = crypto.randomUUID();
	await createChannel(PORT, room);
	return room;
}

test.afterEach(async () => {
	for (let child of processes.splice(0)) {
		if (child.exitCode !== null || child.pid === undefined) continue;
		let exit = new Promise<void>(resolve => child.once("close", () => resolve()));
		process.kill(-child.pid, "SIGTERM");
		await exit;
	}
});

/**
 * Makes the next link this process opens drop the first `capabilities` frame it sends, so the
 * client offers its models and reports none until its own `report`. The link is made synchronously
 * by `connectAgent`, so the global is put back before anything else can open a socket.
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
 * Pair a machine for the person signed in on `page` with a pairing key and connect a checkout of
 * octo-org/score, as `chopin connect` does; with `planner`, as `--planner-command` does, with
 * `service`, as the background service on a server does, and with `bare`, with no checkout, as a
 * machine that clones what it needs connects.
 */
async function machine(
	page: Page,
	label: string,
	planner: boolean,
	{ service = false, bare = false, version = RELEASE }: {
		service?: boolean;
		bare?: boolean;
		/** The chopin release it says it runs. */
		version?: string;
	} = {},
) {
	let back = page.url();
	await page.goto(`${ORIGIN}/auth/github/connector?key`);
	await expect(page).toHaveURL(/\/machines\?server$/);
	let minted = await (await page.request.post(`${ORIGIN}/api/connector/pairing-keys`, {
		data: {},
		headers: { origin: ORIGIN },
	})).json() as { key: string };
	let checkout = { repository: "octo-org/score", commit: "a".repeat(40), label };
	let post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
		fetch(new URL(path, ORIGIN), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL),
				...MICROVMS,
				[CONNECTOR_VERSION_HEADER]: version,
				...extra,
			},
			body: JSON.stringify(body),
		});
	let paired = await (await post("/api/connector/pairings", {
		...bare ? { label } : checkout,
		key: minted.key,
	})).json() as { token: string };
	let opened = await post(
		"/api/connector/connections",
		bare ? { label, checkouts: [] } : checkout,
		{
			[CONNECTOR_PLATFORM_HEADER]: "linux x64",
			...(planner ? { [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" } : {}),
			...(service ? { [CONNECTOR_SERVICE_HEADER]: "1" } : {}),
			authorization: `Bearer ${paired.token}`,
		},
	);
	expect(opened.status, await opened.clone().text()).toBe(200);
	let { token } = await opened.json() as { token: string };
	await page.goto(back);
	return {
		/** The Planner backend Chopin asked the connector to start: a credential, then the link. */
		/**
		 * The Planner backend Chopin asked the connector to start: a credential, then the link. With
		 * `offer`, it offers the models in `capabilities`, and with `silent` it holds them back until
		 * its own `report`, as a backend that attaches before it has read them.
		 */
		backend: async (
			document: string,
			handlers: AgentHandlers = { turn() {} },
			offer?: { capabilities: CapabilityCatalog; silent?: boolean },
		) => {
			let issued = await post("/api/connector/planner", { document }, {
				authorization: `Bearer ${paired.token}`,
			});
			expect(issued.status, await issued.clone().text()).toBe(200);
			let { token: credential } = await issued.json() as { token: string };
			let restore = offer?.silent ? dropFirstReport() : undefined;
			let connecting = connectAgent({
				url: ORIGIN,
				token: credential,
				document,
				handlers,
				...(offer ? { capabilities: offer.capabilities } : {}),
			});
			restore?.();
			return connecting;
		},
		/**
		 * One launch of the Planner backend as a connector that cannot say why a backend exited
		 * makes it: a credential for the document, and then nothing ever attaches.
		 */
		launch: async (document: string) => {
			let issued = await post("/api/connector/planner", { document }, {
				authorization: `Bearer ${paired.token}`,
			});
			expect(issued.status, await issued.clone().text()).toBe(200);
		},
		/**
		 * The connector's Planner poll, naming the Planners it runs; Chopin answers with the ones
		 * it should run once they differ.
		 */
		poll: async (planners: string[]) => {
			let answer = await (await post("/connector/mcp", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: { planners } },
			}, { authorization: `Bearer ${token}` })).json() as {
				result: { content: Array<{ text: string }> };
			};
			return JSON.parse(answer.result.content[0]!.text);
		},
		/** The connector's wait for work: the build Chopin queued on this machine, if any. */
		work: async () => {
			let answer = await (await post("/connector/mcp", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "wait_for_work", arguments: {} },
			}, { authorization: `Bearer ${token}` })).json() as {
				result: { content: Array<{ text: string }> };
			};
			return JSON.parse(answer.result.content[0]!.text);
		},
		/** What the connector tells Chopin when its Planner backend keeps exiting before it attaches. */
		reportFailure: (body: unknown) =>
			post("/api/connector/planner/failure", body, { authorization: `Bearer ${paired.token}` }),
		/** Ctrl-C in chopin connect. */
		disconnect: () =>
			post("/connector/mcp", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "disconnect_workspace", arguments: {} },
			}, { authorization: `Bearer ${token}` }),
	};
}

async function open(
	browser: Browser,
	handle: string,
	room: string,
	options: object,
	{ listen = false }: { listen?: boolean } = {},
) {
	let context = await browser.newContext(options);
	let page = await context.newPage();
	await authenticate(page, handle, ORIGIN);
	// With `listen`, what the page's live region is told is recorded from its first load.
	if (listen) await listenForAnnouncements(page);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	return page;
}

/** Someone who can only read the document, opened once its text is on the page. */
async function openReader(browser: Browser, room: string) {
	let context = await browser.newContext(DESKTOP);
	let page = await context.newPage();
	await authenticate(page, `score-reader-${room.slice(0, 8)}`, ORIGIN);
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await expect(content(page)).toHaveAttribute("contenteditable", "false");
	return page;
}

async function shoot(page: Page, name: string, target?: ReturnType<Page["locator"]>) {
	if (!SHOTS) return;
	await mkdir(SHOTS, { recursive: true });
	await new Promise(resolve => setTimeout(resolve, 400));
	await (target ?? page).screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Open the machine button's menu, left of Build plan. */
async function runOn(page: Page) {
	await page.getByRole("button", { name: /^Runs on/ }).click();
	let menu = page.getByRole("menu", { name: "Runs on", exact: true });
	await expect(menu.getByRole("menuitemradio").first()).toBeVisible();
	return menu;
}

test("the machine button starts the document's Planner on the machine chosen", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	let studio = await machine(page, "studio", true);
	await machine(page, "desk", false);
	await page.reload();
	await ready(page);

	// One list chooses where the document's work and Planner run: a machine without a Planner
	// command can still be chosen for builds, so it is offered too.
	let menu = await runOn(page);
	// Nobody chose: the row Automatic uses is checked.
	await expect(menu.getByRole("menuitemradio", { checked: true })).toHaveCount(1);
	await expect(menu.getByRole("menuitemradio", { name: /^desk/ })).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await expect(menu.getByRole("menuitemradio", { name: /^studio/ })).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await shoot(page, "planner-machine");

	// Choosing studio asks its connector to start the Planner, which then attaches.
	await menu.getByRole("menuitemradio", { name: /^studio/ }).click();
	await expect(menu).toBeHidden();
	expect(await studio.poll([])).toEqual({
		kind: "planners",
		planners: [{ id: room, url: expect.stringContaining(ORIGIN) }],
	});
	let link = await studio.backend(room);
	menu = await runOn(page);
	await expect(menu.getByRole("menuitemradio", { name: /^studio/ }))
		.toHaveAttribute("aria-checked", "true");
	await page.keyboard.press("Escape");

	// studio goes offline: its row stays chosen but can't be chosen again.
	await studio.disconnect();
	await page.reload();
	await ready(page);
	menu = await runOn(page);
	let offline = menu.getByRole("menuitemradio", { name: /^studio/ });
	await expect(offline).toHaveAttribute("aria-disabled", "true");
	await expect(offline).toContainText("Offline");
	await link.detach().catch(() => {});
});

test("on a phone, the machine button's sheet starts the Planner on the machine chosen", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, PHONE);
	let studio = await machine(page, "studio", true);
	await machine(page, "desk", false);
	await page.reload();
	await ready(page);
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
	await page.locator(".phone-top-bar").getByRole("button", { name: /^Runs on/ }).tap();
	let sheet = page.getByRole("dialog", { name: "Runs on", exact: true });
	await expect(sheet.getByRole("menuitemradio", { name: /^desk/ })).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await shoot(page, "planner-phone-sheet");
	await sheet.getByRole("menuitemradio", { name: /^studio/ }).tap();
	await expect(sheet).toBeHidden();
	expect((await studio.poll([])).planners).toHaveLength(1);
	let link = await studio.backend(room);
	await link.detach();
});

test("a machine that cannot reply leaves its button with no dot and says no machine is connected, never the machine's green", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	// desk is connected for the repository but has no Planner command, so nothing can reply.
	await machine(page, "desk", false);
	await page.reload();
	await ready(page);
	let menu = await runOn(page);
	await menu.getByRole("menuitemradio", { name: /^desk/ }).click();
	await expect(menu).toBeHidden();

	// The button tells it, in its name, and nothing is drawn in Chat. The button already says no
	// machine is there, so the live region does not say it again.
	let status = machineButton(page);
	await expect(status).toHaveAccessibleName(`Runs on desk. ${NONE}`);
	await expect(status).toHaveAttribute("data-planner", "none");
	await expect(strip(page)).toHaveCount(0);
	// The same bare icon as a button with no machine: no dot, so no green beside the words.
	await expect(status.locator(".machine-glyph-dot")).toHaveCount(0);
	await expect(status.locator("[data-state]")).toHaveCount(0);
	await expect(announced(page)).toHaveText("");
	await shoot(page, "planner-none-button-desktop");

	// Its menu says it in one sentence, with no steps (Add machine is already there), while each
	// machine's own row still tells that machine's state.
	menu = await runOn(page);
	await expect(menu.getByRole("group", { name: "Connection", exact: true })).toHaveText(NONE);
	await expect(menu.getByRole("menuitemradio", { name: /^desk/ })).toContainText("Connected");
	await page.keyboard.press("Escape");

	// On a phone the button in the top bar is the same bare icon, and Chat draws nothing.
	let handset = await open(browser, "mona", room, PHONE);
	await handset.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
	let phoneButton = handset.locator(".phone-top-bar").getByRole("button", { name: /^Runs on/ });
	await expect(phoneButton).toHaveAccessibleName(`Runs on desk. ${NONE}`);
	await expect(strip(handset)).toHaveCount(0);
	await expect(phoneButton.locator(".machine-glyph-dot")).toHaveCount(0);
	await shoot(handset, "planner-none-button-phone");
});

/** `handle` created the document, as if they had made it in Chopin. */
async function createdBy(room: string, handle: string) {
	let database = new SQL(serverDatabase);
	try {
		await database`
			UPDATE channels SET created_by = (SELECT id FROM users WHERE login = ${handle})
			WHERE id = ${room}
		`;
	} finally {
		await database.close();
	}
}

/** Star one of the signed-in person's machines, by name, as their favorite. */
async function favor(page: Page, room: string, label: string) {
	let choice = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`)).json() as {
		machines: Array<{ id: string; label: string }>;
	};
	let id = choice.machines.find(machine => machine.label === label)!.id;
	let response = await page.request.post(`${ORIGIN}/api/connector/machines/${id}/favorite`, {
		data: { favorite: true },
		headers: { origin: ORIGIN },
	});
	expect(response.status()).toBe(200);
}

test("a document on Default machine runs its Planner on its creator's favorite machine, and moves it when that one disconnects", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await favor(page, room, "studio");
	let desk = await machine(page, "desk", true);
	await page.reload();
	await ready(page);

	// Nobody chose a machine: the favorite is asked to start the Planner, and its button says so,
	// in its name and its connecting dots; Chat draws nothing of it.
	let status = machineButton(page);
	await expectTold(page, "Connecting to studio");
	await expect(status).toHaveAttribute("data-planner", "starting");
	await shoot(page, "planner-starting-desktop");
	expect(await studio.poll([])).toEqual({
		kind: "planners",
		planners: [{ id: room, url: expect.stringContaining(ORIGIN) }],
	});
	let first = await studio.backend(room);
	// Attached, it is nothing to tell: the button is the machine's alone, with its own dot.
	await expectHealthy(status);
	await expect(status.locator(".machine-glyph-dot")).toHaveAttribute("data-state", "connected");
	await expect(page.locator(".chat-composer").getByRole("button", { name: /^Runs on/ }))
		.toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Runs on/ })).toHaveAccessibleName(
		"Runs on studio",
	);
	await expect((await runOn(page)).getByRole("menuitemradio", { checked: true }))
		.toContainText("studio");
	await page.keyboard.press("Escape");
	await shoot(page, "default-planner-attached", page.locator(".chat-composer"));

	// The favorite disconnects: the Planner moves to the other machine without anyone choosing it.
	await studio.disconnect();
	await expectTold(page, "Connecting to desk");
	await expect(status).toHaveAccessibleName("Runs on desk. Connecting to desk");
	expect(await desk.poll([])).toEqual({
		kind: "planners",
		planners: [{ id: room, url: expect.stringContaining(ORIGIN) }],
	});
	let second = await desk.backend(room);
	await expectHealthy(status);
	await expect(page.getByRole("button", { name: /^Runs on/ })).toHaveAccessibleName(
		"Runs on desk",
	);
	await expect((await runOn(page)).getByRole("menuitemradio", { checked: true }))
		.toContainText("desk");
	await page.keyboard.press("Escape");
	await first.detach().catch(() => {});
	await second.detach();
});

test("creating a document asks its creator's machine to start its Planner at once, before the page has opened it", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	let studio = await machine(page, "studio", true);

	// New document, as the sidebar's button creates it. Its creator is about to open it, so their
	// machine is told now rather than once the page has loaded and joined the document; the page
	// here never opens it at all.
	let created = await page.request.post(`${ORIGIN}/api/repositories/octo-org/score/channels`, {
		data: {},
		headers: { origin: ORIGIN },
	});
	expect(created.status()).toBe(201);
	let { channel } = await created.json() as { channel: { id: string; slug: string } };
	let answer = await studio.poll([]) as { planners?: Array<{ id: string; url: string }> };
	expect(answer.planners).toContainEqual({
		id: channel.id,
		url: expect.stringContaining(`/documents/octo-org/score/${channel.slug}`),
	});
});

test("connecting to a machine is the calm dots on the machine button, still under reduced motion, told in words and never drawn in Chat", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP, { listen: true });
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);

	// The button tells it, in its name and in its badge, and the live region says it once; Chat
	// draws nothing of it.
	let button = machineButton(page);
	await expect(button).toHaveAttribute("data-planner", "starting");
	await expect(button).toHaveAccessibleName("Runs on studio. Connecting to studio");
	await expect(announced(page)).toHaveText(/^Connecting to (studio|@mona's machine)$/);
	await expect(strip(page)).toHaveCount(0);
	await expect(connectingDots(page.locator(".workspace-chat-panel"))).toHaveCount(0);
	let badge = connectingDots(button.locator('.machine-glyph-dot[data-planner="starting"]'));
	await expect(badge).toHaveCount(1);
	await expect(badge).toHaveAttribute("aria-hidden", "true");
	await expectConnectingWave(badge);
	await expectSteadyLayout([button, badge]);
	await shoot(page, "connecting-button-desktop");

	// Reduced motion holds the dots still and says the same.
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expectConnectingStill(badge);
	await expect(button).toHaveAccessibleName("Runs on studio. Connecting to studio");
});

test("@chopin in a document on Default machine waits for the Planner its machine is starting", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	await expectTold(page, "Connecting to studio");

	// Sent before the Planner attaches, the message waits for it rather than being refused.
	let input = chatInput(page);
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	expect((await studio.poll([])).planners).toHaveLength(1);
	let link = await studio.backend(room);
	await expectHealthy(machineButton(page));
	await expect(page.getByText("outline the plan").first()).toBeVisible();
	await expect(page.getByText(/Connect a machine to get a reply|No machine is connected/))
		.toHaveCount(0);
	await link.detach();
});

/** The document's machine state, as the page reads it, with `change` applied while `active.on`. */
async function reading(
	page: Page,
	room: string,
	change: (state: Record<string, unknown>) => Record<string, unknown>,
) {
	let active = { on: true, served: 0 };
	let held: Promise<void> | undefined;
	let url = `${ORIGIN}/api/documents/${room}/machine`;
	await page.route(url, async route => {
		if (route.request().method() !== "GET") return route.fallback();
		let response = await route.fetch();
		let state = await response.json() as Record<string, unknown>;
		active.served++;
		await held;
		await route.fulfill({ response, json: active.on ? change(state) : state });
	});
	return {
		active,
		/** Reads started from now on are answered only when the returned function is called. */
		hold: () => {
			let gate = Promise.withResolvers<void>();
			held = gate.promise;
			return () => {
				held = undefined;
				gate.resolve();
			};
		},
		/** Stops answering, so a read after the server has gone is the page's own. */
		end: () => page.unroute(url),
		/** Asks again, as the page does when it is focused, and waits until that has been drawn. */
		refresh: async () => {
			let before = active.served;
			await page.evaluate(() => window.dispatchEvent(new Event("focus")));
			await expect.poll(() => active.served).toBeGreaterThan(before);
			await page.evaluate(() =>
				new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
			);
		},
	};
}

const SHAPES = [["desktop", DESKTOP], ["phone", PHONE]] as const;

/** Where Chat is: beside the document, or its own tab on a phone. */
async function chatTab(page: Page, phone: boolean) {
	if (!phone) return;
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
}

for (let [shape, options] of SHAPES) {
	test(`the Planner's status names the document's own machine or says nothing, and never another person's machine, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let owner = await open(browser, "casey", room, DESKTOP);
		await machine(owner, "Build box", true, { service: true });
		await share(owner, "Build box");
		let page = await open(browser, "mona", room, options, { listen: true });
		await createdBy(room, "mona");
		let studio = await machine(page, "studio", true);
		await favor(page, room, "studio");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		await expectTold(page, "Connecting to studio");
		await expect(button).toHaveAccessibleName("Runs on studio. Connecting to studio");
		expect((await studio.poll([])).planners).toHaveLength(1);

		// As a reconnect reads the machines before its own is back: the list names a teammate's shared
		// machine for the Planner, and the document runs on none yet.
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let theirs = list.machines.find(value => value.label === "Build box")!.id;
		let reread = await reading(page, room, state => ({
			...state,
			choice: null,
			automatic: null,
			planner: { state: "starting", login: "casey", machine: theirs },
		}));
		await reread.refresh();
		// Nothing names Build box, and nothing names mona's own login for her own machine: the status
		// waits until the document's own machine is known.
		await expect(button).toHaveAccessibleName("Runs on: no machine connected");
		await expect(announced(page)).toHaveText("");
		await expect(strip(page)).toHaveCount(0);
		expect(await heard(page)).not.toContainEqual(expect.stringContaining("Build box"));
		await shoot(page, `planner-names-no-machine-${shape}`);

		// The list catches up, and the status is the document's own machine's.
		reread.active.on = false;
		await reread.refresh();
		await expect(button).toHaveAccessibleName("Runs on studio. Connecting to studio");
		await expect(strip(page)).toHaveCount(0);
		// It was said once, before the gap, and is not said again as the same state returns.
		await expect(announced(page)).toHaveText("");
		expect(await heard(page)).toEqual(["Connecting to studio"]);
		await shoot(page, `planner-names-own-machine-${shape}`);
		await reread.end();
		await (await studio.backend(room)).detach();
	});
}

/**
 * A page whose socket to the document is carried by the test, which can say a Planner state to it as
 * the server does, on top of what the real server says. Installed before the page opens.
 */
async function carried(page: Page) {
	let sockets: Array<
		{ send: (data: string | Buffer) => void; close: (options: object) => Promise<void> }
	> = [];
	let muted = false;
	let away = false;
	let held: Array<string | Buffer> | undefined;
	let hellos = 0;
	let deliver = (socket: { send: (data: string | Buffer) => void }, message: string | Buffer) => {
		if (typeof message === "string" && message.includes('"session:hello"')) hellos++;
		socket.send(message);
	};
	await page.routeWebSocket("**/ws?**", socket => {
		if (away) return void socket.close();
		let upstream = socket.connectToServer();
		socket.onMessage(message => upstream.send(message));
		upstream.onMessage(message => {
			// What the real server says of its Planner never reaches the page while muted, held or not:
			// a new socket's first words are "no machine", then the machine being connected to, and a
			// test that says it all would otherwise be told a word it did not choose on release.
			if (typeof message === "string" && muted && message.includes('"session:planner"')) return;
			if (held) return void held.push(message);
			deliver(socket, message);
		});
		socket.onClose((code, reason) => void upstream.close({ code, reason }));
		upstream.onClose((code, reason) => void socket.close({ code, reason }));
		sockets.push(socket);
	});
	return {
		say: (planner: object) =>
			sockets.at(-1)!.send(JSON.stringify({ kind: "session:planner", ts: 0, planner })),
		/**
		 * The server restarting: the page's socket is closed with 1012, and this waits until the page
		 * has reconnected and been greeted, so that what is said next reaches the new connection.
		 * (`sockets` also holds every earlier load of the page, so its length says nothing.)
		 */
		restart: async () => {
			let before = hellos;
			await sockets.at(-1)!.close({ code: 1012, reason: "server restarting" });
			await expect.poll(() => hellos, { timeout: 15_000 }).toBeGreaterThan(before);
		},
		/** Keeps what the real server says of its Planner from the page, so the test says it all. */
		mute: (on: boolean) => {
			muted = on;
		},
		/** The connection is lost and every reconnect is refused, until `back`. */
		lose: async () => {
			away = true;
			await sockets.at(-1)!.close({});
		},
		/**
		 * Reconnects are answered again; the page is told it is online, as the browser would. With
		 * `hold`, what the server says on the new socket is kept from the page until `release`, so the
		 * page has the socket open and nothing on it, and its catching up lasts as long as the test
		 * looks at it.
		 */
		back: async (hold = false) => {
			away = false;
			if (hold) held = [];
			await page.evaluate(() => dispatchEvent(new Event("online")));
		},
		release: () => {
			let kept = held ?? [];
			held = undefined;
			for (let message of kept) deliver(sockets.at(-1)!, message);
		},
	};
}

for (let [shape, options] of SHAPES) {
	test(`the states a restart passes through are never said, and a machine being connected to is said only once it lasts, then clears on its own, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(120_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let { say } = await carried(page);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		let studio = await machine(page, "studio", true);
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		expect((await studio.poll([])).planners).toHaveLength(1);
		let link = await studio.backend(room);
		await expectHealthy(button);
		await expectPlannerAttached(page);

		// What a deploy says on its way back: no machine, then a machine being connected to, then
		// the Planner, in a little over a second. Nothing of it is said, drawn or heard.
		let names: string[] = [];
		let drawn = 0;
		let watch = setInterval(() => {
			void button.getAttribute("aria-label").then(name => name && names.push(name)).catch(() => {});
			void strip(page).count().then(count => drawn += count).catch(() => {});
		}, 50);
		say({ state: "none" });
		await page.waitForTimeout(400);
		say({ state: "starting", login: "mona" });
		await page.waitForTimeout(500);
		say({ state: "attached", login: "mona" });
		await page.waitForTimeout(700);
		clearInterval(watch);
		expect(names.length).toBeGreaterThan(5);
		expect(names.filter(name => /Connecting|No machine|offline/.test(name))).toEqual([]);
		expect(drawn).toBe(0);
		expect(await heard(page)).toEqual([]);
		await expectPlannerAttached(page);

		// A machine still being connected to after the moment is said, on the button and never in
		// Chat, and clears when it has done.
		say({ state: "starting", login: "mona" });
		await page.waitForTimeout(700);
		await expectTold(page, /Connecting to/);
		await shoot(page, `planner-connecting-after-grace-${shape}`);
		say({ state: "attached", login: "mona" });
		await expectHealthy(button);
		await expectPlannerAttached(page);
		expect(await heard(page)).toHaveLength(1);
		await link.detach();
	});
}

for (let [shape, options] of SHAPES) {
	test(`through a reconnect the page keeps the last known machine state and says nothing of a restart's passing states, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(120_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		let studio = await machine(page, "studio", true);
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		expect((await studio.poll([])).planners).toHaveLength(1);
		let link = await studio.backend(room);
		let button = machineButton(page);
		await expectHealthy(button);
		await expectPlannerAttached(page);

		// The server restarts: the page's connection is closed as a restart closes it, and it comes
		// back. The new server's first word is that there is no machine, then that one is being
		// connected to, then that the Planner is back, as the first seconds of a deploy go.
		let sample = { names: [] as string[], banners: 0 };
		let watch = setInterval(() => {
			void page.evaluate(() => ({
				name: document.querySelector('[aria-label^="Runs on"]')?.getAttribute("aria-label"),
				banners: document.querySelectorAll("[data-connection-banner]").length,
			})).then(now => {
				if (now.name) sample.names.push(now.name);
				sample.banners += now.banners;
			}).catch(() => {});
		}, 50);
		carriage.mute(true);
		await carriage.restart();
		carriage.say({ state: "none" });
		await page.waitForTimeout(400);
		carriage.say({ state: "starting", login: "mona" });
		await page.waitForTimeout(500);
		carriage.say({ state: "attached", login: "mona" });
		await page.waitForTimeout(700);
		clearInterval(watch);
		// The last known state, a Planner that is attached and so says nothing, stood throughout.
		expect(sample.names.length).toBeGreaterThan(10);
		expect(sample.names.filter(name => /Connecting|No machine|offline/.test(name))).toEqual([]);
		expect(sample.banners).toBe(0);
		expect(await heard(page)).toEqual([]);
		await expectHealthy(button);
		await expectPlannerAttached(page);
		await link.detach();
	});
}

for (let [shape, options] of SHAPES) {
	test(`through a restart that keeps the machine away for seconds, the page keeps its last known machine state and never says no machine is connected, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(120_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		let studio = await machine(page, "studio", true);
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		expect((await studio.poll([])).planners).toHaveLength(1);
		let link = await studio.backend(room);
		let button = machineButton(page);
		await expectHealthy(button);
		await expectPlannerAttached(page);

		// The server restarts, and the machine takes six seconds to come back to the new one, which
		// says there is no machine to everyone who connects until it does.
		carriage.mute(true);
		let sample = { names: [] as string[], said: [] as string[], strips: 0, banners: 0 };
		let watch = setInterval(() => {
			void page.evaluate(() => ({
				name: document.querySelector('[aria-label^="Runs on"]')?.getAttribute("aria-label"),
				said: document.querySelector("[data-connection-status]")?.textContent ?? "",
				strip: document.querySelectorAll(".chat-composer .composer-notice").length,
				banners: document.querySelectorAll("[data-connection-banner]").length,
			})).then(now => {
				if (now.name) sample.names.push(now.name);
				sample.said.push(now.said);
				sample.strips += now.strip;
				sample.banners += now.banners;
			}).catch(() => {});
		}, 50);
		await carriage.restart();
		carriage.say({ state: "none" });
		await page.waitForTimeout(6_000);
		clearInterval(watch);
		// Nothing changed on the page, past the moment a state waits for and long after it.
		expect(sample.names.length).toBeGreaterThan(80);
		expect(sample.names.filter(name => /Connecting|No machine|offline/.test(name))).toEqual([]);
		expect(sample.said.filter(Boolean)).toEqual([]);
		expect(sample.strips).toBe(0);
		expect(sample.banners).toBe(0);
		expect(await heard(page)).toEqual([]);
		await expectHealthy(button);
		await shoot(page, `planner-slow-return-${shape}`);

		// The machine's own word comes: a machine being connected to is said once it lasts, then
		// the Planner is back and the words go.
		carriage.say({ state: "starting", login: "mona" });
		await expectTold(page, /Connecting to/);
		carriage.say({ state: "attached", login: "mona" });
		await expectHealthy(button);
		await expectPlannerAttached(page);

		// A machine removed while the page stays connected is still said, on the button, which
		// already says it, so not aloud.
		carriage.say({ state: "none" });
		await expect(button).toHaveAccessibleName(`Runs on studio. ${NONE}`);
		await expect(strip(page)).toHaveCount(0);
		await link.detach();
	});
}

for (let [shape, options] of SHAPES) {
	test(`the Planner's status says nothing of a machine while the machine list describes another account's Planner than the socket does, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let owner = await open(browser, "casey", room, DESKTOP);
		await machine(owner, "Build box", true, { service: true });
		await share(owner, "Build box");
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "studio", true);
		await favor(page, room, "studio");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let theirs = list.machines.find(value => value.label === "Build box")!.id;

		// The machine list was read before another account's Planner took the document over: it still
		// describes casey's Build box being started, which the document runs on.
		let reread = await reading(page, room, state => ({
			...state,
			choice: theirs,
			planner: { state: "starting", login: "casey", machine: theirs },
		}));
		await reread.refresh();
		await expect(button).toHaveAccessibleName("Runs on Build box");

		// bob's Planner dropped, is being started, and cannot be: Build box is none of bob's, and
		// nothing says it is, past the moment a machine being connected to waits.
		let failure = { attempts: 3, reason: "exit 1", at: new Date().toISOString() };
		for (
			let planner of [
				{ state: "disconnected", login: "bob" },
				{ state: "starting", login: "bob" },
				{ state: "starting", login: "bob", failure },
			]
		) {
			carriage.say(planner);
			await page.waitForTimeout(1_800);
			await expect(button).toHaveAccessibleName("Runs on Build box");
			await expect(announced(page)).toHaveText("");
			await expect(strip(page)).toHaveCount(0);
		}
		expect(await heard(page)).toEqual([]);
		await shoot(page, `planner-stale-list-${shape}`);

		// The list catches up, and the status is the machine of the account the socket names.
		reread.active.on = false;
		await reread.refresh();
		carriage.say({ state: "starting", login: "mona" });
		await expectTold(page, "Connecting to studio");
		await expect(button).toHaveAccessibleName("Runs on studio. Connecting to studio");
		await reread.end();
	});
}

for (let [shape, options] of SHAPES) {
	test(`the Planner's status names only the machine the document runs on, and says nothing while the machine list still describes another of the person's own machines, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "Box A", true);
		await machine(page, "Box B", true);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let id = (label: string) => list.machines.find(value => value.label === label)!.id;
		let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
			data: { machine: id("Box B") },
			headers: { origin: ORIGIN },
		});
		expect(chosen.status()).toBe(200);
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		await expect(button).toHaveAccessibleName("Runs on Box B");

		// The document was set to run on Box B after the machine list was read, and that list still
		// says its Planner is on Box A, the person's own as well.
		let reread = await reading(page, room, state => ({
			...state,
			choice: id("Box B"),
			planner: { state: "starting", login: null, machine: id("Box A") },
		}));
		await reread.refresh();

		// Box A is not the document's machine: past the moment a machine being connected to waits,
		// nothing is named, said, announced or drawn, whichever way the Planner of the person's own
		// account is told to be.
		let failure = { attempts: 3, reason: "exit 1", at: new Date().toISOString() };
		for (
			let planner of [
				{ state: "starting", login: "mona" },
				{ state: "disconnected", login: "mona" },
				{ state: "starting", login: "mona", failure },
			]
		) {
			carriage.say(planner);
			await page.waitForTimeout(1_800);
			await expect(button).toHaveAccessibleName("Runs on Box B");
			await expect(announced(page)).toHaveText("");
			await expect(strip(page)).toHaveCount(0);
		}
		expect(await heard(page)).toEqual([]);
		await shoot(page, `planner-stale-own-machine-${shape}`);

		// The list catches up, and the document's own machine is named.
		reread.active.on = false;
		await reread.refresh();
		carriage.say({ state: "starting", login: "mona" });
		await expectTold(page, "Connecting to Box B");
		carriage.say({ state: "disconnected", login: "mona" });
		await expectTold(page, "Box B is offline. Your work is kept.");
		// The list read for the last word is still on its way: let it be answered before the server goes.
		await page.unrouteAll({ behavior: "wait" });
	});
}

for (let [shape, options] of SHAPES) {
	test(`the Planner's status names no machine from a list read before the socket's word, says nothing until a list read after it has answered, and then names the document's own, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "Box B", true);
		await machine(page, "Box C", true);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let choose = async (label: string) => {
			let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
				data: { machine: list.machines.find(value => value.label === label)!.id },
				headers: { origin: ORIGIN },
			});
			expect(chosen.status()).toBe(200);
		};
		await choose("Box B");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		let reread = await reading(page, room, state => state);
		await expect(button).toHaveAccessibleName("Runs on Box B");

		// A list read after the word says Box B, and Box B is named.
		carriage.say({ state: "starting", login: "mona" });
		await expectTold(page, "Connecting to Box B");

		// The document is then set to run on Box C, and the next read of the list is slow, or never
		// answers. The list the page holds was read before the next word and still agrees with itself
		// on Box B, which the Planner may have left: Box B is not named for that word, and neither is
		// what was said of the word before, which was Box B's. The status says nothing, for as long as
		// the read takes, and nothing is announced.
		let release = reread.hold();
		await choose("Box C");
		carriage.say({ state: "disconnected", login: "mona" });
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await page.waitForTimeout(1_800);
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await expect(button).not.toHaveAttribute("data-planner");
		await expect(strip(page)).toHaveCount(0);
		expect(await heard(page)).toEqual(["Connecting to Box B"]);
		await page.waitForTimeout(3_000);
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await shoot(page, `planner-slow-list-${shape}`);

		// It answers, and the document's own machine is named.
		release();
		await expectTold(page, "Box C is offline. Your work is kept.");
		expect(await heard(page)).toEqual([
			"Connecting to Box B",
			"Box C is offline. Your work is kept.",
		]);
		await page.unrouteAll({ behavior: "wait" });
	});
}

/** What the offline bar says, and the live region with it, while the socket is being retried. */
const RECONNECTING = "Connecting\u2026 Your changes are kept.";
/** And once automatic attempts have failed, which by ten seconds they usually have. */
const OFFLINE = "You're offline. Your changes are kept.";
/** Either of the bar's two phases, as the live region says it. */
const LOST_WORDS = /^(Connecting\u2026|You're offline\.) Your changes are kept\.$/;
const LOST = "(lost)";

/** What was said, with the bar's two phases, however many of each, told as one loss. */
function phases(said: string[]): string[] {
	return said.map(text => text === RECONNECTING || text === OFFLINE ? LOST : text)
		.filter((text, index, all) => text !== LOST || all[index - 1] !== LOST);
}
/** The bar shows once the loss has lasted ten seconds, so it is waited for. */
const BAR = { timeout: 20_000 };
/** And as it returns with nothing missed on either side. */
const BACK_ONLINE = "Back online. Your changes are synced";
const CATCHING_UP = "Catching up";
/** And as a machine that had dropped is back, with nothing to catch up on. */
const MACHINE_BACK = "The machine is back. Nothing new while it was away.";

/** One reading of what the page says of the machine: the button's name, its state, the strip and the live region. */
type Sample = { at: number; name: string; planner: string; strip: string; said: string };

/** Reads what the page says every 50 ms, in the page, until the returned function is called. */
async function sampling(page: Page): Promise<() => Promise<Sample[]>> {
	await page.evaluate(() => {
		let samples: Sample[] = [];
		let start = performance.now();
		let read = () => {
			let button = document.querySelector('button[aria-label^="Runs on"]');
			samples.push({
				at: Math.round(performance.now() - start),
				name: button?.getAttribute("aria-label") ?? "",
				planner: button?.getAttribute("data-planner") ?? "",
				strip: document.querySelector("[data-connection-banner]")?.textContent ?? "",
				said: document.querySelector("[data-connection-status]")?.textContent ?? "",
			});
		};
		read();
		let timer = setInterval(read, 50);
		(window as unknown as { sampled: { samples: Sample[]; timer: number } }).sampled = {
			samples,
			timer: timer as unknown as number,
		};
	});
	return () =>
		page.evaluate(() => {
			let { samples, timer } = (window as unknown as {
				sampled: { samples: Sample[]; timer: number };
			}).sampled;
			clearInterval(timer);
			return samples;
		});
}

for (let [shape, options] of SHAPES) {
	test(`a state that waits for its grace after the gap draws nothing meanwhile, never what was shown before the gap or a machine the current state no longer supports, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "Box B", true);
		await machine(page, "Box C", true);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let choose = async (label: string) => {
			let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
				data: { machine: list.machines.find(value => value.label === label)!.id },
				headers: { origin: ORIGIN },
			});
			expect(chosen.status()).toBe(200);
		};
		await choose("Box B");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		let reread = await reading(page, room, state => state);
		await expect(button).toHaveAccessibleName("Runs on Box B");

		// Box B drops its Planner, and the button says so.
		carriage.say({ state: "disconnected", login: "mona" });
		await expectTold(page, "Box B is offline. Your work is kept.");

		// The document is then set to run on Box C, and its Planner is starting. The read of the list
		// is slow: until it answers, the status says nothing, not what it said of Box B.
		let release = reread.hold();
		await choose("Box C");
		carriage.say({ state: "starting", login: "mona" });
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await expect(button).not.toHaveAttribute("data-planner");
		await page.waitForTimeout(1_800);
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await expect(strip(page)).toHaveCount(0);

		// It answers, naming Box C. A machine being connected to waits out its grace, and for that
		// time nothing of Box B, which Box C's state no longer supports, is read, in the button's name,
		// on its dot, in the strip or by a screen reader.
		let stop = await sampling(page);
		release();
		await expectTold(page, "Connecting to Box C");
		await page.waitForTimeout(1_000);
		let samples = await stop();
		expect(samples.at(-1)!.at - samples[0]!.at).toBeGreaterThanOrEqual(2_000);
		let named = samples.findIndex(sample => sample.name.includes("Box C"));
		let connecting = samples.findIndex(sample => sample.name.includes("Connecting"));
		expect(named).toBeGreaterThanOrEqual(0);
		expect(connecting).toBeGreaterThan(named);
		expect(samples.slice(named).filter(sample => JSON.stringify(sample).includes("Box B")))
			.toEqual([]);
		for (let sample of samples.slice(named, connecting)) {
			expect(sample).toMatchObject({ name: "Runs on Box C", planner: "", strip: "", said: "" });
		}
		expect(samples[connecting]!.at - samples[named]!.at).toBeGreaterThanOrEqual(1_200);
		expect(samples.slice(connecting).map(sample => sample.name)).toEqual(
			samples.slice(connecting).map(() => "Runs on Box C. Connecting to Box C"),
		);
		// Chat draws none of it, at any moment.
		expect(samples.filter(sample => sample.strip)).toEqual([]);
		expect(await heard(page)).toEqual([
			"Box B is offline. Your work is kept.",
			"Connecting to Box C",
		]);
		await shoot(page, `planner-settled-after-move-${shape}`);
		await page.unrouteAll({ behavior: "wait" });
	});
}

for (let [shape, options] of SHAPES) {
	test(`while the connection banner shows, the live region says only the connection's words, does not say a Planner state again that carried on through the loss, and says a different one once, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await page.addInitScript(() => {
			Math.random = () => 0.999;
		});
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "Box B", true);
		await machine(page, "Box C", true);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let choose = async (label: string) => {
			let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
				data: { machine: list.machines.find(value => value.label === label)!.id },
				headers: { origin: ORIGIN },
			});
			expect(chosen.status()).toBe(200);
		};
		await choose("Box B");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		let notice = page.locator(
			".chat-offline-slot [data-connection-banner]",
		);
		await expect(button).toHaveAccessibleName("Runs on Box B");

		// The machine drops, and a screen reader is told once.
		carriage.say({ state: "disconnected", login: "mona" });
		await expectTold(page, "Box B is offline. Your work is kept.");
		await expect(announced(page)).toHaveText("Box B is offline. Your work is kept.");
		let said = ["Box B is offline. Your work is kept."];
		expect(await heard(page)).toEqual(said);

		// The page's connection is lost: its banner is the one thing said, in the connection's own
		// words, and the live region carries none of the machine's. The state carried on through the
		// loss, so it is not said after it.
		await carriage.lose();
		await expect(notice).toBeVisible(BAR);
		await expect(strip(page)).toHaveCount(1);
		await expectNoMachineWords(page, LOST_WORDS);
		await page.waitForTimeout(500);
		expect(phases(await heard(page))).toEqual([...said, LOST]);
		await shoot(page, `planner-silent-offline-${shape}`);
		await carriage.back(true);
		// The socket is open and nothing is on it yet: the bar has gone, and the live region says it
		// is catching up, once, for as long as the test looks.
		await expect(notice).toHaveCount(0);
		await expect(announced(page)).toHaveText(CATCHING_UP);
		carriage.release();
		await expect(notice).toHaveCount(0);
		await expectTold(page, "Box B is offline. Your work is kept.");
		await page.waitForTimeout(500);
		expect(phases(await heard(page))).toEqual([...said, LOST, CATCHING_UP, BACK_ONLINE]);
		// The back-online words went with their banner, and the Planner state that carried on is not
		// said in their place.
		await expect(announced(page)).toHaveText("");

		// A state that is not the one it last said is said once.
		carriage.say({ state: "starting", login: "mona" });
		await expectTold(page, "Connecting to Box B");
		await expect(announced(page)).toHaveText("Connecting to Box B");
		await page.waitForTimeout(500);
		expect(phases(await heard(page))).toEqual([
			...said,
			LOST,
			CATCHING_UP,
			BACK_ONLINE,
			"Connecting to Box B",
		]);
		await page.unrouteAll({ behavior: "wait" });
	});
}

for (let [shape, options] of SHAPES) {
	test(`a state released after the socket dropped, whose grace runs out beside the page's offline notice, is not said there, and is said once when the connection returns, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await page.addInitScript(() => {
			Math.random = () => 0.999;
		});
		await authenticate(page, "mona", ORIGIN);
		await listenForAnnouncements(page);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		await machine(page, "Box B", true);
		await machine(page, "Box C", true);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let choose = async (label: string) => {
			let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
				data: { machine: list.machines.find(value => value.label === label)!.id },
				headers: { origin: ORIGIN },
			});
			expect(chosen.status()).toBe(200);
		};
		await choose("Box B");
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		let notice = page.locator(
			".chat-offline-slot [data-connection-banner]",
		);
		let reread = await reading(page, room, state => state);
		await expect(button).toHaveAccessibleName("Runs on Box B");

		// The document is set to run on Box C and its machine starts there, but the read of the list,
		// started after that word, answers only after the connection has dropped. The state it
		// releases has to last its grace, and does so beside the notice, which is the one thing said.
		let release = reread.hold();
		await choose("Box C");
		carriage.say({ state: "starting", login: "mona" });
		await expect(button).toHaveAccessibleName("Runs on Box B");
		await carriage.lose();
		await expect(notice).toBeVisible(BAR);
		let stop = await sampling(page);
		release();
		await page.waitForTimeout(2_500);
		let samples = await stop();
		expect(samples.at(-1)!.at - samples[0]!.at).toBeGreaterThanOrEqual(2_000);
		expect(samples.filter(sample => sample.said && !LOST_WORDS.test(sample.said))).toEqual([]);
		await expectNoMachineWords(page, LOST_WORDS);
		expect(phases(await heard(page))).toEqual([LOST]);

		// The connection returns, and the state is said once, as a state entered then.
		await carriage.back(true);
		await expect(notice).toHaveCount(0);
		await expect(announced(page)).toHaveText(CATCHING_UP);
		carriage.release();
		await expect(notice).toHaveCount(0);
		await expectTold(page, "Connecting to Box C");
		await expect(announced(page)).toHaveText("Connecting to Box C");
		await page.waitForTimeout(500);
		expect(phases(await heard(page))).toEqual([
			LOST,
			CATCHING_UP,
			BACK_ONLINE,
			"Connecting to Box C",
		]);
		await page.unrouteAll({ behavior: "wait" });
	});
}

for (let [shape, options] of SHAPES) {
	test(`a machine that is offline says when it was last seen, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(120_000);
		let room = await remoteServer();
		// The page words a time seen today as the time of day and any other day with its date, in the
		// browser's time zone. An hour before the real clock is yesterday for a run just after local
		// midnight, so the page's clock and zone are fixed and the machine was seen an hour before.
		let context = await browser.newContext({ ...options, timezoneId: "UTC" });
		let page = await context.newPage();
		let now = new Date("2026-06-15T12:00:00Z");
		await page.clock.install({ time: now });
		await authenticate(page, "mona", ORIGIN);
		let { say } = await carried(page);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await createdBy(room, "mona");
		let studio = await machine(page, "studio", true);
		await page.reload();
		await ready(page);
		await chatTab(page, shape === "phone");
		let button = machineButton(page);
		await expectTold(page, "Connecting to studio");
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let id = list.machines.find(value => value.label === "studio")!.id;

		// The machine is away: the page is told its Planner dropped, and the machine list says when
		// the machine was last seen.
		let reread = await reading(page, room, state => ({
			...state,
			choice: id,
			machines: (state.machines as Array<Record<string, unknown>>).map(value =>
				value.id === id
					? { ...value, connected: false, lastSeenAt: now.getTime() - 3_600_000 }
					: value
			),
			planner: { state: "disconnected", login: "mona", machine: id },
		}));
		say({ state: "disconnected", login: "mona" });
		await reread.refresh();
		await expectTold(page, /studio is offline\. Last seen \d{1,2}:\d{2}\D?[AP]M\./);
		await expect(button).toHaveAttribute("data-planner", "away");
		// The one live word is said as the state is entered, and not again as its detail arrives.
		await expect(announced(page)).toHaveText(/^studio is offline\./);
		// Chat draws nothing of it. The button's menu explains it: when it was last seen, that the work
		// is kept, how to start it again, and the machines to choose another from.
		if (shape === "phone") await button.tap();
		else await button.click();
		let surface = shape === "phone"
			? page.getByRole("dialog", { name: "Runs on", exact: true })
			: page.getByRole("menu", { name: "Runs on", exact: true });
		let steps = surface.getByRole("group", { name: "studio is offline", exact: true });
		await expect(steps).toContainText(
			/It was last seen at \d{1,2}:\d{2}\D?[AP]M\. Your work is kept\./,
		);
		await expect(steps.locator(".fix-steps-step")).toHaveText([
			"Check that studio is awake and online.",
			/^Start chopin on it again:chopin connect/,
			"Or choose another machine below.",
		]);
		await expect(surface.getByRole("menuitemradio", { name: /^studio/ })).toContainText("Offline");
		await shoot(page, `machine-offline-last-seen-${shape}`);
		// A phone's sheet takes focus once it has risen, as it does when the button opens it.
		if (shape === "phone") await expect(surface).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(surface).toBeHidden();

		// It comes back, and a screen reader is told so, once; nothing is drawn.
		reread.active.on = false;
		say({ state: "attached", login: "mona" });
		await expect(button).toHaveAccessibleName(/^Runs on studio$/);
		await expect(announced(page)).toHaveText(MACHINE_BACK);
		await page.unrouteAll({ behavior: "wait" });
		await studio.disconnect();
	});
}

for (let [shape, options] of SHAPES) {
	test(`a person with no machine button hears the machine's state once and sees it on chopin in the @ menu, never drawn in Chat, offline or not, on a ${shape}`, async ({ browser }) => {
		test.setTimeout(240_000);
		let room = await remoteServer();
		let context = await browser.newContext(options);
		let page = await context.newPage();
		await page.addInitScript(() => {
			Math.random = () => 0.999;
		});
		await authenticate(page, "hubot", ORIGIN);
		let carriage = await carried(page);
		carriage.mute(true);
		await page.goto(`${ORIGIN}${roomPath(room)}`);
		await ready(page);
		await chatTab(page, shape === "phone");
		await expect(machineButton(page)).toHaveCount(0);
		let notice = page.locator(".chat-offline-slot [data-connection-banner]");
		let failure = { attempts: 3, reason: "exit 1", at: new Date().toISOString() };
		let input = chatInput(page);
		let chopin = page.getByRole("listbox", { name: "Mentions" })
			.getByRole("option", { name: /^chopin/i });

		// Each state, lost and recovered: the page cannot hear the machine while it is offline, and
		// its one bar speaks for the connection.
		let states = [
			[
				"connecting",
				{ state: "starting", login: "mona" },
				"Connecting to @mona's machine",
				"Connecting",
			],
			[
				"failing",
				{ state: "starting", login: "mona", failure },
				"Can't connect to @mona's machine.",
				"Can't connect",
			],
			[
				"away",
				{ state: "disconnected", login: "mona" },
				"@mona's machine is offline. Your work is kept.",
				"Away",
			],
		] as const;
		for (let [name, planner, text, presence] of states) {
			carriage.say(planner);
			await expectTold(page, text);
			await expect(page.locator(".workspace-chat-panel")).not.toContainText(text);
			await fillChat(input, "@");
			await expect(chopin).toHaveAccessibleName(`chopin, agent, ${presence}`);
			await shoot(page, `no-button-${name}-mentions-${shape}`);
			await fillChat(input, "");

			await carriage.lose();
			await expect(notice).toBeVisible(BAR);
			await expect(strip(page)).toHaveCount(1);
			await expect(page.locator(".workspace-chat-panel").getByText(text)).toHaveCount(0);
			await shoot(page, `no-button-${name}-offline-${shape}`);

			await carriage.back();
			await expect(notice).toHaveCount(0);
			await fillChat(input, "@");
			await expect(chopin).toHaveAccessibleName(`chopin, agent, ${presence}`);
			await fillChat(input, "");
		}
		await expectNoHorizontalOverflow(page);
	});
}

/** What the backend printed as it refused, which stays on the machine. */
const REASON =
	"unsafe-checkout: ~/src/score's own git configuration sets a credential helper, which is not run in";
/** What the document's people are told of it: only its kind and how it ended. */
const SHOWN = startFailureSaid("other", "exit 1");

/** What a connector reports when its backend refused its checkout for the `attempts`th time in a row. */
function refused(document: string, attempts: number) {
	return {
		document,
		failure: { attempts, how: "exit 1", reason: REASON, at: Date.now() },
	};
}

/** No accessibility violation within `selector`. */
async function expectAccessible(page: Page, selector: string) {
	let result = await new AxeBuilder({ page }).include(selector).analyze();
	expect(
		result.violations.map(violation =>
			`${violation.id}: ${violation.help} ${
				violation.nodes.map(node => `${node.target} ${node.failureSummary}`).join(", ")
			}`
		),
	).toEqual([]);
}

/** Nothing of the machine is drawn in Chat: no bar, no strip, and none of its words. */
async function expectQuietChat(page: Page) {
	await expect(strip(page)).toHaveCount(0);
	await expect(page.locator(".chat-composer .composer-notice")).toHaveCount(0);
	await expect(page.locator(".workspace-chat-panel")).not.toContainText(
		/Connecting to|Can't connect|is offline|stepped away|No machine/,
	);
}

test("a Planner its machine keeps failing to start is a warning dot on the machine button, its fix-it steps in the button's menu, nothing in Chat, and a quiet row for a refused @chopin, announced once until it attaches", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	let page = await open(
		browser,
		"mona",
		room,
		{ ...DESKTOP, permissions: ["clipboard-read", "clipboard-write"] },
		{ listen: true },
	);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	// A teammate who has the document open has no machine of their own, so no button: they hear the
	// state once, and read it on chopin's presence and in its row when they ask it.
	let teammate = await open(browser, "hubot", room, DESKTOP);
	let button = machineButton(page);
	await expect(machineButton(teammate)).toHaveCount(0);
	expect((await studio.poll([])).planners).toHaveLength(1);
	// Starting: the button's connecting dots and its name tell it; Chat draws nothing.
	await expectTold(page, /^Connecting to (studio|@mona's machine)$/);
	await expect(button).toHaveAttribute("data-planner", "starting");
	await expectTold(teammate, "Connecting to @mona's machine");
	await expectQuietChat(page);
	await expectQuietChat(teammate);
	await shoot(page, "planner-starting-desktop", page.locator(".workspace-frame"));

	// One launch that exited is a transient failure: still just starting.
	expect((await studio.reportFailure(refused(room, 1))).status).toBe(200);
	await expectTold(page, "Connecting to studio");

	// The second in a row is a warning dot, said once, and described in one plain sentence.
	expect((await studio.reportFailure(refused(room, 2))).status).toBe(200);
	await expectTold(page, "Can't connect to studio.");
	await expect(button).toHaveAttribute("data-planner", "failing");
	await expect(button.locator('.machine-glyph-dot[data-planner="failing"]')).toBeVisible();
	await expect(button).toHaveAccessibleDescription("It stops each time before it connects.");
	await expectTold(teammate, "Can't connect to @mona's machine.");
	await expectQuietChat(page);
	await expectQuietChat(teammate);
	await expectSaidOnce(page, "Can't connect to studio.");
	await shoot(page, "planner-failing-desktop");
	await shoot(teammate, "planner-failing-teammate-desktop");

	// The button's menu is where it is explained: the fix-it steps, then the machines.
	await button.click();
	let menu = page.getByRole("menu", { name: "Runs on", exact: true });
	let steps = menu.getByRole("group", { name: "Can't connect to studio", exact: true });
	await expect(steps).toContainText("It stops each time before it connects.");
	await expect(steps.locator(".fix-steps-step")).toHaveText([
		/^On studio, see why it stops:chopin status/,
		"Fix what it names, such as a program that isn't installed.",
		"Wait a moment.It connects again by itself once it's fixed.",
		"Or choose another machine below.",
	]);
	// What Chopin was told is folded away; how often it was tried is never said.
	await expect(steps.getByText(SHOWN)).toBeHidden();
	await expect(menu).not.toContainText(/Tried (once|\d)|\d times|attempt|Still trying/i);
	await expect(steps.getByRole("menuitem", { name: "Learn more" })).toHaveAttribute(
		"href",
		/docs\/chopin-cli\.md#cant-connect-to-a-machine$/,
	);
	await expect(menu.getByRole("menuitemradio", { name: /^studio/ })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await expectInsideViewport(menu);
	await shoot(page, "planner-failing-menu-desktop");
	// The keyboard reaches the steps' controls as menu items: Copy copies the command whole.
	let copy = steps.getByRole("menuitem", { name: "Copy chopin status" });
	await copy.focus();
	await page.keyboard.press("Enter");
	await expect(steps.getByRole("menuitem", { name: "Copied" })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("chopin status");
	await page.keyboard.press("ArrowDown");
	await expect(steps.getByRole("menuitem", { name: "Show details" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(steps.getByText(SHOWN)).toBeVisible();
	await expect(menu).not.toContainText(REASON);
	await expect(steps.locator(".fix-steps-output")).toContainText(/Last tried at [^.]+\.$/);
	await shoot(page, "planner-failing-menu-details-desktop");
	await expectAccessible(page, ".machine-menu");
	await page.keyboard.press("Escape");
	await expect(menu).toBeHidden();
	await expect(button).toBeFocused();

	// More failures change nothing a person sees, and say nothing more aloud.
	await studio.reportFailure(refused(room, 3));
	await button.click();
	await expect(steps).toContainText("It stops each time before it connects.");
	await expect(menu).not.toContainText(/\d times|attempt|Still trying/i);
	await page.keyboard.press("Escape");

	// @chopin while it can't connect: the server waits for the machine, then turns it away. Nothing
	// is kept for later, so the words are back in the draft, and chopin says so to this person alone,
	// in a row at the end of the transcript, with How to fix.
	let input = chatInput(teammate);
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	let note = teammate.locator("[data-quiet-note]");
	await expect(note).toBeVisible({ timeout: 45_000 });
	await expect(note).toHaveAttribute("role", "status");
	await expect(note).toContainText("Only visible to you");
	await expect(note).toContainText(/^Only visible to you.*chopin/);
	await expect(note).toContainText("Can't connect to @mona's machine");
	await expect(teammate.locator(".chat-composer .composer-notice")).toHaveCount(0);
	await expect(teammate.locator("[data-error-banner]")).toHaveCount(0);
	await shoot(teammate, "planner-refused-note-desktop");
	let howTo = note.getByRole("button", { name: "How to fix" });
	await howTo.click();
	await expect(howTo).toHaveAttribute("aria-expanded", "true");
	let theirs = note.getByRole("group", { name: "Can't connect to @mona's machine", exact: true });
	await expect(theirs.getByRole("listitem").first()).toHaveText(
		/^Ask @mona to run this on their machine:chopin status/,
	);
	await expectNoHorizontalOverflow(teammate);
	await shoot(teammate, "planner-refused-note-steps-desktop");
	await expectAccessible(teammate, "[data-quiet-note]");

	// It attaches at last, and nothing about the failure is left, quietly: no word, no mark.
	let link = await studio.backend(room);
	await expectHealthy(button);
	await expect(announced(page)).toHaveText("");
	await expect(page.getByText(/Last tried at/)).toHaveCount(0);
	// A screen reader was told each state once, and not again as the count rose or it cleared.
	let said = await heard(page);
	let connecting = said.filter(text => text.startsWith("Connecting to "));
	expect(connecting).toHaveLength(1);
	expect(said.filter(text => text === "Can't connect to studio.")).toHaveLength(1);
	expect(said.indexOf(connecting[0]!)).toBeLessThan(said.indexOf("Can't connect to studio."));
	expect(said.at(-1)).toBe("Can't connect to studio.");
	// The teammate's next message is taken, and chopin's note goes with it.
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	await expect(note).toHaveCount(0);
	await link.detach();
});

test("on a phone, a Planner its machine keeps failing to start is the button's dot, with the steps on its sheet, fitting the phone, and nothing in Chat", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, PHONE);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
	// A teammate with no machine, so no button, on a phone as well.
	let teammate = await open(browser, "hubot", room, PHONE);
	await teammate.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
	await expect(machineButton(teammate)).toHaveCount(0);
	expect((await studio.poll([])).planners).toHaveLength(1);
	let button = machineButton(page);
	await expectTold(page, "Connecting to studio");
	await expect(button).toBeInViewport();
	await expectQuietChat(page);
	await shoot(page, "planner-starting-phone");
	await expectTold(teammate, "Connecting to @mona's machine");
	await expectQuietChat(teammate);
	await shoot(teammate, "planner-starting-teammate-phone");

	await studio.reportFailure(refused(room, 2));
	await expectTold(page, "Can't connect to studio.");
	await expect(button).toHaveAttribute("data-planner", "failing");
	await expectQuietChat(page);
	await expectNoHorizontalOverflow(page);
	await shoot(page, "planner-failing-phone");
	await expectTold(teammate, "Can't connect to @mona's machine.");
	await expectQuietChat(teammate);
	await shoot(teammate, "planner-failing-teammate-phone");

	// Tapping the button opens its sheet onto the steps, then the machines; Copy and Show details
	// work without closing it.
	await button.tap();
	let sheet = page.getByRole("dialog", { name: "Runs on", exact: true });
	let steps = sheet.getByRole("group", { name: "Can't connect to studio", exact: true });
	await expect(steps.locator(".fix-steps-step").first()).toHaveText(
		/^On studio, see why it stops:chopin status/,
	);
	await expectInsideViewport(steps.locator(".fix-steps-command").first());
	await steps.getByRole("menuitem", { name: "Show details" }).tap();
	await expect(steps.getByText(SHOWN)).toBeVisible();
	await expect(sheet).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await shoot(page, "planner-failing-sheet-phone");

	// The teammate's @chopin is turned away in chopin's row at the end of the transcript, which fits
	// the phone with its steps open.
	let input = chatInput(teammate);
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	let note = teammate.locator("[data-quiet-note]");
	await expect(note).toBeVisible({ timeout: 45_000 });
	await shoot(teammate, "planner-refused-note-phone");
	await note.getByRole("button", { name: "How to fix" }).tap();
	await expect(note.locator(".fix-steps-command").first()).toBeVisible();
	await expectNoHorizontalOverflow(teammate);
	await expectInsideViewport(note.locator(".fix-steps-command").first());
	await shoot(teammate, "planner-refused-note-steps-phone");
});

test("a teammate's document with no machine of its own gets its Planner on a machine shared with teammates", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	// mona's machine can run Planners; hubot created the document and has no machine.
	let owner = await open(browser, "mona", room, DESKTOP);
	let studio = await machine(owner, "studio", true);
	let page = await open(browser, "hubot", room, DESKTOP);
	await createdBy(room, "hubot");
	await page.reload();
	await ready(page);
	// hubot has no machine, so no button: the live region says so, once, and Chat draws nothing.
	let status = strip(page);
	await expect(announced(page)).toHaveText(NONE);
	await expect(status).toHaveCount(0);

	// mona shares studio from the Machines table; hubot's document asks it at once.
	await owner.goto(`${ORIGIN}/machines`);
	let sharing = owner.getByRole("switch", { name: "Share studio with teammates" });
	await expect(sharing).toHaveAttribute("aria-checked", "false");
	await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", "true");
	// Once the machine is listed for hubot he has its button, which then carries the state; the one
	// live region says it either way, once.
	await expect(announced(page)).toHaveText(/^Connecting to /);
	expect(await studio.poll([])).toEqual({
		kind: "planners",
		planners: [{ id: room, url: expect.stringContaining(ORIGIN) }],
	});
	// A backend that runs each turn on its own person's AI accounts, as one serving teammates must.
	let link = await studio.backend(room, { ai() {}, turn() {} });
	await expect(status).toHaveCount(0);
	await shoot(page, "teammate-planner-attached", page.locator(".chat-composer"));

	// hubot's @chopin reaches the Planner on mona's machine.
	let input = chatInput(page);
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	await expect(page.getByText("outline the plan").first()).toBeVisible();
	await expect(page.getByText(/Connect a machine to get a reply|No machine is connected/))
		.toHaveCount(0);

	// Sharing off: the Planner stops, and hubot's document has none again.
	await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", "false");
	await expect(announced(page)).toHaveText(
		/^(No machine is connected|@mona's machine stepped away)/,
	);
	await expect(status).toHaveCount(0);
	await link.detach().catch(() => {});
});

test("a teammate's Planner finishes its reply after its machine stops being shared, then stops", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let owner = await open(browser, "mona", room, DESKTOP);
	let studio = await machine(owner, "studio", true);
	// A teammate whose own Copilot lists models: on studio, their turns run on those.
	let page = await open(browser, "copilot-lister-hubot", room, DESKTOP);
	await createdBy(room, "copilot-lister-hubot");
	await owner.goto(`${ORIGIN}/machines`);
	let sharing = owner.getByRole("switch", { name: "Share studio with teammates" });
	await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", "true");
	await page.reload();
	await ready(page);
	let status = strip(page);
	expect((await studio.poll([])).planners).toHaveLength(1);
	let replying = Promise.withResolvers<void>();
	let started = Promise.withResolvers<void>();
	// A backend that runs each turn on its own person's AI accounts, as one serving teammates must.
	let link = await studio.backend(room, {
		ai() {},
		async turn() {
			started.resolve();
			await replying.promise;
		},
	});
	await expect(status).toHaveCount(0);

	// hubot's reply is under way when mona stops sharing studio: it keeps its Planner meanwhile.
	let input = chatInput(page);
	await fillChat(input, "@chopin outline the plan");
	await input.press("Enter");
	await started.promise;
	await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", "false");
	await expect(owner.getByText("Finishing 1 teammate document", { exact: true })).toBeVisible({
		timeout: 15_000,
	});
	await expect(sharing).toHaveAccessibleDescription("Finishing 1 teammate document");
	await expect(status).toHaveCount(0);
	await shoot(owner, "machines-finishing");

	// The reply ends: the next sweep stops the Planner, and studio no longer says it is finishing.
	replying.resolve();
	await expect(announced(page)).toHaveText(NONE, { timeout: 30_000 });
	await expect(status).toHaveCount(0);
	await expect(owner.getByText(/^Finishing/)).toHaveCount(0, { timeout: 15_000 });
	await link.detach().catch(() => {});
});

/** A first build's tasks, so Build plan can show without a Planner's draft. */
const GRAPH = {
	versions: [{
		number: 1,
		revision: 1,
		planRevision: 0,
		state: "draft" as const,
		definition: {
			tasks: [{
				id: "connect",
				title: "Connect the local agent",
				context: "An isolated tracer.",
				goal: "Read the approved graph.",
				acceptance: ["The agent can read the graph.", "Its progress appears in Chopin."],
				dependsOn: [],
			}],
		},
	}],
};

/** Where an element starts, from the left of the page. */
async function left(target: ReturnType<Page["locator"]>) {
	return (await target.boundingBox())!.x;
}

/** The Machines page's one table, the person's own machines and the ones teammates share. */
function machinesTable(page: Page) {
	return page.getByRole("table", { name: "Your machines" });
}

/** The sidebar's Machines entry, with its count. */
function machinesEntry(page: Page) {
	return page.getByRole("complementary", { name: "Projects" })
		.getByRole("button", { name: /^Machines/ });
}

/** The document's machine button, left of Build plan. */
function runsOnButton(page: Page) {
	return page.getByRole("button", { name: /^Runs on/ });
}

/** The owner shares one of their machines with teammates from the Machines table, and waits for it. */
async function share(owner: Page, label: string, shared = true) {
	await owner.goto(`${ORIGIN}/machines`);
	let sharing = owner.getByRole("switch", { name: `Share ${label} with teammates` });
	if (await sharing.getAttribute("aria-checked") !== String(shared)) await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", String(shared));
}

test("teammates' shared machines are in the one Machines table, read-only, and go when unshared", async ({ browser }) => {
	test.setTimeout(150_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	let box = await machine(owner, "Build box", true, { service: true });
	await machine(owner, "Desk", true);
	let teammate = await open(browser, "drew", room, DESKTOP);
	let reader = await openReader(browser, room);

	// Nothing is shared yet: a teammate's Machines page has no table.
	await teammate.goto(`${ORIGIN}/machines`);
	await expect(teammate.getByRole("heading", { name: "Add your first machine" })).toBeVisible();
	await expect(machinesTable(teammate)).toHaveCount(0);

	// casey shares Build box but not Desk.
	await share(owner, "Build box");
	let table = machinesTable(teammate);
	await expect(table).toBeVisible({ timeout: 15_000 });
	await expect(teammate.getByRole("region", { name: "Shared with you" })).toHaveCount(0);
	let row = table.getByRole("row", { name: /Build box/ });
	await expect(row).toContainText("casey");
	await expect(row).toContainText(`chopin ${RELEASE}`);
	await expect(row).toContainText("Connected");
	await expect(table.getByRole("rowgroup").filter({ hasText: "Cloud" })).toBeVisible();
	await expect(table.getByText("Desk")).toHaveCount(0);
	// The page counts it, as the sidebar does.
	await expect(teammate.getByText("1 machine", { exact: true })).toBeVisible();
	await expect(machinesEntry(teammate)).toContainText("1/1");
	// Read-only: its Shared switch is on and out of reach, and its page, which its name opens as a
	// machine of their own does, reads: nothing renames, disconnects or sets it up. The star is the
	// teammate's own, to make it their default.
	let sharing = row.getByRole("switch", { name: "Share Build box with teammates" });
	await expect(sharing).toBeChecked();
	await expect(sharing).toBeDisabled();
	await expect(row.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
	await expect(row.getByRole("button", { name: "Favorite Build box" })).toBeEnabled();
	await expect(row.getByRole("link")).toHaveCount(1);
	await shoot(teammate, "machines-table-shared");
	await row.getByRole("link", { name: "Build box", exact: true }).click();
	let settings = teammate.getByRole("region", { name: "Settings", exact: true });
	await expect(settings.getByRole("textbox", { name: "Name", exact: true })).toBeDisabled();
	await expect(settings).toContainText("Only casey can change these.");
	await expect(settings.getByRole("button")).toHaveCount(0);
	await expect(teammate.getByRole("button", { name: "Disconnect machine…" })).toHaveCount(0);
	await teammate.getByRole("button", { name: "Machines", exact: true }).click();

	// Chopin refuses the owner-only routes to a teammate, whatever they send.
	let listed = await (await teammate.request.get(`${ORIGIN}/api/connector/machines`)).json() as {
		machines: Array<Record<string, unknown>>;
	};
	expect(listed.machines).toEqual([expect.objectContaining({
		label: "Build box",
		teammate: true,
		owner: expect.objectContaining({ login: "casey" }),
		repositories: ["octo-org/score"],
		connected: true,
		favorite: false,
	})]);
	let id = listed.machines[0]!.id as string;
	for (
		let [action, data] of [["label", { label: "mine" }], ["shared", { shared: false }], [
			"revoke",
			{},
		]] as const
	) {
		let refused = await teammate.request.post(`${ORIGIN}/api/connector/machines/${id}/${action}`, {
			data,
			headers: { origin: ORIGIN },
		});
		expect(refused.status(), action).toBe(404);
	}
	await expect(owner.getByRole("switch", { name: "Share Build box with teammates" }))
		.toHaveAttribute("aria-checked", "true");

	// Someone who can't push to the repository never sees it.
	await reader.goto(`${ORIGIN}/machines`);
	await expect(reader.getByRole("heading", { name: "Add your first machine" })).toBeVisible();
	await expect(machinesTable(reader)).toHaveCount(0);

	// Offline, it stays listed, with when it was last seen.
	await box.disconnect();
	await expect(row).toContainText("Last seen", { timeout: 15_000 });
	await expect(row).not.toContainText("Connected");

	// Its owner stops sharing it: it leaves the teammate's page.
	await share(owner, "Build box", false);
	await expect(machinesTable(teammate)).toHaveCount(0, { timeout: 15_000 });
});

test("on a phone, a teammate's shared machine is a row of the one list, with its owner and version", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	await machine(owner, "Build box", true, { service: true });
	await share(owner, "Build box");
	let page = await open(browser, "drew", room, PHONE);
	await page.goto(`${ORIGIN}/machines`);
	let row = page.getByRole("listitem").filter({ hasText: "Build box" });
	await expect(row).toBeVisible({ timeout: 15_000 });
	await expect(page.getByRole("region", { name: "Shared with you" })).toHaveCount(0);
	await expect(row).toContainText("casey");
	await expect(row).toContainText(`chopin ${RELEASE}`);
	await expect(row.getByRole("button", { name: "Favorite Build box" })).toBeVisible();
	// Its view offers the star and nothing only its owner changes.
	await row.locator(".machines-row").click();
	let actions = page.getByRole("list", { name: "Actions for Build box" });
	await expect(actions.getByRole("button", { name: "Set as favorite" })).toBeVisible();
	await expect(actions.getByRole("button")).toHaveCount(1);
	await shoot(page, "machines-shared-phone");
});

test("anyone who can edit a document chooses a teammate's shared machine for its Planner; its creator's own choice decides", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	await seedChannel(PORT, room, "# Shared machine\n\nThe Planner runs where it is chosen.\n", {
		graph: GRAPH,
	});
	let owner = await open(browser, "casey", room, DESKTOP);
	let box = await machine(owner, "Build box", true, { service: true });
	await machine(owner, "Desk", true);
	// drew created the document and has a machine of their own; quinn edits it and has none.
	let creator = await open(browser, "drew", room, DESKTOP);
	await createdBy(room, "drew");
	let laptop = await machine(creator, "Laptop", true);
	let editor = await open(browser, "quinn", room, DESKTOP);
	let reader = await openReader(browser, room);

	// Not shared, nothing of casey's is offered; a reader has no machine button at all.
	await editor.reload();
	await ready(editor);
	await expect(runsOnButton(editor)).toHaveCount(0);
	await expect(runsOnButton(reader)).toHaveCount(0);
	expect(
		(await (await reader.request.get(`${ORIGIN}/api/documents/${room}/machine`)).json() as {
			machines: unknown[];
		}).machines,
	).toEqual([]);

	// Shared, Build box is offered to the editor among the Cloud machines, Desk is not, and no
	// group is named for its owner.
	await share(owner, "Build box");
	await editor.reload();
	await ready(editor);
	let menu = await runOn(editor);
	let group = menu.getByRole("group", { name: "Cloud" });
	await expect(group.getByRole("menuitemradio")).toHaveCount(1);
	let item = group.getByRole("menuitemradio", { name: /^Build box/ });
	await expect(item).toContainText("Connected");
	await expect(item).not.toHaveAttribute("aria-disabled", "true");
	await expect(menu.getByText("Desk")).toHaveCount(0);
	await expect(menu.getByRole("group", { name: "Local" })).toHaveCount(0);
	await expect(menu.getByRole("group", { name: /^Shared by/ })).toHaveCount(0);
	await shoot(editor, "shared-machine-menu");

	// quinn chooses it: Build box is asked to run the Planner, and the button says where.
	await item.click();
	await expect(menu).toBeHidden();
	await expect(runsOnButton(editor)).toHaveAccessibleName(/^Runs on Build box/);
	let asked = await box.poll([]);
	expect(asked).toEqual({
		kind: "planners",
		planners: [{ id: room, url: expect.stringContaining(ORIGIN) }],
	});
	// The machine is one quinn can see in their own menu, so Chat names it rather than its owner.
	await expectTold(editor, "Connecting to Build box");
	await expect(machineButton(editor)).toHaveAccessibleName(
		"Runs on Build box. Connecting to Build box",
	);
	// Quinn's builds run there too: Build plan is ready, not greyed out.
	let plan = editor.getByRole("button", { name: "Build plan", exact: true });
	await expect(plan).toBeVisible();
	await expect(plan).not.toHaveAttribute("aria-disabled", "true");
	await shoot(editor, "shared-machine-chosen");

	// drew, who created the document, chooses their own machine: that decides, so Build box stops
	// and quinn's choice goes.
	await (await runOn(creator)).getByRole("menuitemradio", { name: /^Laptop/ }).click();
	await expect(runsOnButton(creator)).toHaveAccessibleName(/^Runs on Laptop/);
	expect(await box.poll([room])).toEqual({
		kind: "planners",
		planners: [],
		stopped: { [room]: expect.stringContaining("drew chose another machine") },
	});
	expect(await laptop.poll([])).toMatchObject({ kind: "planners" });
	await editor.reload();
	await ready(editor);
	await expect(runsOnButton(editor)).toHaveAccessibleName(/^Runs on: no machine connected/);

	// Offline, its row stays but can't be chosen.
	await box.disconnect();
	await editor.reload();
	await ready(editor);
	menu = await runOn(editor);
	let offline = menu.getByRole("group", { name: "Cloud" })
		.getByRole("menuitemradio", { name: /^Build box/ });
	await expect(offline).toHaveAttribute("aria-disabled", "true");
	await expect(offline).toContainText("Offline");
	await editor.keyboard.press("Escape");

	// Its owner stops sharing it: the machine leaves the menu.
	await share(owner, "Build box", false);
	await editor.reload();
	await ready(editor);
	await expect(runsOnButton(editor)).toHaveCount(0);
});

test("a shared machine with no checkouts serves every repository its owner can push to, and builds there", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	await seedChannel(PORT, room, "# Shared machine\n\nIt is built where it is chosen.\n", {
		graph: GRAPH,
	});
	let owner = await open(browser, "casey", room, DESKTOP);
	// Build box clones what it needs, so it connects with no checkout at all.
	let box = await machine(owner, "Build box", true, { service: true, bare: true });
	await share(owner, "Build box");

	// tessa has opened no document: the Machines page still lists it, in its one table among her
	// own, for octo-org/score, which she and casey can both push to, and its owner's name lines up
	// with its column.
	let context = await browser.newContext(DESKTOP);
	let page = await context.newPage();
	await authenticate(page, "tessa", ORIGIN);
	await page.goto(`${ORIGIN}/machines`);
	let table = machinesTable(page);
	await expect(table).toBeVisible({ timeout: 15_000 });
	let row = table.getByRole("row", { name: /Build box/ });
	await expect(row).toContainText("casey");
	await expect(row).toContainText("Connected");
	let versionOffset = await left(row.getByText(`chopin ${RELEASE}`))
		- await left(table.getByRole("columnheader", { name: "Version" }));
	let ownerOffset = await left(row.getByText("casey", { exact: true }))
		- await left(table.getByRole("columnheader", { name: "Owner" }));
	expect(Math.abs(ownerOffset - versionOffset)).toBeLessThan(1.5);
	await shoot(page, "machines-shared-no-checkout");

	// Her document's machine menu offers it among the Cloud machines, and choosing it is a choice
	// like any.
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	let menu = await runOn(page);
	let item = menu.getByRole("group", { name: "Cloud" })
		.getByRole("menuitemradio", { name: /^Build box/ });
	await expect(item).toContainText("Connected");
	await item.click();
	await expect(menu).toBeHidden();
	await expect(runsOnButton(page)).toHaveAccessibleName(/^Runs on Build box/);

	// Build plan is ready, and pressing it queues the build on casey's machine, for tessa.
	let plan = page.getByRole("button", { name: "Build plan", exact: true });
	await expect(plan).toBeVisible();
	await expect(plan).not.toHaveAttribute("aria-disabled", "true");
	await shoot(page, "shared-machine-build-plan");
	await plan.click();
	expect(await box.work()).toEqual({
		id: expect.any(String),
		kind: "implementation",
		documentId: room,
	});
	let snapshot = await (await page.request.get(`${ORIGIN}/api/channels/${room}/implementation`))
		.json() as {
			build: { id: string; user: string; machineOwner: string; state: string };
			startedBy: string;
			buildMachines: Record<string, { label: string; owner: string }>;
		};
	expect(snapshot).toMatchObject({
		build: { state: "queued", machineOwner: expect.any(String) },
		startedBy: "tessa",
	});
	expect(snapshot.build.user).not.toBe(snapshot.build.machineOwner);
	expect(snapshot.buildMachines[snapshot.build.id]).toMatchObject({
		label: "Build box",
		owner: "casey",
	});
	await shoot(page, "shared-machine-building");
});

test("on a phone, the machine sheet lists a teammate's shared machine plainly among the Cloud machines", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	await machine(owner, "Build box", true, { service: true });
	await share(owner, "Build box");
	let page = await open(browser, "quinn", room, PHONE);
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: "Chat", exact: true }).tap();
	await page.locator(".phone-top-bar").getByRole("button", { name: /^Runs on/ }).tap();
	let sheet = page.getByRole("dialog", { name: "Runs on", exact: true });
	let group = sheet.getByRole("group", { name: "Cloud" });
	await expect(group.getByRole("menuitemradio", { name: /^Build box/ })).toContainText("Connected");
	await expect(sheet.getByRole("group", { name: /^Shared by/ })).toHaveCount(0);
	await shoot(page, "shared-machine-phone-sheet");
	await group.getByRole("menuitemradio", { name: /^Build box/ }).tap();
	await expect(sheet).toBeHidden();
	await expect(page.locator(".phone-top-bar").getByRole("button", { name: /^Runs on/ }))
		.toHaveAccessibleName(/^Runs on Build box/);
});

test("the sidebar counts and lists a teammate's shared machine with the person's own, and chooses it as their default", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	let box = await machine(owner, "Build box", true, { service: true });
	let page = await open(browser, "drew", room, DESKTOP);
	await machine(page, "Laptop", true);
	await page.reload();
	await ready(page);
	let entry = machinesEntry(page);
	let live = { timeout: 15_000 };
	await expect(entry).toHaveAccessibleName("Machines, 1 connected", live);
	await expect(entry).toContainText("1/1");

	// casey shares Build box: it counts with drew's own machine, 2 of 2.
	await share(owner, "Build box");
	await expect(entry).toHaveAccessibleName("Machines, 2 connected", live);
	await expect(entry).toContainText("2/2");
	await shoot(page, "machines-count-shared", entry);

	// The menu lists it beside his own, plainly, under Local and Cloud, with no group of its own.
	await entry.click();
	let menu = page.getByRole("menu");
	let option = (name: string) => menu.getByRole("menuitemradio", { name: new RegExp(`^${name}`) });
	await expect(menu.getByText("Local", { exact: true })).toBeVisible();
	await expect(menu.getByText("Cloud", { exact: true })).toBeVisible();
	await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
	await expect(option("Laptop")).toContainText("Connected");
	await expect(option("Build box")).toContainText("Connected");
	await expect(menu.getByText(/Shared (by|with)/)).toHaveCount(0);
	await expect(option("Any connected")).toHaveAttribute("aria-checked", "true");
	await shoot(page, "machines-menu-shared");

	// Choosing it makes it his default, which Automatic prefers for his documents.
	await option("Build box").click();
	await expect(menu).toBeHidden();
	await entry.click();
	await expect(option("Build box")).toHaveAttribute("aria-checked", "true");
	await expect(option("Any connected")).toHaveAttribute("aria-checked", "false");
	await page.keyboard.press("Escape");
	let listed = await (await page.request.get(`${ORIGIN}/api/connector/machines`)).json() as {
		machines: Array<{ label: string; favorite: boolean; teammate: boolean }>;
	};
	expect(listed.machines.map(value => [value.label, value.teammate, value.favorite]).sort())
		.toEqual([["Build box", true, true], ["Laptop", false, false]]);

	// The Machines page lists them in one table and counts both, with his default starred.
	await page.goto(`${ORIGIN}/machines`);
	let table = machinesTable(page);
	await expect(page.getByText("2 machines", { exact: true })).toBeVisible();
	await expect(table.getByRole("row", { name: /Laptop/ })).toBeVisible();
	let theirs = table.getByRole("row", { name: /Build box/ });
	await expect(theirs.getByRole("button", { name: "Remove Build box as favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	await expect(theirs.getByRole("switch")).toBeDisabled();
	await expect(table.getByRole("row", { name: /Laptop/ }).getByRole("switch")).toBeEnabled();
	await shoot(page, "machines-table-shared-and-own");
	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	await expect(runsOnButton(page)).toHaveAccessibleName(/^Runs on Build box/, live);

	// The document's own menu lists the same machines the same way, Build box the one in use.
	let runs = await runOn(page);
	await expect(runs.getByRole("group", { name: "Local" }).getByRole("menuitemradio"))
		.toHaveCount(1);
	let cloud = runs.getByRole("group", { name: "Cloud" });
	await expect(cloud.getByRole("menuitemradio", { name: /^Build box/ }))
		.toHaveAttribute("aria-checked", "true");
	await expect(runs.getByRole("group", { name: /^Shared by/ })).toHaveCount(0);
	await shoot(page, "machine-button-menu-shared");
	await page.keyboard.press("Escape");

	// Offline, the count says so, and the warning says the default is the one that is.
	await box.disconnect();
	await expect(entry).toHaveAccessibleName(/^Machines, 1 of 2 connected/, live);
	await expect(entry).toHaveAccessibleName(/your default is offline$/);
	await expect(entry).toContainText("1/2");

	// Its owner stops sharing it: the count, the menu and drew's default all let it go.
	await share(owner, "Build box", false);
	await expect(entry).toHaveAccessibleName("Machines, 1 connected", live);
	await expect(entry).toContainText("1/1");
	await entry.click();
	await expect(option("Any connected")).toHaveAttribute("aria-checked", "true");
	await expect(menu.getByRole("menuitemradio", { name: /^Build box/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	let after = await (await page.request.get(`${ORIGIN}/api/connector/machines`)).json() as {
		machines: Array<{ label: string; favorite: boolean }>;
	};
	expect(after.machines.map(value => [value.label, value.favorite])).toEqual([["Laptop", false]]);
});

test("teammates' shared machines are sorted with the person's own, newest paired first in Local and Cloud, in the Machines menu, the Machines table and the document's menu", async ({ browser }) => {
	test.setTimeout(240_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	let page = await open(browser, "drew", room, DESKTOP);
	// Paired in this order, oldest first: neither person's machines are all older than the other's.
	await machine(page, "Laptop", true);
	await machine(owner, "Studio", true);
	await machine(page, "Desk", true);
	await machine(owner, "Build box", true, { service: true });
	await machine(page, "Rack", true, { service: true });
	await machine(owner, "Edge", true, { service: true });
	for (let label of ["Studio", "Build box", "Edge"]) await share(owner, label);
	let live = { timeout: 15_000 };
	await page.reload();
	await ready(page);
	let entry = machinesEntry(page);
	await expect(entry).toContainText("6/6", live);

	// Local and Cloud each list the newest first, a teammate's among the person's own.
	await entry.click();
	let menu = page.getByRole("menu");
	await expect(menu.getByRole("menuitemradio")).toHaveText(
		[/^Any connected/, /^Desk/, /^Studio/, /^Laptop/, /^Edge/, /^Rack/, /^Build box/],
		live,
	);
	await expect(menu.getByText(/Shared (by|with)/)).toHaveCount(0);
	await shoot(page, "machines-menu-order");
	await page.keyboard.press("Escape");

	await page.goto(`${ORIGIN}/machines`);
	let table = machinesTable(page);
	await expect(page.getByText("6 machines", { exact: true })).toBeVisible();
	await expect(table.getByRole("row")).toHaveText(
		[/^Machine/, /^Local/, /^Desk/, /^Studio/, /^Laptop/, /^Cloud/, /^Edge/, /^Rack/, /^Build box/],
		live,
	);
	await shoot(page, "machines-table-order");

	await page.goto(`${ORIGIN}${roomPath(room)}`);
	await ready(page);
	let runs = await runOn(page);
	await expect(runs.getByRole("group", { name: "Local" }).getByRole("menuitemradio")).toHaveText(
		[/^Desk/, /^Studio/, /^Laptop/],
		live,
	);
	await expect(runs.getByRole("group", { name: "Cloud" }).getByRole("menuitemradio")).toHaveText(
		[/^Edge/, /^Rack/, /^Build box/],
		live,
	);
	await shoot(page, "machine-button-menu-order");
});

test("with no machine of their own, a person still opens the Machines menu to a teammate's shared machine, which names its owner only beside a machine of the same name", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	await machine(owner, "Desk", true);
	await share(owner, "Desk");
	let page = await open(browser, "tessa", room, DESKTOP);
	let entry = machinesEntry(page);
	let live = { timeout: 15_000 };

	// Not a link to the page: the entry opens the menu, with the shared machine in it.
	await expect(entry).toHaveAccessibleName("Machines, 1 connected", live);
	await expect(entry).toContainText("1/1");
	await entry.click();
	let menu = page.getByRole("menu");
	await expect(menu.getByRole("menuitemradio", { name: /^Desk/ })).toContainText("Connected");
	await expect(menu.getByRole("menuitem", { name: "Manage machines" })).toBeVisible();
	await page.keyboard.press("Escape");

	// Her document's machine button is there for the same reason, and its menu lists it plainly.
	let runs = await runOn(page);
	await expect(
		runs.getByRole("group", { name: "Local" }).getByRole("menuitemradio", {
			name: /^Desk/,
		}),
	).toHaveCount(1);
	// The machine rows do not name its owner; the note above them may, as it names a login.
	await expect(runs.getByRole("menuitemradio").getByText("casey")).toHaveCount(0);
	await page.keyboard.press("Escape");

	// A machine of her own with the same name: the teammate's says whose it is, hers does not.
	await machine(page, "Desk", true);
	await page.reload();
	await ready(page);
	await expect(entry).toHaveAccessibleName("Machines, 2 connected", live);
	await entry.click();
	await expect(menu.getByRole("menuitemradio", { name: /^Desk casey/ })).toHaveCount(1);
	await expect(menu.getByRole("menuitemradio", { name: /^Desk Connected/ })).toHaveCount(1);
	await shoot(page, "machines-menu-same-name");
	await page.keyboard.press("Escape");
	runs = await runOn(page);
	await expect(runs.getByRole("menuitemradio", { name: /^Desk casey/ })).toHaveCount(1);
	await expect(runs.getByRole("menuitemradio", { name: /^Desk Connected/ })).toHaveCount(1);
});

/**
 * Choose `row` in the machine menu and read what the page says from then on. The button names
 * `to` at once; from then until the person has read it, nothing says `from` (the machine's name,
 * or whose it is by login), by the button or by the live region, and "Connecting to" the new one
 * comes within a moment, not after the grace a restart's silence is given.
 */
async function moveTo(
	page: Page,
	row: RegExp,
	{ from, to }: { from: RegExp; to: string },
) {
	let stop = await sampling(page);
	await (await runOn(page)).getByRole("menuitemradio", { name: row }).click();
	await expectTold(page, `Connecting to ${to}`);
	await page.waitForTimeout(800);
	let samples = await stop();
	let named = samples.findIndex(sample => sample.name.startsWith(`Runs on ${to}`));
	let connecting = samples.findIndex(sample => sample.name.includes(`Connecting to ${to}`));
	expect(named, JSON.stringify(samples)).toBeGreaterThanOrEqual(0);
	expect(connecting).toBeGreaterThanOrEqual(named);
	// Nothing is said of the machine just left once the button names the new one.
	for (let sample of samples.slice(named)) {
		expect(`${sample.name} | ${sample.strip} | ${sample.said}`, `at ${sample.at} ms`).not.toMatch(
			from,
		);
	}
	// The new one is said as soon as it is known, well inside the 1.5 s a restart is given.
	expect(samples[connecting]!.at - samples[named]!.at).toBeLessThan(1_200);
	expect(samples.at(-1)).toMatchObject({ name: `Runs on ${to}. Connecting to ${to}`, strip: "" });
}

test("choosing another machine says that machine at once, and never names the one just left, whether it was the person's own or a teammate's", async ({ browser }) => {
	test.setTimeout(180_000);
	let room = await remoteServer();
	let owner = await open(browser, "casey", room, DESKTOP);
	await machine(owner, "Build box", true, { service: true });
	await share(owner, "Build box");
	// mona created the document and has a machine of her own, besides casey's shared one.
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");
	await machine(page, "Box A", true);
	await page.reload();
	await ready(page);
	await expectTold(page, "Connecting to Box A");

	await moveTo(page, /^Build box/, { from: /Box A/, to: "Build box" });
	// A teammate's machine is named by its owner's login while the list that names it is not read
	// yet, and that must not be what is said of the one just left.
	await moveTo(page, /^Box A/, { from: /Build box|@casey/, to: "Box A" });
	await moveTo(page, /^Build box/, { from: /Box A/, to: "Build box" });
});

test("a person whose choice does not place the document's replies is told whose does, and the status goes on naming where they are", async ({ browser }) => {
	test.setTimeout(150_000);
	let room = await remoteServer();
	// drew created the document and chose his Laptop for it; quinn edits it and has a machine too.
	let creator = await open(browser, "drew", room, DESKTOP);
	await createdBy(room, "drew");
	await machine(creator, "Laptop", true);
	let list = await (await creator.request.get(`${ORIGIN}/api/documents/${room}/machine`))
		.json() as { machines: Array<{ id: string; label: string }> };
	let chosen = await creator.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
		data: { machine: list.machines.find(value => value.label === "Laptop")!.id },
		headers: { origin: ORIGIN },
	});
	expect(chosen.status()).toBe(200);
	let page = await open(browser, "quinn", room, DESKTOP);
	await machine(page, "Quinn box", true);
	await page.reload();
	await ready(page);
	await expectTold(page, "Connecting to @drew's machine");

	// The menu says the document's creator decides, before and after they choose theirs.
	let menu = await runOn(page);
	let note = menu.getByRole("group", { name: "Replies" });
	await expect(note).toHaveText(
		"The document's creator chose where its replies come from, so your choice runs your builds and runs.",
	);
	let stop = await sampling(page);
	await menu.getByRole("menuitemradio", { name: /^Quinn box/ }).click();
	await expect(menu).toBeHidden();
	// The button names quinn's choice, and the state still tells where the replies are asked for:
	// drew's machine, without a gap or another name.
	await expect(machineButton(page)).toHaveAccessibleName(
		"Runs on Quinn box. Connecting to @drew's machine",
	);
	await page.waitForTimeout(2_500);
	let samples = await stop();
	for (let sample of samples) {
		expect(`${sample.name.replace(/^Runs on [^.]+\. /, "")} | ${sample.said}`)
			.not.toContain("Quinn box");
	}
	expect(samples.at(-1)).toMatchObject({
		name: "Runs on Quinn box. Connecting to @drew's machine",
		strip: "",
	});
	expect(samples.filter(sample => !sample.name.includes("Connecting to @drew's machine")))
		.toEqual([]);
	await runOn(page);
	await expect(note).toBeVisible();
	await shoot(page, "planner-creator-decides");
	// The creator is not told it of himself.
	await creator.reload();
	await ready(creator);
	await expect((await runOn(creator)).getByRole("group", { name: "Replies" })).toHaveCount(0);
});

test("a machine whose connector cannot say why its backend keeps stopping is said not to connect, with the release to update, and goes when it attaches", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP, { listen: true });
	await createdBy(room, "mona");
	// chopin 0.0.22 starts a backend for each launch and has no way to say that it exited.
	let studio = await machine(page, "studio", true, { version: "0.0.22" });
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);
	await expectTold(page, "Connecting to studio");

	// Its backend is launched twice and never attaches: Chopin cannot know it exited, so it still
	// only waits.
	await studio.launch(room);
	await studio.launch(room);
	await page.waitForTimeout(2_000);
	await expectTold(page, "Connecting to studio");

	// The third launch says the first two ended: the button says it can't connect, and its menu says
	// why in a sentence and what to update, with the machine's own words under Show details.
	await studio.launch(room);
	await expectTold(page, "Can't connect to studio.");
	await expect(announced(page)).toHaveText("Can't connect to studio.");
	await machineButton(page).click();
	let steps = page.getByRole("menu", { name: "Runs on", exact: true })
		.getByRole("group", { name: "Can't connect to studio", exact: true });
	await expect(steps).toContainText("It runs an older chopin that can't say why it stops.");
	await expect(steps.locator(".fix-steps-step").first()).toHaveText(
		/^On studio, update chopin:chopin update/,
	);
	await steps.getByRole("menuitem", { name: "Show details" }).click();
	await expect(steps.locator(".fix-steps-output")).toHaveText(
		new RegExp(
			"^It started and stopped again before it connected\\. It runs chopin 0\\.0\\.22, which "
				+ "can't say why: run `chopin update` on it\nLast tried at [^.]+\\.$",
		),
	);
	await shoot(page, "planner-silent-connector");
	await page.keyboard.press("Escape");

	// Once its backend attaches there is nothing left to say.
	let link = await studio.backend(room);
	await expectHealthy(machineButton(page));
	await expect(strip(page)).toHaveCount(0);
	await expect(page.getByText("chopin update")).toHaveCount(0);
	await link.detach();
});

/**
 * Records every state the machine button draws from now on, in the page, each time it changes: its
 * dot and what its name says of the Planner, without the machine it names, which the choice itself
 * changes. Also what the live region says from then on, each time it changes.
 */
async function recordStates(page: Page) {
	await page.evaluate(() => {
		let w = window as unknown as { states: string[]; spoken: string[] };
		w.states = [];
		w.spoken = [];
		// What was said before the recording began is not said again by it.
		let said = document.querySelector("[data-connection-status]")?.textContent ?? "";
		let read = () => {
			let button = document.querySelector('button[aria-label^="Runs on"]');
			let name = button?.getAttribute("aria-label") ?? "";
			let state = `${button?.getAttribute("data-planner") ?? "quiet"}: ${
				name.replace(/^Runs on [^.]+(\. )?/, "")
			}`;
			if (w.states.at(-1) !== state) w.states.push(state);
			let now = document.querySelector("[data-connection-status]")?.textContent ?? "";
			if (now !== said) {
				said = now;
				if (now) w.spoken.push(now);
			}
			requestAnimationFrame(read);
		};
		read();
	});
	return () =>
		page.evaluate(() => {
			let w = window as unknown as { states: string[]; spoken: string[] };
			return { states: w.states, spoken: w.spoken };
		});
}

for (
	let [from, to] of [
		["attached", "attaches"],
		["attached", "can't start"],
		["connecting", "attaches"],
		["connecting", "never answers"],
	] as const
) {
	test(`moving the document from a machine that is ${from} to one that ${to} is one state, connecting, with nothing between`, async ({ browser }) => {
		test.setTimeout(120_000);
		let room = await remoteServer();
		let page = await open(browser, "mona", room, DESKTOP);
		await createdBy(room, "mona");
		let a = await machine(page, "Box A", true);
		let b = await machine(page, "Box B", true);
		await page.reload();
		await ready(page);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
			data: { machine: list.machines.find(value => value.label === "Box A")!.id },
			headers: { origin: ORIGIN },
		});
		expect(chosen.status()).toBe(200);
		expect((await a.poll([])).planners).toHaveLength(1);
		let linkA = from === "attached" ? await a.backend(room) : undefined;
		let button = machineButton(page);
		if (linkA) await expectHealthy(button);
		else await expect(button).toHaveAccessibleName("Runs on Box A. Connecting to Box A");

		let stop = await recordStates(page);
		await (await runOn(page)).getByRole("menuitemradio", { name: /^Box B/ }).click();
		await expect(button).toHaveAccessibleName("Runs on Box B. Connecting to Box B");
		// chopin's own presence says the same, never the old machine's attached state.
		let input = chatInput(page);
		await fillChat(input, "@");
		await expect(
			page.getByRole("listbox", { name: "Mentions" }).getByRole("option", { name: /^chopin/i }),
		).toHaveAccessibleName(/^chopin, agent, Connecting$/i);
		await fillChat(input, "");
		await shoot(page, `switch-from-${from}-connecting`);
		// Box B's connector is asked to run it, as its next poll is told; it then attaches, fails to,
		// or never answers.
		expect((await b.poll([])).planners).toHaveLength(1);
		await page.waitForTimeout(2_000);
		let linkB = to === "attaches" ? await b.backend(room) : undefined;
		if (to === "can't start") {
			expect((await b.reportFailure(refused(room, 2))).status).toBe(200);
		}
		if (to === "attaches") await expectHealthy(button);
		if (to === "can't start") await expect(button).toHaveAttribute("data-planner", "failing");
		await page.waitForTimeout(to === "never answers" ? 6_000 : 1_500);
		let { states, spoken } = await stop();
		let before = from === "attached" ? "quiet: " : "starting: Connecting to Box A";
		let after = to === "attaches"
			? ["quiet: "]
			: to === "can't start"
			? ["failing: Can't connect to Box B."]
			: [];
		// Exactly: what was, then connecting to Box B once, then what it came to. No blink, no idle,
		// no state of the machine just left, and no return said between.
		expect(states).toEqual([before, "starting: Connecting to Box B", ...after]);
		expect(spoken.filter(words => /Box A|machine is back|Back/.test(words))).toEqual([]);
		// A screen reader hears the move as it begins, connecting to Box B, once.
		expect(spoken.filter(words => words === "Connecting to Box B")).toHaveLength(1);
		await shoot(page, `switch-from-${from}-${to.replace(/\W+/g, "-")}`);
		await linkA?.detach().catch(() => {});
		await linkB?.detach().catch(() => {});
	});
}

/**
 * Records, on every frame, the machine button's dot (its planner state and computed colour), what its
 * name says of the Planner and why it says it can't connect, each time any of them changes.
 */
async function recordDots(page: Page) {
	await page.evaluate(() => {
		let w = window as unknown as { dots: string[] };
		w.dots = [];
		let read = () => {
			let button = document.querySelector('button[aria-label^="Runs on"]');
			let dot = button?.querySelector(".machine-glyph-dot");
			let colour = dot ? getComputedStyle(dot).backgroundColor : "none";
			let words = (button?.getAttribute("aria-label") ?? "").replace(/^Runs on [^.]+(\. )?/, "");
			let described = button?.getAttribute("aria-describedby");
			let why = described ? document.getElementById(described)?.textContent ?? "" : "";
			let frame = `${
				button?.getAttribute("data-planner") ?? "quiet"
			} ${colour} | ${words} | ${why}`;
			if (w.dots.at(-1) !== frame) w.dots.push(frame);
			requestAnimationFrame(read);
		};
		read();
	});
	return () => page.evaluate(() => (window as unknown as { dots: string[] }).dots);
}

/** A connector's report that `document`'s backend stopped `attempts` times in a row, for `reason`. */
function stopped(document: string, attempts: number, reason: string) {
	return { document, failure: { attempts, how: "exit 1", reason, at: Date.now() } };
}

const REASON_A = "exit 127: /usr/bin/env: 'node': No such file or directory";
const REASON_B = "EACCES: permission denied, open '~/.config/claude'";
/** What each machine's people are told of those: their kinds and how the backend ended. */
const SHOWN_A = startFailureSaid("not-found", "exit 1");
const SHOWN_B = startFailureSaid("not-allowed", "exit 1");

for (
	let [from, to] of [
		["can't connect", "attaches"],
		["attached", "can't start"],
		["can't connect", "can't start for another reason"],
		["can't connect", "attaches, on Default machine"],
	] as const
) {
	test(`after a move from a machine that ${from} to one that ${to}, every mark of the machine is the new one's`, async ({ browser }) => {
		test.setTimeout(150_000);
		let room = await remoteServer();
		let page = await open(browser, "mona", room, DESKTOP);
		await createdBy(room, "mona");
		let a = await machine(page, "Box A", true);
		let b = await machine(page, "Box B", true);
		await page.reload();
		await ready(page);
		let list = await (await page.request.get(`${ORIGIN}/api/documents/${room}/machine`))
			.json() as { machines: Array<{ id: string; label: string }> };
		let id = (label: string) => list.machines.find(value => value.label === label)!.id;
		let defaults = to.endsWith("Default machine");
		let favor = async (label: string) => {
			let favorite = await page.request.post(
				`${ORIGIN}/api/connector/machines/${id(label)}/favorite`,
				{ data: { favorite: true }, headers: { origin: ORIGIN } },
			);
			expect(favorite.status()).toBe(200);
		};
		// On Default machine nobody chooses: the person's favorite runs it, and moving the favorite
		// moves the document, as the Machines page does.
		if (defaults) await favor("Box A");
		else {
			let chosen = await page.request.post(`${ORIGIN}/api/documents/${room}/machine`, {
				data: { machine: id("Box A") },
				headers: { origin: ORIGIN },
			});
			expect(chosen.status()).toBe(200);
		}
		// The room's word of the Planner reaches the page a moment after the list does, as it can on a
		// hosted deployment, where the word is read from storage after the choice is answered.
		await page.routeWebSocket("**/ws?**", socket => {
			let server = socket.connectToServer();
			let queue = Promise.resolve();
			server.onMessage(message => {
				let late = typeof message === "string" && message.includes('"session:planner"');
				queue = queue.then(() =>
					late ? new Promise(resolve => setTimeout(resolve, 1_500)) : undefined
				)
					.then(() => socket.send(message));
			});
		});
		await page.reload();
		await ready(page);
		expect((await a.poll([])).planners).toHaveLength(1);
		let button = machineButton(page);
		let linkA = from === "attached" ? await a.backend(room) : undefined;
		if (linkA) await expectHealthy(button);
		else {
			expect((await a.reportFailure(stopped(room, 2, REASON_A))).status).toBe(200);
			await expect(button).toHaveAttribute("data-planner", "failing");
		}
		let dot = button.locator(".machine-glyph-dot");
		let failingColour = from === "attached"
			? undefined
			: await dot.evaluate(node => getComputedStyle(node).backgroundColor);
		let stop = await recordDots(page);
		if (defaults) {
			await favor("Box B");
			// The page reads its machine list again, as it does on focus.
			await page.evaluate(() => dispatchEvent(new Event("focus")));
		} else await (await runOn(page)).getByRole("menuitemradio", { name: /^Box B/ }).click();
		expect((await b.poll([])).planners).toHaveLength(1);
		let linkB = to.startsWith("attaches") ? await b.backend(room) : undefined;
		if (to.startsWith("can't")) {
			expect(
				(await b.reportFailure(stopped(room, 2, to === "can't start" ? REASON_A : REASON_B)))
					.status,
			).toBe(200);
			await expect(button).toHaveAccessibleName(/\. Can't connect to Box B\.$/);
		} else {
			await expectHealthy(button);
		}
		await page.waitForTimeout(1_500);
		let frames = await stop();
		let shot = `dots-${from}-to-${to}`.replace(/\W+/g, "-");
		await shoot(page, shot);

		// From the move on, nothing says Box A, and the dot is the warning colour only while the words
		// say Box B can't connect.
		// A move nobody chose (Default machine following the favorite) may go straight to attached,
		// so it begins with the first change; a chosen one with the first word of Box B.
		let moved = defaults ? 1 : frames.findIndex(frame => frame.includes("Box B"));
		expect(moved, frames.join("\n")).toBeGreaterThanOrEqual(0);
		expect(frames.length, frames.join("\n")).toBeGreaterThan(moved);
		await expect(button).toHaveAccessibleName(/^Runs on Box B(\.|$)/);
		let why = to === "can't start"
			? "A program it needs can't be found on it."
			: "It isn't allowed to run something it needs.";
		// The colours main's palette gives each state: the warning icon role where it can't connect,
		// the machine's own success green once it has, as the browser computes them.
		let [warning, connected] = await page.evaluate(() =>
			["--color-warning-icon", "--color-success"].map(token => {
				let probe = document.createElement("span");
				probe.style.background = `var(${token})`;
				document.body.append(probe);
				let colour = getComputedStyle(probe).backgroundColor;
				probe.remove();
				return colour;
			})
		);
		for (let frame of frames) {
			if (frame.startsWith("failing ")) expect(frame, frames.join("\n")).toContain(` ${warning} |`);
			if (frame.startsWith("quiet ")) expect(frame, frames.join("\n")).toContain(` ${connected} |`);
		}
		for (let frame of frames.slice(moved)) {
			let all = frames.join("\n");
			expect(frame, all).not.toContain("Box A");
			let failing = frame.startsWith("failing ");
			// The warning is Box B's own, with Box B's reason, and only where Box B can't start.
			if (failing) {
				expect(to.startsWith("can't"), all).toBe(true);
				expect(frame, all).toContain(`| Can't connect to Box B. | ${why}`);
			}
			if (failingColour && !failing) expect(frame, all).not.toContain(failingColour);
		}
		let last = frames.at(-1)!;
		expect(last.startsWith(to.startsWith("can't") ? "failing " : "quiet "), frames.join("\n"))
			.toBe(true);

		// The menu explains Box B, with Box B's own reason, or nothing at all once it attached.
		let menu = await runOn(page);
		let steps = menu.getByRole("group", { name: "Can't connect to Box B", exact: true });
		await expect(menu.getByRole("group", { name: "Can't connect to Box A", exact: true }))
			.toHaveCount(0);
		if (to.startsWith("can't")) {
			await steps.getByRole("menuitem", { name: "Show details" }).click();
			await expect(steps.locator(".fix-steps-output")).toContainText(
				to === "can't start" ? SHOWN_A : SHOWN_B,
			);
			if (to !== "can't start") {
				await expect(steps.locator(".fix-steps-output")).not.toContainText(SHOWN_A);
				await expect(steps).toContainText("It isn't allowed to run something it needs.");
			}
		} else {
			await expect(steps).toHaveCount(0);
			await expect(menu.getByRole("group", { name: "Connection", exact: true })).toHaveCount(0);
		}
		await shoot(page, `${shot}-menu`);
		await page.keyboard.press("Escape");
		// chopin's presence says the same.
		let input = chatInput(page);
		await fillChat(input, "@");
		await expect(
			page.getByRole("listbox", { name: "Mentions" }).getByRole("option", { name: /^chopin/i }),
		).toHaveAccessibleName(
			to.startsWith("can't") ? /^chopin, agent, Can't connect$/i : /^chopin, agent, Active$/i,
		);
		await fillChat(input, "");
		await linkA?.detach().catch(() => {});
		await linkB?.detach().catch(() => {});
	});
}

const MODELS: CapabilityCatalog = {
	models: {
		available: [
			{
				id: "acme/large",
				name: "Large",
				provider: { id: "acme", name: "Acme" },
				thinkingLevels: ["low", "high"],
			},
			{ id: "acme/small", name: "Small", provider: { id: "acme", name: "Acme" } },
		],
		default: { id: "acme/small" },
	},
};

/** The document's model choice, stored as a person's pick in the composer stores it. */
async function savedChoice(
	room: string,
	handle: string,
	model: string,
	level: string,
	name: string,
) {
	let database = new SQL(serverDatabase);
	try {
		await database`
			INSERT INTO planner_model_choices
				(channel_id, model, thinking_level, model_name, user_id, updated_at, fencing)
			VALUES (${room}, ${model}, ${level}, ${name},
				(SELECT id FROM users WHERE login = ${handle}), now(), 1)
		`;
	} finally {
		await database.close();
	}
}

/** The composer's pill while it waits for the machine's models: named for what it waits for. */
function waitingPill(page: Page) {
	return page.locator(".chat-composer").getByRole("button", {
		name: /^Loading the machine's models/,
	});
}

/** The real pill, named for the model that will run. */
function modelPill(page: Page) {
	return page.locator(".chat-composer").getByRole("button", { name: /^Model: / });
}

/** Any pill at all in the composer, waiting or real. */
function anyPill(page: Page) {
	return page.locator(".chat-composer .composer-model-pill");
}

/**
 * Records, from the page's first load, when its composer and its model pill were first drawn, in
 * the page's own clock.
 */
async function watchPill(page: Page) {
	await page.addInitScript(() => {
		let seen: Record<string, number> = {};
		(globalThis as unknown as { pillSeen: Record<string, number> }).pillSeen = seen;
		let look = () => {
			if (seen.composer === undefined && document.querySelector(".chat-composer")) {
				seen.composer = performance.now();
			}
			if (
				seen.pill === undefined && document.querySelector(".chat-composer .composer-model-pill")
			) {
				seen.pill = performance.now();
			}
		};
		new MutationObserver(look).observe(document, { childList: true, subtree: true });
	});
}

async function pillLag(page: Page) {
	return await page.evaluate(() => {
		let seen = (globalThis as unknown as { pillSeen: Record<string, number> }).pillSeen;
		return seen.pill! - seen.composer!;
	});
}

/** The pill's box, and the send button's, to compare before and after the models arrive. */
async function boxes(page: Page) {
	return {
		pill: (await anyPill(page).boundingBox())!,
		send: (await page.locator(".chat-composer .composer-actions").boundingBox())!,
	};
}

test("the composer's model pill waits in place while the machine starts the Planner, and becomes the real pill there when its models arrive", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await savedChoice(room, "mona", "acme/large", "high", "Large");
	await watchPill(page);
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);

	// Starting: the pill is there with the composer, with the document's saved model and level,
	// quieter, and nothing opens from it. The machine's connecting words stay off Chat.
	let waiting = waitingPill(page);
	await expect(waiting).toBeVisible();
	expect(await pillLag(page)).toBeLessThan(300);
	await expect(waiting).toHaveAccessibleName(
		"Loading the machine's models (Large, reasoning high)",
	);
	await expect(waiting).toHaveAttribute("aria-disabled", "true");
	await expect(waiting).toHaveAttribute("aria-busy", "true");
	await expect(waiting).toHaveText("Largehigh");
	await shoot(page, "model-pill-waiting-desktop", page.locator(".chat-composer"));
	// Its words are in the level's quieter ink, still under reduced motion, where nothing breathes.
	await page.emulateMedia({ reducedMotion: "reduce" });
	let ink = await waiting.evaluate(element =>
		[...element.children].map(child => getComputedStyle(child).color)
	);
	expect(new Set(ink).size).toBe(1);
	await page.emulateMedia({ reducedMotion: "no-preference" });
	// Forced, as a pointer is: a button marked disabled for assistive technology is still clicked.
	await waiting.click({ force: true });
	await expect(page.getByRole("dialog", { name: "Model and reasoning" })).toHaveCount(0);
	await expectQuietChat(page);
	let before = await boxes(page);

	// Attached, its models not read yet: it still waits.
	let client = await studio.backend(room, undefined, { capabilities: MODELS, silent: true });
	await expectHealthy(machineButton(page));
	await expect(waiting).toBeVisible();

	// The models arrive: the real pill takes its place, the same box, and opens.
	client.report(MODELS);
	let real = modelPill(page);
	await expect(real).toHaveAccessibleName("Model: Large, reasoning high");
	await expect(waiting).toHaveCount(0);
	await expect(real).not.toHaveAttribute("aria-disabled");
	let after = await boxes(page);
	for (let key of ["x", "y", "width", "height"] as const) {
		expect(after.pill[key]).toBeCloseTo(before.pill[key], 0);
		expect(after.send[key]).toBeCloseTo(before.send[key], 0);
	}
	await page.mouse.move(0, 0);
	await shoot(page, "model-pill-ready-desktop", page.locator(".chat-composer"));
	await real.click();
	await expect(page.getByRole("dialog", { name: "Model and reasoning" })).toBeVisible();
	await page.keyboard.press("Escape");
	await client.detach();
});

test("the waiting pill shows only while a machine is starting the Planner: none with no machine, and it ends when the machine goes, or says so when it can't start it", async ({ browser }) => {
	test.setTimeout(150_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");

	// No machine: nothing is coming, so the composer has no pill, as before.
	await expect(announced(page)).toHaveText(NONE);
	await expect(chatInput(page)).toBeVisible();
	await expect(anyPill(page)).toHaveCount(0);

	// A machine starts it, then goes before it attaches: the wait ends with it.
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);
	await expect(waitingPill(page)).toBeVisible();
	await expect(waitingPill(page)).toHaveText("Model");
	await studio.disconnect();
	await expect(anyPill(page)).toHaveCount(0);
	await expect(page.locator('[data-planner="starting"]')).toHaveCount(0);

	// Another machine starts it and keeps failing: the wait ends where the machine says it can't.
	let desk = await machine(page, "desk", true);
	await page.reload();
	await ready(page);
	expect((await desk.poll([])).planners).toHaveLength(1);
	await expect(waitingPill(page)).toBeVisible();
	expect((await desk.reportFailure(refused(room, 1))).status).toBe(200);
	expect((await desk.reportFailure(refused(room, 2))).status).toBe(200);
	await expect(machineButton(page)).toHaveAttribute("data-planner", "failing");
	// Nothing waits on a machine that can't start it: the pill says so, with nothing to choose.
	await expect(waitingPill(page)).toHaveCount(0);
	let unavailable = page.locator(".chat-composer").getByRole("button", {
		name: "Model. The machine's models can't load right now.",
	});
	await expect(unavailable).toBeVisible();
	await expect(unavailable).not.toHaveAttribute("aria-busy");
	await unavailable.click();
	await expect(
		page.getByRole("dialog", { name: "Model and reasoning", exact: true }).getByRole("status"),
	).toHaveText("The machine's models can't load right now.");
	await page.keyboard.press("Escape");

	// It attaches after all, with a client that reports no models: no pill, waiting or real.
	let client = await desk.backend(room);
	await expectHealthy(machineButton(page));
	await expect(anyPill(page)).toHaveCount(0);
	await client.detach();
});

/** The pill drawn from the models listed last time, named for them and why they are not the machine's now. */
function lastKnownPill(page: Page) {
	return page.locator(".chat-composer").getByRole("button", {
		name: /^Model: .*the models from last time/i,
	});
}

const NOT_YET = "These are the models from last time, until the machine lists its own.";
const LOADING_AGAIN =
	"These are the models from last time. The machine's current list is still loading.";

test("the models listed last time show at once while the machine has yet to list them again, marked, to their own account alone, and the machine's list, its person's alone, takes their place", async ({ browser }) => {
	test.setTimeout(150_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, DESKTOP);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);

	// The machine's Planner lists its models once: they are kept for mona's account.
	let first = await studio.backend(room, undefined, { capabilities: MODELS });
	await expect(modelPill(page)).toHaveAccessibleName("Model: Small");
	await expect(modelPill(page)).not.toHaveAttribute("data-last-known");
	await first.detach();

	// The Planner stepped away: the list from last time is there with the composer at once, marked
	// as such, and opens, saying why it is not the machine's list now, never the machine's state.
	await watchPill(page);
	await page.reload();
	await ready(page);
	let kept = lastKnownPill(page);
	await expect(kept).toHaveAccessibleName(`Model: Small. ${NOT_YET}`);
	expect(await pillLag(page)).toBeLessThan(300);
	await expect(kept).toHaveAttribute("data-last-known", "");
	await expect(kept).not.toHaveAttribute("aria-busy");
	await kept.click();
	let dialog = page.getByRole("dialog", { name: "Model and reasoning", exact: true });
	await expect(dialog.getByRole("status")).toHaveText(NOT_YET);
	await expect(dialog.getByRole("option")).toHaveText([/^Large/, /^Small/]);
	await shoot(page, "model-pill-last-known-desktop");

	// A pick from it is not saved while no list of the machine's can check it, and says so.
	await dialog.getByRole("option", { name: /^Large/ }).click();
	await expect(page.locator(".chat-composer .composer-notice:not([data-banner])")).toHaveText(
		"The machine's models are still loading, so this choice wasn't saved. Choose again once they're in.",
	);
	await expect(kept).toHaveAccessibleName(`Model: Small. ${NOT_YET}`);

	// Someone else in the document is never shown mona's list: theirs says why there is none.
	let teammate = await open(browser, "hubot", room, DESKTOP);
	await expect(
		teammate.locator(".chat-composer").getByRole("button", {
			name: "Model. The machine's models can't load right now.",
		}),
	).toBeVisible();
	await expect(lastKnownPill(teammate)).toHaveCount(0);

	// The Planner comes back and has yet to list its models: the old list is still mona's, marked as
	// loading. The machine is mona's alone, so the teammate is never shown its list either: theirs is
	// their own accounts' (none Chopin can list here).
	let late = await studio.backend(room, undefined, { capabilities: MODELS, silent: true });
	await expect(kept).toHaveAccessibleName(`Model: Small. ${LOADING_AGAIN}`);
	await expect(kept).toHaveAttribute("aria-busy", "true");

	// It lists them: they take the place of mona's old list, unmarked, and a pick is saved.
	late.report(MODELS);
	await expect(modelPill(page)).toHaveAccessibleName("Model: Small");
	await expect(modelPill(page)).not.toHaveAttribute("data-last-known");
	await modelPill(page).click();
	await dialog.getByRole("option", { name: /^Large/ }).click();
	await expect(modelPill(page)).toHaveAccessibleName("Model: Large");
	await expect(modelPill(teammate)).toHaveCount(0);
	await expect(lastKnownPill(teammate)).toHaveCount(0);
	await late.detach();
});

test("on a phone, the model pill waits in place while the machine starts the Planner, and becomes the real pill there", async ({ browser }) => {
	test.setTimeout(120_000);
	let room = await remoteServer();
	let page = await open(browser, "mona", room, PHONE);
	await createdBy(room, "mona");
	let studio = await machine(page, "studio", true);
	await page.reload();
	await ready(page);
	expect((await studio.poll([])).planners).toHaveLength(1);
	await page.getByRole("navigation", { name: "Workspace view" })
		.getByRole("button", { name: /^Chat/ }).tap();
	let chat = page.getByRole("complementary", { name: "Chat", exact: true });
	await expect.poll(async () => (await chat.boundingBox())?.x).toBe(0);
	let waiting = waitingPill(page);
	await expect(waiting).toBeVisible();
	await expectInsideViewport(waiting);
	await expectNoHorizontalOverflow(page);
	await shoot(page, "model-pill-waiting-phone");
	let before = await boxes(page);
	let client = await studio.backend(room, undefined, { capabilities: MODELS, silent: true });
	client.report(MODELS);
	await expect(modelPill(page)).toHaveAccessibleName("Model: Small");
	let after = await boxes(page);
	expect(after.pill.x).toBeCloseTo(before.pill.x, 0);
	expect(after.pill.y).toBeCloseTo(before.pill.y, 0);
	expect(after.pill.height).toBeCloseTo(before.pill.height, 0);
	expect(after.send.x).toBeCloseTo(before.send.x, 0);
	await shoot(page, "model-pill-ready-phone");
	await client.detach();
});
