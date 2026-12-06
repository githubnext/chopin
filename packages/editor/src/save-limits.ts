/**
 * What the editor takes in, as far as it can be saved.
 *
 * The provider pauses past `PAUSE_BYTES` unsaved (`PlanProvider.paused`), and the document is
 * locked while it does. The lock is React state, applied after a render, so it is also applied here
 * at once, before any further input reaches the document. And one edit can carry more than any
 * lock can stop: a paste or a drop is a single update, and the server refuses one larger than
 * `MAX_UPDATE_BYTES` for good. Such a paste is refused here, before it touches the document, and the
 * clipboard keeps it.
 */

import { COMMAND_PRIORITY_CRITICAL, DROP_COMMAND, mergeRegister, PASTE_COMMAND } from "lexical";
import { limits } from "@chopin/dialect";

import type { LexicalEditor } from "lexical";
import type { PlanProvider } from "./provider";

/** What a paste or drop carries: its plain text, or its HTML where it has no plain text. */
function bytesOf(data: DataTransfer | null | undefined): number {
	if (!data) return 0;
	let text = data.getData("text/plain") || data.getData("text/html");
	return new TextEncoder().encode(text).byteLength;
}

/**
 * Lock `editor` as soon as `provider` pauses, and refuse a paste or drop while it is paused, or one
 * too large to be saved, telling `tooLarge` of the second. Returns what undoes both.
 */
export function registerSaveLimits(
	editor: LexicalEditor,
	provider: Pick<PlanProvider, "paused" | "on" | "off">,
	tooLarge: () => void,
): () => void {
	let paused = (value: boolean) => {
		if (value) editor.setEditable(false);
	};
	let admit = (event: Event, data: DataTransfer | null | undefined): boolean => {
		let large = bytesOf(data) > limits.MAX_UPDATE_BYTES;
		if (!large && !provider.paused) return false;
		event.preventDefault();
		// While paused, the host already says why nothing goes in.
		if (large) tooLarge();
		return true;
	};
	provider.on("paused", paused);
	return mergeRegister(
		() => provider.off("paused", paused),
		editor.registerCommand(
			PASTE_COMMAND,
			event =>
				admit(
					event,
					"clipboardData" in event
						? event.clipboardData
						: "dataTransfer" in event
						? event.dataTransfer
						: undefined,
				),
			COMMAND_PRIORITY_CRITICAL,
		),
		editor.registerCommand(
			DROP_COMMAND,
			event => admit(event, event.dataTransfer),
			COMMAND_PRIORITY_CRITICAL,
		),
	);
}
