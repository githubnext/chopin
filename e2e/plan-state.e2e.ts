/**
 * A plan's Draft or Ready state on the document page: the badge and Mark ready beside Build plan,
 * Build plan held while the plan is a draft, the Build view's card, and the confirm dialog. The
 * plan's mark is seeded with the document, as the server keeps it.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planAt } from "./plan-source";
import { content, expect, roomPath, test } from "./room";
import { ROOT } from "./servers";

import type { Page } from "@playwright/test";
import type { Graph } from "../apps/server/src/tasks/graphs";
import type { PlanState } from "../apps/server/src/tasks/plan-state";

/** Set to a directory to keep the screenshots a pull request shows. */
const SHOTS = process.env.CHOPIN_SHOTS;
const REVISION = 14;
const DESKTOP = { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" as const };

const SOURCE = [
	"# Verify the checkout route",
	"",
	"The checkout route takes a cart and a payment token, and charges the cart's total once.",
	"",
	"## Specification",
	"",
	"- A cart is charged at most once for one idempotency key.",
	"- The total charged is the sum of the cart's lines, in minor units.",
	"- A declined payment leaves the cart open.",
	"",
	"## Formal verification",
	"",
	"`checkout` and the code it calls are proved in place: each property above is the contract of",
	"the function that keeps it.",
	"",
].join("\n");

function graph(): Graph {
	return {
		versions: [{
			number: 1,
			revision: 1,
			planRevision: REVISION,
			state: "draft",
			definition: {
				tasks: [{
					id: "contract",
					title: "Prove the charge-once contract",
					context: "The route and its idempotency store.",
					goal: "Prove a cart is charged at most once for one key.",
					acceptance: ["The proof passes.", "A declined payment leaves the cart open."],
					dependsOn: [],
				}, {
					id: "total",
					title: "Prove the total",
					context: "The cart's lines.",
					goal: "Prove the total is the sum of the lines.",
					acceptance: ["The proof passes.", "An empty cart totals zero."],
					dependsOn: ["contract"],
				}],
			},
		}],
	};
}

let at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const DRAFT: PlanState = {
	state: "draft",
	reason: "Planning is writing the formal files",
	revision: REVISION,
	by: { kind: "planner" },
	at: at(3),
	seq: 2,
	keys: ["run-start"],
};
const READY: PlanState = {
	state: "ready",
	reason: "Spec and SPOTs are in and published",
	revision: REVISION,
	by: { kind: "planner" },
	at: at(6),
	seq: 3,
	keys: ["run-start", "published"],
};

/** The document at revision 14 with its tasks drafted, its plan marked as `planState` says. */
function seeded(planState: PlanState) {
	return { graph: graph(), revision: REVISION, planState };
}

/** The Planner was asked to check the changed plan: the server says so while the turn is pending. */
async function checking(page: Page): Promise<void> {
	await page.route("**/api/channels/*/implementation", async route => {
		if (route.request().method() !== "GET") return route.fallback();
		let response = await route.fetch();
		let snapshot = await response.json();
		await route.fulfill({
			response,
			json: { ...snapshot, planState: { ...snapshot.planState, checking: true } },
		});
	});
}

async function shoot(page: Page, name: string): Promise<void> {
	if (!SHOTS) return;
	await mkdir(SHOTS, { recursive: true });
	await page.mouse.move(0, 0);
	await page.screenshot({ path: `${SHOTS}/page-${name}.png` });
}

/**
 * A machine paired through the page, whose coding agent takes a build and works on it until it is
 * stopped. A connection serves every document in its repository, so each test pairs its own person.
 */
async function machine(baseURL: string) {
	let root = await mkdtemp(join(tmpdir(), "chopin-plan-state-checkout-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-plan-state-connector-"));
	let git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
	git("init", "-b", "main");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.test");
	git("remote", "add", "origin", "https://github.com/octo-org/score.git");
	await writeFile(join(root, "sample.txt"), "committed source");
	git("add", ".");
	git("commit", "-m", "fixture");
	let head = String(git("rev-parse", "HEAD")).trim();
	let child = spawn("bun", [
		join(ROOT, "apps/connector/src/testing/chopin-on-host.ts"),
		"connect",
		root,
		"--",
		"bun",
		join(ROOT, "apps/connector/src/testing/fake-implementer.ts"),
		"--hang",
	], {
		cwd: ROOT,
		env: { ...process.env, CHOPIN_URL: baseURL, CHOPIN_CONNECTOR_STATE_DIR: state },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	let pairing = new Promise<string>((resolve, reject) => {
		let timer = setTimeout(() => reject(new Error(`Pairing timed out: ${output}`)), 15_000);
		let read = (chunk: Buffer) => {
			output += String(chunk);
			let match = output.match(/http:\/\/[^\s]+\/machines\?pairing=[\w-]+/);
			if (match) {
				clearTimeout(timer);
				resolve(match[0]);
			}
		};
		child.stdout.on("data", read);
		child.stderr.on("data", read);
		child.once("error", reject);
		child.once("exit", code => {
			clearTimeout(timer);
			reject(new Error(`Connector exited ${code}: ${output}`));
		});
	});
	return {
		/** The checkout's own commit, which GitHub has too. */
		head,
		/** Pair it as the person `page` is signed in as. */
		async pair(page: Page) {
			await page.goto(await pairing);
			await page.getByRole("button", { name: "Add machine", exact: true }).click();
			await expect(page.getByRole("status").filter({ hasText: "Connected" })).toHaveText(
				"Connected",
			);
		},
		async close() {
			child.kill("SIGINT");
			await new Promise<void>(resolve => {
				if (child.exitCode !== null) return resolve();
				let timer = setTimeout(() => {
					child.kill("SIGKILL");
					resolve();
				}, 5000);
				child.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			await rm(root, { recursive: true, force: true });
			await rm(state, { recursive: true, force: true });
		},
	};
}

async function openBuild(page: Page): Promise<void> {
	await page.getByRole("group", { name: "Document view", exact: true })
		.getByRole("button", { name: "Build", exact: true })
		.click();
	await expect(page.getByRole("region", { name: "Build", exact: true })).toBeVisible();
	await expect(content(page)).toBeHidden();
}

for (let scheme of ["light", "dark"] as const) {
	test(`a draft plan holds Build plan, says why, and offers Mark ready (${scheme})`, async ({ seed, join: enter }) => {
		await seed(SOURCE, seeded(DRAFT));
		let page = await enter("ana", { ...DESKTOP, colorScheme: scheme });
		let plan = page.getByRole("button", { name: "Build plan", exact: true });
		await expect(plan).toHaveAttribute("aria-disabled", "true");
		await expect(plan).toHaveAccessibleDescription(
			"The plan is a draft: Planning is writing the formal files",
		);
		await expect(page.getByRole("img", { name: /^Plan: Draft\./ })).toBeVisible();
		await openBuild(page);
		let card = page.getByRole("region", { name: "Plan state" });
		await expect(card).toContainText("Planning is writing the formal files");
		await expect(card).toContainText("Marked as draft by chopin at revision 14");
		await shoot(page, `draft-${scheme}`);
	});

	test(`a ready plan builds, and offers Convert to draft (${scheme})`, async ({ seed, join: enter }) => {
		await seed(SOURCE, seeded(READY));
		let page = await enter("ana", { ...DESKTOP, colorScheme: scheme });
		let plan = page.getByRole("button", { name: "Build plan", exact: true });
		await expect(plan).toBeVisible();
		await expect(plan).not.toHaveAttribute("aria-disabled", "true");
		await openBuild(page);
		let card = page.getByRole("region", { name: "Plan state" });
		await expect(card.getByRole("button", { name: "Convert to draft…" })).toBeVisible();
		await shoot(page, `ready-${scheme}`);
	});
}

test("a plan changed since it was marked ready is a draft until the Planner checks it", async ({ seed, join: enter }) => {
	await seed(SOURCE, seeded({ ...READY, revision: REVISION - 2, at: at(25) }));
	let page = await enter("ana", DESKTOP);
	await checking(page);
	await page.reload();
	await expect(page.getByRole("button", { name: "Build plan", exact: true }))
		.toHaveAccessibleDescription(
			"The plan changed after it was marked ready at revision 12; it is a draft until the Planner checks revision 14.",
		);
	await openBuild(page);
	let card = page.getByRole("region", { name: "Plan state" });
	await expect(card).toContainText(
		"The plan changed after it was marked ready at revision 12. It stays a draft until chopin checks revision 14.",
	);
	await expect(card.getByRole("status")).toHaveText("Checking the changes");
	await shoot(page, "changed-light");
});

test("Mark ready asks first, quoting why the plan is a draft, then lets the plan build", async ({ seed, join: enter }) => {
	await seed(SOURCE, seeded(DRAFT));
	let page = await enter("ana", DESKTOP);
	await openBuild(page);
	let card = page.getByRole("region", { name: "Plan state" });
	await card.getByRole("button", { name: "Mark ready…" }).click();
	let dialog = page.getByRole("dialog", { name: "Mark the plan ready to build?" });
	await expect(dialog).toContainText(
		"chopin left it a draft: “Planning is writing the formal files”.",
	);
	await expect(dialog).toContainText("Chat records that you marked it.");
	await page.waitForTimeout(300);
	await shoot(page, "mark-ready-dialog-light");
	await dialog.getByRole("button", { name: "Mark ready", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(card).toContainText("Marked ready by @ana at revision 14");
	await expect(page.getByRole("button", { name: "Build plan", exact: true }))
		.not.toHaveAttribute("aria-disabled", "true");
	await shoot(page, "marked-ready-light");
});

test("a member's Convert to draft holds the plan until a member marks it ready or asks the Planner to", async ({ seed, join: enter }) => {
	await seed(SOURCE, seeded(READY));
	let page = await enter("ana", DESKTOP);
	await openBuild(page);
	let card = page.getByRole("region", { name: "Plan state" });
	await card.getByRole("button", { name: "Convert to draft…" }).click();
	let dialog = page.getByRole("dialog", { name: "Convert the plan to a draft?" });
	await dialog.getByRole("button", { name: "Convert to draft", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(card).toContainText("Converted to draft by @ana at revision 14");
	await expect(card).toContainText(
		"Held as a draft by @ana until a member marks it ready or asks the Planner to.",
	);
	await expect(page.getByRole("button", { name: "Build plan", exact: true }))
		.toHaveAttribute("aria-disabled", "true");
	await shoot(page, "held-light");
});

test("while a build runs, Convert to draft is greyed out and says why, and comes back once it ends", async ({ seed, join: enter, room, baseURL }) => {
	test.setTimeout(60_000);
	await seed(SOURCE, seeded(READY));
	let local = await machine(baseURL!);
	try {
		let login = `ana-${crypto.randomUUID().slice(0, 8)}`;
		let page = await enter(login, DESKTOP);
		await local.pair(page);
		await page.goto(roomPath(room));
		await planAt(baseURL!, login, room, local.head);
		await page.getByRole("button", { name: "Build plan", exact: true }).click();
		let snapshot = async () =>
			(await page.request.get(`/api/channels/${room}/implementation`)).json();
		await expect.poll(async () => (await snapshot()).build?.state, { timeout: 25_000 })
			.toBe("running");
		await openBuild(page);
		let view = page.getByRole("region", { name: "Build", exact: true });
		let card = page.getByRole("region", { name: "Plan state" });
		let convert = card.getByRole("button", { name: "Convert to draft…" });
		let why = "A build is running. Stop it first to convert the plan to a draft.";
		await expect(convert).toBeVisible();
		await expect(convert).toHaveAttribute("aria-disabled", "true");
		await expect(convert).toHaveAccessibleDescription(why);
		expect(Number(await convert.evaluate(element => getComputedStyle(element).opacity)))
			.toBeLessThan(0.5);
		await convert.hover();
		let tooltip = page.locator("[data-icon-tooltip]");
		await expect(tooltip).toBeVisible();
		await expect(tooltip).toHaveText(why);
		if (SHOTS) {
			await mkdir(SHOTS, { recursive: true });
			await page.screenshot({ path: `${SHOTS}/page-building-draft-disabled-light.png` });
		}
		// Pressing it asks nothing, and the server refuses the draft on its own too.
		await convert.click({ force: true });
		await expect(page.getByRole("dialog")).toHaveCount(0);
		let refused = await page.request.post(`/api/channels/${room}/plan-state`, {
			data: { state: "draft", revision: REVISION },
			headers: { origin: new URL(baseURL!).origin },
		});
		expect(refused.status()).toBe(409);
		expect((await refused.json()).error).toBe("building");
		expect((await snapshot()).planState).toMatchObject({ state: "ready", seq: 3 });

		await view.getByRole("button", { name: "Stop build", exact: true }).click();
		await expect(view.getByText(`Stopped by @${login}`, { exact: true })).toBeVisible();
		await expect(convert).not.toHaveAttribute("aria-disabled", "true");
		await convert.click();
		let dialog = page.getByRole("dialog", { name: "Convert the plan to a draft?" });
		await dialog.getByRole("button", { name: "Convert to draft", exact: true }).click();
		await expect(dialog).toBeHidden();
		await expect(card).toContainText(`Converted to draft by @${login} at revision 14`);
	} finally {
		await local.close();
	}
});

test("a fan-out document lists each document's plan state beside its build", async ({ seed, join: enter }) => {
	await seed([
		"# Verify the whole store",
		"",
		"Each entry point has its own document, planned in parallel.",
		"",
		"## Documents created from this one",
		"",
		"| Document | Planner | Open decisions | Build | Plan |",
		"| --- | --- | --- | --- | --- |",
		"| [Verify session tokens](/githubnext/chopin/verify-session-tokens) | idle | 0 | building | ready: Spec and SPOTs are in and published |",
		"| [Verify the checkout route](/githubnext/chopin/verify-the-checkout-route) | working | 2 | not built | draft: Planning is writing the formal files |",
		"| [Verify the cart screen](/githubnext/chopin/verify-the-cart-screen) | idle | 1 | built | draft: changed since ready at revision 9 |",
		"",
	].join("\n"));
	let page = await enter("ana", DESKTOP);
	await expect(page.getByRole("table")).toContainText(
		"draft: Planning is writing the formal files",
	);
	await shoot(page, "fanout-index-light");
});
