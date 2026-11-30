import { PLANNER_NAME } from "@chopin/editor/people";
/**
 * The one registry of Chopin's keyboard shortcuts. Handlers, tooltip hints, menus,
 * and the shortcuts sheet all read from here so a chord is never described in two places.
 */

export type ShortcutPlatform = "mac" | "other";

export type ShortcutId =
	| "search"
	| "new-document"
	| "toggle-sidebar"
	| "toggle-chat"
	| "show-projects"
	| "show-decisions"
	| "shortcuts"
	| "previous-decision"
	| "next-decision"
	| "bold"
	| "italic"
	| "strikethrough"
	| "link"
	| "numbered-list"
	| "bulleted-list"
	| "code"
	| "code-block"
	| "ask-chopin"
	| "dictate"
	| "undo"
	| "redo";

export type ShortcutGroup = "General" | "Decisions" | "Editing";

/** The shortcuts sheet's sections, in order. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ["General", "Decisions", "Editing"];

export type Shortcut = {
	id: ShortcutId;
	label: string;
	group: ShortcutGroup;
	key: string;
	/** ⌘ on a Mac, Ctrl elsewhere. */
	mod?: boolean;
	alt?: boolean;
	shift?: boolean;
	/** Physical fallback when the layout cannot report a printable ASCII character. */
	code?: string;
	/**
	 * A key pressed alone just before this one, as Linear's G-then-key shortcuts go to a place:
	 * `after: "g", key: "d"` is G then D. Unmodified keys both, so it never fires while typing and
	 * no browser reserves it.
	 */
	after?: string;
	/** Listed in the sheet only; the editor owns the key. */
	display?: boolean;
};

export const SHORTCUTS: readonly Shortcut[] = [
	{
		id: "search",
		label: "Search documents",
		group: "General",
		key: "k",
		code: "KeyK",
		mod: true,
	},
	{
		id: "new-document",
		label: "New document",
		group: "General",
		key: "n",
		code: "KeyN",
		alt: true,
	},
	{
		id: "toggle-sidebar",
		label: "Show or hide sidebar",
		group: "General",
		key: "\\",
		code: "Backslash",
		mod: true,
	},
	{
		id: "toggle-chat",
		label: "Show or hide chat",
		group: "General",
		key: ".",
		code: "Period",
		mod: true,
	},
	{ id: "show-projects", label: "Show projects", group: "General", key: "p", after: "g" },
	{ id: "show-decisions", label: "Show decisions", group: "General", key: "d", after: "g" },
	{ id: "shortcuts", label: "Keyboard shortcuts", group: "General", key: "?" },
	// The Decisions inbox owns its keys, outside fields, while it is open (`decisions/inbox-page.tsx`).
	{
		id: "previous-decision",
		label: "Previous decision",
		group: "Decisions",
		key: "k",
		display: true,
	},
	{ id: "next-decision", label: "Next decision", group: "Decisions", key: "j", display: true },
	{ id: "bold", label: "Bold", group: "Editing", key: "b", mod: true, display: true },
	{ id: "italic", label: "Italic", group: "Editing", key: "i", mod: true, display: true },
	{
		id: "strikethrough",
		label: "Strikethrough",
		group: "Editing",
		key: "x",
		mod: true,
		shift: true,
		display: true,
	},
	{ id: "link", label: "Link selected text", group: "Editing", key: "k", mod: true, display: true },
	// The Chat composer's, as Slack's message box has them (`chat/rich/shortcuts.ts`).
	{
		id: "numbered-list",
		label: "Numbered list",
		group: "Editing",
		key: "7",
		code: "Digit7",
		mod: true,
		shift: true,
		display: true,
	},
	{
		id: "bulleted-list",
		label: "Bulleted list",
		group: "Editing",
		key: "8",
		code: "Digit8",
		mod: true,
		shift: true,
		display: true,
	},
	{ id: "code", label: "Code", group: "Editing", key: "c", mod: true, shift: true, display: true },
	{
		id: "code-block",
		label: "Code block",
		group: "Editing",
		key: "c",
		mod: true,
		alt: true,
		shift: true,
		display: true,
	},
	// The composer owns the key: it writes an @chopin mention into the draft (`chat/ask-chopin.ts`).
	{
		id: "ask-chopin",
		label: `Ask ${PLANNER_NAME}`,
		group: "Editing",
		key: "j",
		mod: true,
		display: true,
	},
	{
		id: "dictate",
		label: "Dictate a message",
		group: "Editing",
		key: "m",
		alt: true,
		shift: true,
		code: "KeyM",
		display: true,
	},
	{ id: "undo", label: "Undo", group: "Editing", key: "z", mod: true, display: true },
	{ id: "redo", label: "Redo", group: "Editing", key: "z", mod: true, shift: true, display: true },
];

