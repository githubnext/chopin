import { expect, test } from "bun:test";
import { Menu } from "@base-ui/react/menu";
import { renderToStaticMarkup as render } from "react-dom/server";
import { INTERNAL } from "@chopin/protocol/plain-words";

import { NewDocumentChoice, OsChip, OsChoices, osNote } from "./os-chip";

import type { ReactElement } from "react";

/** A menu's content as it draws open. */
function open(content: ReactElement) {
	return render(<Menu.Root open>{content}</Menu.Root>);
}

/** The words in `markup`, tags left out. */
function words(markup: string) {
	return markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

test("before chopin is asked to work, the chip offers both systems and says to choose first", () => {
	let menu = open(<OsChoices onChoose={() => {}} os="linux" />);
	expect(words(menu)).toContain(
		"Runs on Linux. Choose the OS before asking chopin to work on this document.",
	);
	expect(menu.match(/role="menuitemradio"/g)).toHaveLength(2);
	expect(menu).toMatch(/role="menuitemradio"[^>]*aria-checked="true"[^>]*>.*?Linux/);
	let chip = render(
		<OsChip
			disabled={false}
			fixed={false}
			onChoose={() => {}}
			onNewDocument={() => {}}
			os="linux"
		/>,
	);
	expect(chip).toContain('aria-label="Runs on Linux"');
	expect(chip).toContain(
		'title="Runs on Linux. Choose the OS before asking chopin to work on this document."',
	);
	expect(chip).not.toContain("data-fixed");
});

test("once the OS is fixed, the chip says so and offers a new document on the other system instead", () => {
	let menu = open(<NewDocumentChoice onNewDocument={() => {}} os="linux" />);
	expect(words(menu)).toContain("Runs on Linux. To use Windows, start a new document.");
	expect(menu).not.toContain("menuitemradio");
	expect(menu.match(/role="menuitem"/g)).toHaveLength(1);
	expect(words(menu)).toContain("New document on Windows");
	expect(words(open(<NewDocumentChoice onNewDocument={() => {}} os="windows" />)))
		.toContain("Runs on Windows. To use Linux, start a new document. New document on Linux");
	let chip = render(
		<OsChip disabled={false} fixed onChoose={() => {}} onNewDocument={() => {}} os="windows" />,
	);
	expect(chip).toContain('aria-label="Runs on Windows"');
	expect(chip).toContain('title="Runs on Windows. To use Linux, start a new document."');
	expect(chip).toContain('data-fixed=""');
});

test("the chip's words are plain: none of Chopin's own terms", () => {
	for (let os of ["linux", "windows"] as const) {
		for (let fixed of [false, true]) expect(INTERNAL.test(osNote(os, fixed))).toBe(false);
		expect(INTERNAL.test(words(open(<NewDocumentChoice onNewDocument={() => {}} os={os} />))))
			.toBe(false);
	}
});
