/**
 * The Runners page: the server's runners, which everyone reads and an operator sizes. It lists no
 * machine of anyone's own and offers no way to add one. The page's former address, /machines,
 * still opens it.
 */
import { authenticate, expect, test } from "./room";
import { poolTest } from "./pool";

/** Each test's own person, who runs no pool. */
function person() {
	return `ana-${crypto.randomUUID().slice(0, 8)}`;
}

poolTest(
	"an operator sizes each OS's runners on its own card and saves them; everyone else reads the card",
	async ({ baseURL, browser, pool }) => {
		let { operator } = pool;
		await operator.goto("/runners");
		await expect(operator.getByRole("heading", { name: "Runners", level: 1 })).toBeVisible();
		await expect(operator.getByRole("button", { name: "Linux", exact: true }))
			.toHaveAttribute("aria-pressed", "true");
		let linux = operator.getByRole("region", { name: "Linux runners" });
		await expect(linux).toContainText("Running");
		await expect(linux).toContainText("Idle");
		await expect(linux).toContainText("Queued");
		// Nothing to save until a size moves; the slider is the operator's to move.
		let save = operator.getByRole("button", { name: "Save", exact: true });
		await expect(save).toBeDisabled();
		let size = operator.getByRole("slider", { name: "Each Linux runner" });
		await expect(size).toHaveAttribute("aria-valuetext", "8 vCPU, 32 GB RAM");
		try {
			await size.focus();
			await operator.keyboard.press("ArrowRight");
			await expect(size).toHaveAttribute("aria-valuetext", "16 vCPU, 64 GB RAM");
			await expect(linux).toContainText("16 vCPU");
			await expect(operator.getByRole("button", { name: "Linux, not saved" })).toBeVisible();
			await save.click();
			await expect(save).toBeDisabled();
			await operator.reload();
			await expect(operator.getByRole("slider", { name: "Each Linux runner" }))
				.toHaveAttribute("aria-valuetext", "16 vCPU, 64 GB RAM");
			// Windows is its own card, at its own size.
			await operator.getByRole("button", { name: "Windows", exact: true }).click();
			await expect(operator.getByRole("region", { name: "Windows runners" })).toBeVisible();
			await expect(operator.getByRole("slider", { name: "Each Windows runner" }))
				.toHaveAttribute("aria-valuetext", "8 vCPU, 32 GB RAM");
			// Anyone else reads the same card, with no slider of theirs to move and no Save.
			let member = await (await browser.newContext({ baseURL })).newPage();
			try {
				await authenticate(member, person(), baseURL!);
				await member.goto("/runners");
				await expect(member.getByRole("region", { name: "Linux runners" })).toBeVisible();
				await expect(member.getByRole("slider", { name: "Each Linux runner" })).toBeDisabled();
				await expect(member.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
				await expect(member.getByRole("button", { name: /Add machine/ })).toHaveCount(0);
				await expect(member.getByText("Your machines")).toHaveCount(0);
			} finally {
				await member.context().close();
			}
		} finally {
			// The worker's other tests pair their pool machines at 8 vCPU.
			let restored = await operator.request.put(`${baseURL}/api/pool/sizes`, {
				data: { linux: 8 },
				headers: { origin: baseURL! },
			});
			expect(restored.ok(), await restored.text()).toBe(true);
		}
	},
);

test("a server that runs no pool says who can add runners, and lists nobody's own", async ({ join: enter }) => {
	let page = await enter(person());
	await page.goto("/runners");
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeVisible();
	await expect(
		page.getByText("This Chopin server has no runners yet. Ask whoever runs it to add some."),
	)
		.toBeVisible();
	await expect(page.getByRole("button", { name: /Add machine/ })).toHaveCount(0);
	await expect(page.getByText("Your machines")).toHaveCount(0);
	// The sidebar's Runners is a plain way to the page, with no menu and no count.
	let entry = page.getByRole("link", { name: "Runners", exact: true });
	await expect(entry).toHaveAttribute("href", "/runners");
	await expect(entry).toHaveText("Runners");
	await expect(entry).toHaveAttribute("aria-current", "page");
});

test("the page's former address opens it and says /runners, and Back leaves it", async ({ join: enter }) => {
	let page = await enter(person());
	let before = page.url();
	await page.goto("/machines?from=old-link#top");
	await expect(page).toHaveURL(/\/runners\?from=old-link#top$/);
	await expect(page.getByRole("heading", { name: "Runners", level: 1 })).toBeVisible();
	await expect(page.getByRole("link", { name: "Runners", exact: true }))
		.toHaveAttribute("aria-current", "page");
	// The former address was replaced, not pushed: Back returns to the page before it.
	await page.goBack();
	await expect(page).toHaveURL(before);
});
