import { describe, expect, test } from "bun:test";

import {
	matchShortcut,
	shortcutKeys,
	shortcutLabel,
	shortcutPlatform,
	SHORTCUTS,
	startsSequence,
} from "./shortcuts";

import type { ShortcutContext, ShortcutKey } from "./shortcuts";

function key(value: string, modifiers: Partial<ShortcutKey> = {}): ShortcutKey {
	return {
		key: value,
		metaKey: false,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		...modifiers,
	};
}

let idle: ShortcutContext = { typing: false, modal: false };
let typing: ShortcutContext = { typing: true, modal: false };

describe("shortcut registry", () => {
	test("ids are unique", () => {
		let ids = SHORTCUTS.map(entry => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("no two live shortcuts share a chord", () => {
		let chords = SHORTCUTS.filter(entry => !entry.display).map(entry =>
			`${entry.mod}:${entry.alt}:${entry.shift}:${entry.key}`
		);
		expect(new Set(chords).size).toBe(chords.length);
	});

	test("live shortcuts avoid the editor's formatting and history chords", () => {
		// The editor claims ⌘K only for selected text; otherwise it falls through to search.
		let editor = SHORTCUTS.filter(entry =>
			entry.display && entry.group === "Editing" && entry.id !== "link"
		).map(entry => `${entry.shift}:${entry.key}`);
		for (let entry of SHORTCUTS.filter(entry => entry.mod && !entry.display)) {
			expect(editor).not.toContain(`${entry.shift}:${entry.key}`);
		}
	});
});

describe("platform", () => {
	test("Apple devices use the command key", () => {
		expect(shortcutPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")).toBe("mac");
		expect(shortcutPlatform("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")).toBe("mac");
		expect(shortcutPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("other");
		expect(shortcutPlatform("Mozilla/5.0 (X11; Linux x86_64)")).toBe("other");
	});

	test("native keyboard platform takes precedence over a spoofed user agent", () => {
		expect(shortcutPlatform("Windows NT 10.0", "MacIntel")).toBe("mac");
		expect(shortcutPlatform("Macintosh", "Win32")).toBe("other");
		expect(shortcutPlatform("Macintosh", "Linux x86_64")).toBe("other");
		expect(shortcutPlatform("iPad; CPU OS 17_0 like Mac OS X", "")).toBe("mac");
	});

	test("labels print keycaps for each platform", () => {
		expect(shortcutLabel("search", "mac")).toBe("⌘K");
		expect(shortcutLabel("search", "other")).toBe("Ctrl+K");
		expect(shortcutLabel("toggle-sidebar", "mac")).toBe("⌘\\");
		expect(shortcutLabel("dictate", "mac")).toBe("⌥⇧M");
		expect(shortcutLabel("dictate", "other")).toBe("Alt+Shift+M");
		expect(shortcutLabel("new-document", "mac")).toBe("⌥N");
		expect(shortcutLabel("new-document", "other")).toBe("Alt+N");
		// The composer's chord for asking Chopin, as the tooltip and the sheet print it.
		expect(shortcutLabel("ask-chopin", "mac")).toBe("⌘J");
		expect(shortcutLabel("ask-chopin", "other")).toBe("Ctrl+J");
		expect(shortcutKeys("redo", "mac")).toEqual(["⌘", "⇧", "Z"]);
		expect(shortcutKeys("redo", "other")).toEqual(["Ctrl", "Shift", "Z"]);
	});
});

describe("matchShortcut", () => {
	test("leaves the composer's chord to the composer, which owns the key", () => {
		expect(matchShortcut(key("j", { metaKey: true }), "mac", typing)).toBeUndefined();
		expect(matchShortcut(key("j", { ctrlKey: true }), "other", idle)).toBeUndefined();
	});

	test("matches the platform's modifier only", () => {
		expect(matchShortcut(key("k", { metaKey: true }), "mac", idle)).toBe("search");
		expect(matchShortcut(key("k", { ctrlKey: true }), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("k", { ctrlKey: true }), "other", idle)).toBe("search");
		expect(matchShortcut(key("k", { metaKey: true }), "other", idle)).toBeUndefined();
		expect(matchShortcut(key("k", { metaKey: true, ctrlKey: true }), "mac", idle))
			.toBeUndefined();
	});

	test("Command/Control chords fire while typing; single keys and Alt chords do not", () => {
		expect(matchShortcut(key("k", { metaKey: true }), "mac", typing)).toBe("search");
		expect(matchShortcut(key(".", { metaKey: true }), "mac", typing)).toBe("toggle-chat");
		expect(matchShortcut(key("c"), "mac", typing)).toBeUndefined();
		expect(matchShortcut(key("n", { altKey: true }), "mac", typing)).toBeUndefined();
		expect(matchShortcut(key("Dead", { altKey: true, code: "KeyN" }), "mac", typing))
			.toBeUndefined();
		expect(matchShortcut(key("?", { shiftKey: true }), "mac", typing)).toBeUndefined();
	});

	test("single keys fire outside fields", () => {
		expect(matchShortcut(key("c"), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("n"), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("C", { shiftKey: true }), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("?", { shiftKey: true }), "mac", idle)).toBe("shortcuts");
	});

	test("new document requires exactly Alt+N, including the Mac dead key", () => {
		for (let platform of ["mac", "other"] as const) {
			expect(matchShortcut(key("n", { altKey: true }), platform, idle)).toBe("new-document");
			expect(matchShortcut(key("Dead", { altKey: true, code: "KeyN" }), platform, idle))
				.toBe("new-document");
			for (let modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) {
				expect(matchShortcut(key("n", { altKey: true, ...modifiers }), platform, idle))
					.toBeUndefined();
			}
			expect(matchShortcut(key("c", { altKey: true }), platform, idle)).toBeUndefined();
			expect(matchShortcut(key("?", { altKey: true, shiftKey: true }), platform, idle))
				.toBeUndefined();
			expect(matchShortcut(key("Dead", { altKey: true, code: "KeyM" }), platform, idle))
				.toBeUndefined();
		}
	});

	test("matches the physical key when the layout cannot report an ASCII character", () => {
		expect(matchShortcut(key("Dead", { code: "Backslash", metaKey: true }), "mac", idle))
			.toBe("toggle-sidebar");
		expect(matchShortcut(key("\\", { metaKey: true }), "mac", idle)).toBe("toggle-sidebar");
	});

	test("Dvorak keeps the shortcuts its keys type, not the keys they sit on", () => {
		// ⌘V on Dvorak is the physical Period key; it must stay paste.
		expect(matchShortcut(key("v", { code: "Period", metaKey: true }), "mac", typing))
			.toBeUndefined();
		// ⌘. on Dvorak is the physical E key.
		expect(matchShortcut(key(".", { code: "KeyE", metaKey: true }), "mac", typing))
			.toBe("toggle-chat");
		expect(matchShortcut(key("k", { code: "KeyV", metaKey: true }), "mac", idle)).toBe("search");
	});

	test("AZERTY punctuation chords match the character they type, shifted or not", () => {
		// AZERTY types `.` with Shift on the `;` key.
		expect(
			matchShortcut(key(".", { code: "Comma", metaKey: true, shiftKey: true }), "mac", idle),
		).toBe("toggle-chat");
		// Its unshifted physical Period key types `:` and must not toggle Chat.
		expect(matchShortcut(key(":", { code: "Period", metaKey: true }), "mac", idle))
			.toBeUndefined();
		expect(matchShortcut(key("#", { code: "Backslash", metaKey: true }), "mac", idle))
			.toBeUndefined();
		expect(matchShortcut(key("?", { code: "KeyM", shiftKey: true }), "other", idle))
			.toBe("shortcuts");
		// AZERTY's A sits on the physical Q key; letters stay letters.
		expect(matchShortcut(key("k", { code: "KeyK", ctrlKey: true }), "other", idle)).toBe("search");
	});

	test("non-Latin layouts fall back to the physical key", () => {
		expect(matchShortcut(key("л", { code: "KeyK", metaKey: true }), "mac", idle)).toBe("search");
		expect(matchShortcut(key("ю", { code: "Period", metaKey: true }), "mac", idle))
			.toBe("toggle-chat");
	});

	test("an open modal or composition suppresses every shortcut", () => {
		expect(matchShortcut(key("k", { metaKey: true }), "mac", { typing: false, modal: true }))
			.toBeUndefined();
		expect(matchShortcut(key("k", { metaKey: true, altKey: true }), "mac", idle))
			.toBeUndefined();
		expect(matchShortcut(key("c", { isComposing: true }), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("n", { altKey: true }), "mac", { typing: false, modal: true }))
			.toBeUndefined();
		expect(
			matchShortcut(key("Dead", { code: "KeyN", altKey: true, isComposing: true }), "mac", idle),
		).toBeUndefined();
	});

	test("the sidebar shows decisions with G then D and projects with G then P, as Linear goes", () => {
		expect(shortcutLabel("show-decisions", "mac")).toBe("G then D");
		expect(shortcutLabel("show-projects", "other")).toBe("G then P");
		expect(shortcutKeys("show-decisions", "other")).toEqual(["G", "D"]);
		expect(matchShortcut(key("d"), "mac", idle, "g")).toBe("show-decisions");
		expect(matchShortcut(key("p"), "other", idle, "g")).toBe("show-projects");
		// The second key alone, or after another key, is no shortcut.
		expect(matchShortcut(key("d"), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("d"), "mac", idle, "f")).toBeUndefined();
	});

	test("G then a key never fires in a field, with a modifier or with Shift", () => {
		expect(startsSequence(key("g"), idle)).toBe(true);
		expect(startsSequence(key("g"), typing)).toBe(false);
		expect(startsSequence(key("g", { metaKey: true }), idle)).toBe(false);
		expect(startsSequence(key("g", { altKey: true }), idle)).toBe(false);
		expect(startsSequence(key("h"), idle)).toBe(false);
		expect(matchShortcut(key("d"), "mac", typing, "g")).toBeUndefined();
		expect(matchShortcut(key("d", { metaKey: true }), "mac", idle, "g")).toBeUndefined();
		expect(matchShortcut(key("d", { ctrlKey: true }), "other", idle, "g")).toBeUndefined();
		expect(matchShortcut(key("D", { shiftKey: true }), "mac", idle, "g")).toBeUndefined();
		// The browsers' bookmark-all-tabs chord is left to the browser.
		expect(matchShortcut(key("d", { metaKey: true, shiftKey: true }), "mac", idle))
			.toBeUndefined();
		expect(matchShortcut(key("d", { ctrlKey: true, shiftKey: true }), "other", idle))
			.toBeUndefined();
	});

	test("the inbox's K and J are listed, and left to the inbox", () => {
		expect(shortcutKeys("previous-decision", "mac")).toEqual(["K"]);
		expect(shortcutKeys("next-decision", "other")).toEqual(["J"]);
		expect(matchShortcut(key("k"), "mac", idle)).toBeUndefined();
		expect(matchShortcut(key("j"), "other", idle)).toBeUndefined();
	});

	test("editor chords are listed but never handled", () => {
		expect(matchShortcut(key("b", { metaKey: true }), "mac", typing)).toBeUndefined();
		expect(shortcutLabel("link", "mac")).toBe(shortcutLabel("search", "mac"));
		expect(matchShortcut(key("z", { metaKey: true, shiftKey: true }), "mac", typing))
			.toBeUndefined();
	});
});
