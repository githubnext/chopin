import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";

import { performance } from "../packages/experiment/src/fixtures";
import { testChannelPath } from "./database";
import { content, expect, test } from "./room";
import { connectAi, poolConnection, poolMachine, poolTest } from "./pool";
import { ROOT } from "./servers";

import type { Page } from "@playwright/test";

const CHART_MODULE = /\/assets\/diagram-[^/]+\.js$/;
const RENDER_MODULE = /\/assets\/render-[^/]+\.js$/;

/** Each test's own person. */
function person() {
	return `ana-${crypto.randomUUID().slice(0, 8)}`;
}

const PASSAGE = "Compare measured startup time.";
const FOLLOW_UP = "Then check memory use.";

test("a plain document does not request the chart renderer", async ({ join, page, seed }) => {
	await seed("# Plain document\n\nThere is no chart here.\n");
	let charts: string[] = [];
	page.on("request", request => {
		if (CHART_MODULE.test(new URL(request.url()).pathname)) charts.push(request.url());
	});
	await join(person());
	expect(charts).toEqual([]);
});

/** The investigation card whose brief this is. */
function card(page: Page, brief: string) {
	return page.getByRole("article", { name: "Investigation", exact: true }).filter({
		hasText: brief,
	});
}

/** Open the child document a completed investigation published, from its inline card. */
async function openChild(page: Page) {
	await card(page, "Startup comparison")
		// Other tests publish the same fixture into this repository, so its title may be numbered.
		.getByRole("button", { name: /^Open Startup comparison/ })
		// Recorded decisions sit above the card-wide control, so open from its status row.
		.click({ position: { x: 16, y: 16 } });
	let child = page.getByRole("region", { name: /^Child document: Startup comparison/ });
	let provenance = child.locator("[data-child-provenance]");
	await expect(provenance).toContainText("Investigation from Investigation");
	await expect(provenance).toContainText("1 view");
	await expect(child.getByRole("heading", { name: "Startup comparison", exact: true }))
		.toBeVisible();
	return child;
}

/**
 * Type `/investigate` on a new line after a prose passage, write the brief, and return the
 * created record. The passage keeps the caret in text, clear of cards and embedded evidence.
 */
async function investigate(page: Page, room: string, brief: string, after: string) {
	await content(page).getByText(after, { exact: true }).click();
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("/investigate");
	await page.getByRole("listbox", { name: "Insert block" })
		.getByRole("option", { name: "Investigate", exact: true })
		.click();
	let composer = page.getByRole("region", { name: "Investigation brief", exact: true });
	await composer.getByRole("textbox", { name: "Investigation brief", exact: true }).fill(brief);
	let [created] = await Promise.all([
		page.waitForResponse(response =>
			response.request().method() === "POST"
			&& response.url().endsWith(`/documents/${room}/experiments`)
		),
		composer.getByRole("button", { name: "Propose investigation", exact: true }).click(),
	]);
	await expect(composer).toHaveCount(0);
	return await created.json() as { id: string };
}

poolTest(
	"a running pool investigation publishes its report after Chopin restarts",
	async ({ join, pool, room, seed }) => {
		test.setTimeout(150_000);
		await seed(`# Investigation\n\n${PASSAGE}\n`);
		let signals = await mkdtemp(pathJoin(tmpdir(), "chopin-investigation-restart-"));
		let paused = pathJoin(signals, "paused");
		let resume = pathJoin(signals, "resume");
		let machine: Awaited<ReturnType<typeof poolMachine>> | undefined;
		try {
			machine = await poolMachine(pool, {
				agent: [
					"env",
					`CHOPIN_TEST_PAUSED=${paused}`,
					`CHOPIN_TEST_RESUME=${resume}`,
					"bun",
					pathJoin(ROOT, "apps/connector/src/testing/fake-agent.ts"),
				],
			});
			let page = await join(person());
			await connectAi(page, pool.origin);
			let brief = "Compare startup after a server restart";
			let investigation = await investigate(page, room, brief, PASSAGE);
			await card(page, brief).getByRole("button", { name: "Run", exact: true }).click();
			await expect.poll(() => access(paused).then(() => true, () => false), {
				timeout: 30_000,
				message: "the agent is running before Chopin stops",
			}).toBe(true);
			let output = machine.output;
			await pool.stop();
			await expect.poll(output, { timeout: 30_000 }).toContain("Lost contact with Chopin");
			await pool.start();
			await expect.poll(output, { timeout: 60_000 }).toMatch(
				/Back in contact with Chopin after \d+ s\./,
			);
			await writeFile(resume, "");
			await page.reload();
			await expect(
				content(page).locator(`[data-plan-investigation="${investigation.id}"]`)
					.getByRole("button", { name: /^Open Startup comparison/ }),
			).toBeVisible({ timeout: 30_000 });
		} finally {
			await machine?.remove();
			await rm(signals, { recursive: true, force: true });
		}
	},
);

