/**
 * History's summaries are written on the AI account of whoever opens History, where each person's
 * work runs on their own: someone with none is told so in the panel, with the way to add one, and
 * the rows stay as they are. What the server answers and why is the channel routes' unit tests';
 * this is the panel's part.
 */

import AxeBuilder from "@axe-core/playwright";

import { content, expect, test, written } from "./room";

const DOCUMENT = "# Summaries\n\nA first paragraph to edit.\n";

test("History says its summaries need the viewer's own AI account, and links to AI accounts", async ({ join, room, seed }) => {
	await seed(DOCUMENT);
	let ana = await join("ana");
	await content(ana).getByText("A first paragraph to edit.").click();
	await ana.keyboard.press("End");
	await ana.keyboard.type(" Edited.");
	await written(ana, room, /Edited\./);
	// As a server whose machine runs each person's work on their own AI account answers ana.
	await ana.route(
		"**/version-summaries",
		route => route.fulfill({ json: { state: "unavailable", reason: "no-ai-account" } }),
	);

	await ana.getByRole("button", { name: "History", exact: true }).click();
	let panel = ana.getByRole("complementary", { name: "History", exact: true });
	let note = panel.getByText("Summaries are written on your AI account. Add one in AI accounts.");
	await expect(note).toBeVisible();
	let accessible = await new AxeBuilder({ page: ana }).include(".history-sidebar").analyze();
	expect(accessible.violations.map(violation => violation.id)).toEqual([]);
	// The rows say what they always said where no summary could be written.
	await expect(panel.locator("button.history-entry").first()).toContainText("made edits");

	await panel.getByRole("link", { name: "AI accounts", exact: true }).click();
	await expect(ana).toHaveURL(/\/ai-accounts$/);
});