export function shortcutPlatform(userAgent: string, platform?: string): ShortcutPlatform {
	// Native editing commands follow the OS platform even when the browser spoofs its user agent.
	return /Mac|iPhone|iPad|iPod/.test(platform || userAgent) ? "mac" : "other";
}

export function currentShortcutPlatform(): ShortcutPlatform {
	return typeof navigator === "undefined"
		? "other"
		: shortcutPlatform(navigator.userAgent, navigator.platform);
}

function shortcut(id: ShortcutId): Shortcut {
	return SHORTCUTS.find(entry => entry.id === id)!;
}

function keyName(key: string): string {
	return key.length === 1 ? key.toUpperCase() : key;
}

/** How long the first key of a sequence waits for its second, as Linear's and GitHub's do. */
export const SEQUENCE_MS = 1500;

/** The separate keys of a chord, as printed on keycaps; a sequence's in the order pressed. */
export function shortcutKeys(id: ShortcutId, platform: ShortcutPlatform): string[] {
	let entry = shortcut(id);
	let keys: string[] = entry.after ? [keyName(entry.after)] : [];
	if (entry.mod) keys.push(platform === "mac" ? "⌘" : "Ctrl");
	if (entry.alt) keys.push(platform === "mac" ? "⌥" : "Alt");
	if (entry.shift) keys.push(platform === "mac" ? "⇧" : "Shift");
	keys.push(keyName(entry.key));
	return keys;
}

/** A chord as one string: `⌘K` on a Mac, `Ctrl+K` elsewhere; a sequence as `G then D`. */
export function shortcutLabel(id: ShortcutId, platform: ShortcutPlatform): string {
	return shortcutKeys(id, platform).join(
		shortcut(id).after ? " then " : platform === "mac" ? "" : "+",
	);
}

function bare(event: ShortcutKey): boolean {
	return !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
		&& !event.isComposing;
}

/** The key begins a sequence: pressed alone, outside a field. */
export function startsSequence(event: ShortcutKey, context: ShortcutContext): boolean {
	if (context.typing || context.modal || !bare(event)) return false;
	let key = event.key.toLowerCase();
	return SHORTCUTS.some(entry => entry.after === key);
}

export type ShortcutKey = {
	key: string;
	code?: string;
	metaKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	isComposing?: boolean;
};

export type ShortcutContext = {
	/** Focus is in a text field, contenteditable, or a menu with its own keys. */
	typing: boolean;
	/** A modal dialog or drawer owns the keyboard. */
	modal: boolean;
};

/**
 * Single keys, sequences and Alt chords never fire while typing. Command/Control chords may
 * fire in fields unless the editor claims and prevents the event first. `previous` is the key
 * that began a sequence, pressed alone within `SEQUENCE_MS` before this one.
 */
export function matchShortcut(
	event: ShortcutKey,
	platform: ShortcutPlatform,
	context: ShortcutContext,
	previous?: string,
): ShortcutId | undefined {
	if (event.isComposing || context.modal) return;
	if (previous !== undefined) {
		if (context.typing || !bare(event)) return;
		let key = event.key.toLowerCase();
		return SHORTCUTS.find(entry => entry.after === previous && entry.key === key)?.id;
	}
	let mod = platform === "mac" ? event.metaKey : event.ctrlKey;
	let other = platform === "mac" ? event.ctrlKey : event.metaKey;
	if (other) return;
	let key = event.key.toLowerCase();
	// Prefer the typed character, including ASCII punctuation. The physical key is only
	// a fallback for dead keys, unidentified keys, and non-ASCII layouts.
	let physicalFallback = !/^[\x20-\x7e]$/.test(event.key) && !event.shiftKey;
	for (let entry of SHORTCUTS) {
		if (entry.display || entry.after) continue;
		if (!!entry.mod !== mod || !!entry.alt !== event.altKey) continue;
		if (!entry.mod && context.typing) continue;
		// Punctuation needs Shift on some layouts (`.` on AZERTY, `?` nearly everywhere), so
		// Shift only distinguishes letter chords.
		if (/^[a-z0-9]$/.test(entry.key) && !!entry.shift !== event.shiftKey) continue;
		if (
			key === entry.key
			|| (physicalFallback && entry.code !== undefined && event.code === entry.code)
		) {
			return entry.id;
		}
	}
	return;
}
