import {
	currentShortcutPlatform,
	matchShortcut,
	SEQUENCE_MS,
	shortcutLabel,
	startsSequence,
} from "./shortcuts";

import type { ShortcutId } from "./shortcuts";

export type ShortcutActions = Partial<Record<ShortcutId, () => void>>;

const TYPING =
	"input, textarea, select, [contenteditable]:not([contenteditable='false']), [role=menu], [role=listbox]";

export function shortcutHint(id: ShortcutId): string {
	return shortcutLabel(id, currentShortcutPlatform());
}

/** Listens on the window, after the editor and fields have had their chance to claim a key. */
export function listenForShortcuts(actions: () => ShortcutActions): () => void {
	let platform = currentShortcutPlatform();
	// The first key of a sequence, such as G of G then D, while it waits for the second.
	let leader: { key: string; at: number } | undefined;
	let keyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.repeat) return;
		let target = event.target instanceof Element ? event.target : null;
		let context = { typing: !!target?.closest(TYPING), modal: false };
		let previous = leader && Date.now() - leader.at <= SEQUENCE_MS ? leader.key : undefined;
		leader = undefined;
		let id = matchShortcut(event, platform, context, previous);
		if (!id && previous === undefined && startsSequence(event, context)) {
			leader = { key: event.key.toLowerCase(), at: Date.now() };
		}
		let action = id && actions()[id];
		if (!action) return;
		// Asked only of a key that is a shortcut: the search reads the whole page, and every key
		// typed into a long document would pay for it.
		let modal = [...document.querySelectorAll("[aria-modal='true']")].some(modal =>
			!modal.closest("[inert]")
		);
		if (modal) return;
		event.preventDefault();
		action();
	};
	window.addEventListener("keydown", keyDown);
	return () => window.removeEventListener("keydown", keyDown);
}
