import { expect } from "@playwright/test";
import { capture, plate, scan, test } from "./fixture";

let actions = "Actions for Design system audit";

test(
	"menu: keyboard, visible focus, Escape and reduced motion",
	async ({ page, visualReview }, info) => {
		let trigger = plate(page, "interactive-document-actions").getByRole("button", {
			name: actions,
		});
		await trigger.focus();
		await page.keyboard.press("ArrowDown");
		let menu = page.getByRole("menu", { name: actions, exact: true });
		await expect(menu).toBeVisible();
		await expect(menu.getByRole("menuitem", { name: "Copy link", exact: true })).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(menu.getByRole("menuitem", { name: "Rename", exact: true })).toBeFocused();
		await page.keyboard.press("ArrowDown");
		let archive = menu.getByRole("menuitem", { name: "Archive", exact: true });
		await expect(archive).toBeFocused();
		if (visualReview) {
			await capture(page, menu, "menu-focus.png");
			await scan(page, info, "menu", '.document-actions-menu[role="menu"]');
		}
		await expect.poll(() =>
			menu.evaluate(element => element.getAnimations({ subtree: true }).length)
		)
			.toBe(0);
		await page.keyboard.press("Escape");
		await expect(menu).toHaveCount(0);
		await expect(trigger).toBeFocused();
	},
);

test(
	"dialog: initial focus, trap, disabled save, error and focus return",
	async ({ page, visualReview }, info) => {
		await plate(page, "interactive-document-actions").getByRole("checkbox", {
			name: "Simulate save error",
		}).check();
		let trigger = page.getByRole("button", { name: actions, exact: true });
		await trigger.focus();
		await page.keyboard.press("ArrowDown");
		await page.getByRole("menuitem", { name: "Rename", exact: true }).press("Enter");
		let dialog = page.getByRole("dialog", { name: "Rename document", exact: true });
		let title = dialog.getByRole("textbox", { name: "Document title", exact: true });
		await expect(title).toBeFocused();
		await page.keyboard.press("Shift+Tab");
		await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(title).toBeFocused();
		await title.fill("");
		await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
		if (visualReview) {
			await capture(page, dialog, "dialog-disabled.png", 0);
			await scan(page, info, "dialog-disabled", '.navigation-modal-content[role="dialog"]');
		}
		await title.fill("Revised document title");
		await dialog.getByRole("button", { name: "Save", exact: true }).click();
		await expect(dialog.getByRole("alert")).toHaveText("Could not rename document.");
		await expect(title).toHaveAttribute("aria-invalid", "true");
		if (visualReview) {
			await capture(page, dialog, "dialog-error.png", 0);
			await scan(page, info, "dialog-error", '.navigation-modal-content[role="dialog"]');
		}
		await expect.poll(() =>
			dialog.evaluate(element => element.getAnimations({ subtree: true }).length)
		)
			.toBe(0);
		await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		await expect(trigger).toBeFocused();
	},
);

test("reduced motion also applies to pointer-opened overlays", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.getByRole("button", { name: actions, exact: true }).click();
	let menu = page.getByRole("menu", { name: actions, exact: true });
	await expect(menu).toHaveAttribute("data-motion-immediate", "true");
	let menuMotion = await menu.evaluate(element => ({
		transition: getComputedStyle(element).transitionDuration,
		animation: getComputedStyle(element).animationDuration,
	}));
	for (let value of Object.values(menuMotion)) {
		expect(value.split(",").every(duration => parseFloat(duration) <= 0.001)).toBe(true);
	}
	await menu.getByRole("menuitem", { name: "Rename", exact: true }).click();
	let dialog = page.getByRole("dialog", { name: "Rename document", exact: true });
	let duration = await dialog.evaluate(element => getComputedStyle(element).transitionDuration);
	expect(duration.split(",").every(value => parseFloat(value) <= 0.001)).toBe(true);
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(dialog).toHaveCount(0);
});