poolTest(
	"a pool machine runs work and publishes evidence that survives disconnect",
	async ({ join, pool, room, seed }) => {
		// Two people open the published child document as well as running the work.
		test.slow();
		await seed(`# Investigation\n\n${PASSAGE}\n\n${FOLLOW_UP}\n`);
		let page = await join(person());
		// A pool machine an operator paired, whose connector's part the test plays.
		let machine = await poolConnection(pool);
		let { tool } = machine;

		await expect(page.getByRole("button", { name: "Investigations", exact: true })).toHaveCount(0);
		await expect(page.getByRole("dialog", { name: "Investigations", exact: true })).toHaveCount(0);
		await expect(page.getByText("Propose investigation", { exact: true })).toHaveCount(0);
		let experiment = await investigate(page, room, "Compare startup approaches", PASSAGE);
		await expect(content(page).locator(`[data-plan-investigation="${experiment.id}"]`))
			.toHaveCount(1);
		let peer = await join("leo");
		let proposal = card(page, "Compare startup approaches");
		await expect(proposal).toContainText("Ready to run");
		await expect(proposal.getByRole("combobox")).toHaveCount(0);
		await proposal.getByRole("button", { name: "Run", exact: true }).click();
		await expect(proposal).toContainText("Waiting for a machine");
		await expect.poll(async () => (await tool("wait_for_experiment", {})).id).toBe(experiment.id);
		let claim = await tool("claim_experiment", { id: experiment.id });
		let result = structuredClone(performance);
		result.datasets[0]!.rows.push(...Array.from({ length: 9 }, (_, index) => ({
			key: `workload-${index + 1}`,
			values: {
				approach: `Workload ${index + 1}`,
				workload: "large",
				milliseconds: 160 + index,
			},
		})));
		await tool("submit_experiment_result", { result }, claim.runToken);
		await tool("complete_experiment", { id: experiment.id, generation: claim.generation });
		// The result is published as a child document; the inline card only links to it.
		let ready = card(page, "Startup comparison");
		await expect(ready).toHaveAttribute("data-investigation-ready", "");
		await expect(ready).toContainText("Caching reduced median startup time");
		await expect(ready.getByRole("table")).toHaveCount(0);
		let releaseChart!: () => void;
		let heldChart = new Promise<void>(resolve => {
			releaseChart = resolve;
		});
		await page.route(CHART_MODULE, async route => {
			await heldChart;
			await route.continue();
		});
		let child = await openChild(page);
		await expect(child.getByText("Loading chart…", { exact: true })).toBeVisible();
		let table = child.getByRole("table", { name: "Median startup time", exact: true });
		await expect(table).toContainText("183");
		let loadingHeight = await child.getByText("Loading chart…", { exact: true })
			.evaluate(element => (element as HTMLElement).offsetHeight);
		await child.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("small"),
		);
		await expect(table).not.toContainText("410");
		await child.getByRole("button", { name: "Select Cached", exact: true }).click();
		await expect(child.getByRole("button", { name: "Select Cached", exact: true })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await child.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption("all");
		releaseChart();
		await expect(child.locator('svg[data-sc-type="bar"]')).toBeVisible();
		let renderedHeight = await child.locator("figure.ch-diagram").first()
			.evaluate(element => (element as HTMLElement).offsetHeight);
		expect(Math.abs(renderedHeight - loadingHeight)).toBeLessThan(40);
		await child.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("small"),
		);
		await page.unroute(CHART_MODULE);
		let releasePeerChart!: () => void;
		let heldPeerChart = new Promise<void>(resolve => {
			releasePeerChart = resolve;
		});
		await peer.route(CHART_MODULE, async route => {
			await heldPeerChart;
			await route.continue();
		});
		let peerChild = await openChild(peer);
		await peerChild.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("small"),
		);
		let peerTable = peerChild.getByRole("table", { name: "Median startup time", exact: true });
		await expect(peerChild.getByText("Loading chart…", { exact: true })).toBeVisible();
		let peerLoadingHeight = await peerChild.getByText("Loading chart…", { exact: true })
			.evaluate(element => (element as HTMLElement).offsetHeight);
		releasePeerChart();
		await expect(peerChild.locator('svg[data-sc-type="bar"]')).toBeVisible();
		let peerRenderedHeight = await peerChild.locator("figure.ch-diagram").first()
			.evaluate(element => (element as HTMLElement).offsetHeight);
		expect(Math.abs(peerRenderedHeight - peerLoadingHeight)).toBeLessThan(40);
		await expect(peerTable).toContainText("183");
		await peer.unroute(CHART_MODULE);
		let narrow = await join("narrow", { viewport: { width: 620, height: 900 } });
		let releaseNarrowChart!: () => void;
		let heldNarrowChart = new Promise<void>(resolve => {
			releaseNarrowChart = resolve;
		});
		await narrow.route(CHART_MODULE, async route => {
			await heldNarrowChart;
			await route.continue();
		});
		let narrowChild = await openChild(narrow);
		let narrowTable = narrowChild.getByRole("table", { name: "Median startup time", exact: true });
		await expect(narrowChild.getByText("Loading chart…", { exact: true })).toBeVisible();
		let narrowLoadingHeight = await narrowChild.getByText("Loading chart…", { exact: true })
			.evaluate(element => (element as HTMLElement).offsetHeight);
		releaseNarrowChart();
		await expect(narrowChild.locator('svg[data-sc-type="bar"]')).toBeVisible();
		let narrowRenderedHeight = await narrowChild.locator("figure.ch-diagram").first()
			.evaluate(element => (element as HTMLElement).offsetHeight);
		expect(Math.abs(narrowRenderedHeight - narrowLoadingHeight)).toBeLessThan(40);
		await expect(narrowTable).toContainText("183");
		await narrow.unroute(CHART_MODULE);
		await expect(child.getByRole("combobox", { name: "Filter Workload", exact: true })).toHaveValue(
			JSON.stringify("small"),
		);
		await expect(table).not.toContainText("410");
		await peerChild.getByRole("button", { name: "Select Cached", exact: true }).click();
		await expect(child.getByRole("button", { name: "Select Cached", exact: true })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await peerChild.getByRole("button", { name: "Record decision", exact: true }).click();
		await peerChild.getByRole("textbox", { name: "Decision conclusion", exact: true }).fill(
			"Use cached startup",
		);
		await peerChild.getByRole("textbox", { name: "Decision rationale", exact: true }).fill(
			"Lower median in the captured workload",
		);
		await peerChild.getByRole("button", { name: "Save decision", exact: true }).click();
		await expect.poll(async () =>
			(await (await peer.request.get(`/api/documents/${room}/experiments/${experiment.id}`)).json())
				.decisions.map((decision: { conclusion: string }) => decision.conclusion)
		).toEqual(["Use cached startup"]);
		await peerChild.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("large"),
		);
		await expect(table).toContainText("410");
		let failed = await join("casey");
		// Every load of the renderer fails until the chart has said so. The page can ask for it before
		// the child is open, and the browser keeps no failed module fetch, so failing only the first
		// request let the chart's own import load it and draw no failure.
		let refusing = true;
		let refused = 0;
		let served = 0;
		await failed.route(RENDER_MODULE, route => {
			if (refusing) {
				refused++;
				return route.abort("failed");
			}
			served++;
			return route.continue();
		});
		await failed.reload();
		let failedChild = await openChild(failed);
		await expect(failedChild.getByRole("alert").filter({ hasText: "Chart could not load." }))
			.toBeVisible();
		await expect(failedChild.getByRole("table", { name: "Median startup time", exact: true }))
			.toContainText("410");
		await failedChild.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("small"),
		);
		await failedChild.getByRole("button", { name: "Select Cached", exact: true }).click();
		refusing = false;
		await failedChild.getByRole("button", { name: "Reload page", exact: true }).click();
		await expect(failedChild.locator('svg[data-sc-type="bar"]')).toBeVisible();
		await expect(failedChild.getByRole("combobox", { name: "Filter Workload", exact: true }))
			.toHaveValue(JSON.stringify("small"));
		await expect(failedChild.getByRole("button", { name: "Select Cached", exact: true }))
			.toHaveAttribute("aria-pressed", "true");
		expect(refused).toBeGreaterThan(0);
		expect(served).toBeGreaterThan(0);
		await failedChild.getByRole("combobox", { name: "Filter Workload", exact: true }).selectOption(
			JSON.stringify("large"),
		);
		await page.goto(testChannelPath(room));
		let second = await investigate(page, room, "Check memory use", FOLLOW_UP);
		let queued = card(page, "Check memory use");
		await queued.getByRole("button", { name: "Run", exact: true }).click();
		await expect(queued.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
		await expect(card(peer, "Check memory use").getByRole("button", { name: "Stop", exact: true }))
			.toHaveCount(0);
		await queued.getByRole("button", { name: "Stop", exact: true }).click();
		await expect(queued).toContainText("Stopped");
		await queued.getByRole("button", { name: "Retry", exact: true }).click();
		// Retry keeps the same investigation and its one card.
		await expect(queued).toHaveCount(1);
		await expect(content(page).locator(`[data-plan-investigation="${second.id}"]`)).toHaveCount(1);
		await expect(queued.getByRole("button", { name: "Run", exact: true })).toBeVisible();
		await queued.getByRole("button", { name: "Remove investigation", exact: true }).click();
		await expect(queued).toHaveCount(0);
		await tool("disconnect_workspace", {});
		await page.reload();
		await expect((await openChild(page)).getByRole("table", {
			name: "Median startup time",
			exact: true,
		})).toContainText("410");
		// The operator revokes the pool machine, so nothing of this test's is left for the next.
		await machine.revoke();
	},
);

test("a proposal typed from the slash menu appears inline on a phone", async ({ join, seed, room }) => {
	await seed("# Investigation\n\nCheck before choosing an approach.\n");
	let page = await join(person(), {
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	// A phone opens the document for reading; writing starts from the edit toggle.
	await page.getByRole("button", { name: "Edit document", exact: true }).tap();
	let created = await investigate(
		page,
		room,
		"Measure startup before choosing a cache",
		"Check before choosing an approach.",
	);
	let proposal = card(page, "Measure startup before choosing a cache");
	await expect(proposal).toContainText("Ready to run");
	await expect(proposal.getByRole("combobox")).toHaveCount(0);
	await proposal.getByRole("button", { name: "Run", exact: true }).click();
	// This server runs no pool, so nothing could take it, and the card says who can add machines.
	await expect(proposal).toContainText(
		"No machine can run this. Ask whoever runs this Chopin server to add runners.",
	);
	await expect(proposal.locator("code")).toHaveCount(0);
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await page.reload();
	await expect(content(page).locator(`[data-plan-investigation="${created.id}"]`)).toHaveCount(1);
	await expect(proposal.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
});
