import { ulid } from "../packages/dialect/src";
import { writtenSeed } from "./decision-deck-fixtures";
import { testChannelPath } from "./database";
import { expect } from "./room";
import { poolConnection, poolTest as test } from "./pool";

const QUESTION = "Where should onboarding progress live?";

test(
	"saving a decision keeps its running investigation reachable without reopening the answer",
	async ({ join, pool, room, seed }, info) => {
		let decision = writtenSeed(QUESTION, undefined, ulid());
		await seed(decision.source, decision.state);
		let page = await join(`ana-${crypto.randomUUID().slice(0, 8)}`);
		// A pool machine an operator paired, whose connector's part the test plays.
		let machine = await poolConnection(pool);
		let { tool } = machine;
		try {
			await page.goto(testChannelPath(room));
			let decisions = () =>
				page.getByRole("group", { name: "Document view", exact: true })
					.getByRole("button", { name: /^Decisions/ }).click();
			await decisions();
			let card = page.locator('[data-document-view="decisions"] article')
				.filter({ has: page.getByRole("heading", { name: QUESTION, exact: true }) });
			await card.getByRole("button", { name: "Research", exact: true }).click();
			let menu = page.getByRole("dialog", { name: "Research", exact: true });
			let investigate = menu.getByRole("button", { name: /^Investigate the codebase/ });
			await investigate.click();
			let controls = await investigate.getAttribute("aria-controls");
			await page.locator(`[id="${controls}"]`)
				.getByRole("textbox", { name: "Details (optional)", exact: true })
				.fill("Measure onboarding storage in the local codebase");
			await menu.getByRole("button", { name: "Start investigation", exact: true }).click();
			let work: { id?: string } = {};
			await expect.poll(async () => {
				work = await tool("wait_for_experiment", {});
				return work.id;
			}).toBeTruthy();
			let claim = await tool("claim_experiment", { id: work.id });
			expect(claim.generation).toBe(1);
			await card.getByRole("textbox", { name: "Answer", exact: true }).fill(
				"Infer it from documents.",
			);
			await card.getByRole("button", { name: "Save", exact: true }).click();
			await expect(card.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();
			await page.reload();
			await decisions();
			await card.getByRole("button", { name: "Expand decision", exact: true }).click();
			let full = page.locator("[data-question-page]");
			await expect(full.getByRole("heading", { name: QUESTION, exact: true })).toBeVisible();
			await expect(full.getByRole("textbox", { name: "Answer", exact: true })).toBeDisabled();
			await expect(full.getByRole("textbox", { name: "Answer", exact: true }))
				.toHaveValue("Infer it from documents.");
			let investigation = full.getByRole("article", { name: "Investigation", exact: true });
			await expect(investigation).toHaveAttribute("data-investigation-state", "running");
			await expect(investigation.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
			await page.screenshot({
				path: info.outputPath("saved-decision-investigation.png"),
				animations: "disabled",
			});
			await investigation.getByRole("button", { name: "Stop", exact: true }).click();
			await expect(investigation).toHaveAttribute("data-investigation-state", "cancelled");
			await expect(full.getByRole("textbox", { name: "Answer", exact: true }))
				.toHaveValue("Infer it from documents.");
			await expect(investigation.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
		} finally {
			await tool("disconnect_workspace", {});
			await machine.revoke();
		}
	},
);