test("OS chip: both systems until chopin is asked to work, then only a new document on the other, by keyboard", async ({ page }) => {
	let chat = plate(page, "chat");
	// Other plates hold menus drawn open; the chip's is the one saying what its document runs on.
	let menuOf = (note: string) => page.getByRole("menu").filter({ hasText: note });
	let choosing = chat.getByRole("button", { name: "Runs on Linux", exact: true });
	await choosing.focus();
	await page.keyboard.press("ArrowDown");
	let choices = menuOf(
		"Runs on Linux. Choose the OS before asking chopin to work on this document.",
	);
	await expect(choices).toBeVisible();
	await expect(choices.getByRole("menuitemradio")).toHaveCount(2);
	await expect(choices.getByRole("menuitemradio", { name: "Linux", exact: true }))
		.toHaveAttribute("aria-checked", "true");
	await page.keyboard.press("Escape");
	await expect(choices).toHaveCount(0);
	await expect(choosing).toBeFocused();
	let fixed = chat.getByRole("button", { name: "Runs on Windows", exact: true });
	await fixed.focus();
	await page.keyboard.press("ArrowDown");
	let other = menuOf("Runs on Windows. To use Linux, start a new document.");
	await expect(other).toBeVisible();
	await expect(other.getByRole("menuitemradio")).toHaveCount(0);
	await expect(other.getByRole("menuitem", { name: "New document on Linux", exact: true }))
		.toBeFocused();
	await page.keyboard.press("Escape");
	await expect(other).toHaveCount(0);
	await expect(fixed).toBeFocused();
});

test("account menu: the chosen theme reads as chosen under the pointer that chose it, at rest and under the keyboard", async ({ page }) => {
	let menu = plate(page, "dropdowns").getByRole("menu");
	let row = menu.getByRole("group", { name: "Theme", exact: true });
	let segment = (name: string) => row.getByRole("menuitemradio", { name, exact: true });
	// The petrol wash and edge and the hover surface, as the page resolves them in its theme now.
	let roles = () =>
		menu.evaluate(element => {
			let probe = document.createElement("span");
			probe.style.background = "var(--color-brand-wash)";
			probe.style.color = "var(--color-brand)";
			probe.style.borderColor = "var(--color-hover)";
			element.append(probe);
			let style = getComputedStyle(probe);
			let resolved = {
				wash: style.backgroundColor,
				edge: style.color,
				hover: style.borderTopColor,
			};
			probe.remove();
			return resolved;
		});
	await row.scrollIntoViewIfNeeded();
	for (
		let [name, other] of [["Dark", "Light"], ["Light", "System"], ["System", "Dark"]] as const
	) {
		await segment(name).click();
		await expect(segment(name)).toHaveAttribute("aria-checked", "true");
		let { edge, hover, wash } = await roles();
		// Still under the pointer, the segment just chosen is the petrol wash inside the petrol edge.
		await expect(segment(name)).toHaveCSS("background-color", wash);
		await expect(segment(name)).toHaveCSS("outline-style", "solid");
		await expect(segment(name)).toHaveCSS("outline-color", edge);
		// Another segment under the pointer takes the hover surface, never the chosen look.
		await segment(other).hover();
		await expect(segment(other)).toHaveCSS("background-color", hover);
		await expect(segment(other)).toHaveCSS("outline-style", "none");
		await expect(segment(name)).toHaveCSS("background-color", wash);
		await page.mouse.move(0, 0);
		await expect(segment(name)).toHaveCSS("background-color", wash);
		await expect(segment(other)).not.toHaveCSS("background-color", wash);
	}
	// The keyboard's focus ring takes the edge's place on the chosen segment, which keeps its wash.
	let { wash } = await roles();
	await segment("System").focus();
	await page.keyboard.press("ArrowLeft");
	await expect(segment("Dark")).toBeFocused();
	await expect(segment("Dark")).not.toHaveCSS("background-color", wash);
	await page.keyboard.press("ArrowRight");
	await expect(segment("System")).toBeFocused();
	await expect(segment("System")).toHaveCSS("background-color", wash);
	await expect(segment("System")).toHaveCSS("outline-width", "2px");
});
