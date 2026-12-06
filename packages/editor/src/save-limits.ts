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

/**
 * What one block or text run adds to an edit's update, beyond its text: Lexical's binding keeps
 * every node's type and properties beside it. Measured through the real binding at 165 bytes for an
 * empty paragraph, 289 for a paragraph of one letter and 296 for one from Lexical's own clipboard,
 * so each line, tag or node a transfer counts is taken at more than any of them.
 */
const NODE_BYTES = 330;

function count(text: string, mark: string): number {
	let found = 0;
	for (let at = text.indexOf(mark); at >= 0; at = text.indexOf(mark, at + mark.length)) found++;
	return found;
}

/**
 * How large the update for a paste or drop of `data` can be, whichever of its forms the editor
 * takes: Lexical's own, HTML or plain text. Each is its text and a node for each line, tag or node
 * it holds, which counts every block and run at least once.
 */
function updateBytes(data: DataTransfer | null | undefined): number {
	if (!data) return 0;
	let forms: Array<[string, string]> = [
		["application/x-lexical-editor", '"type"'],
		["text/html", "<"],
		["text/plain", "\n"],
	];
	let most = 0;
	let encoder = new TextEncoder();
	for (let [type, mark] of forms) {
		let text = data.getData(type);
		if (!text) continue;
		most = Math.max(most, encoder.encode(text).byteLength + (count(text, mark) + 1) * NODE_BYTES);
	}
	return most;
}

/**
 * Lock `editor` as soon as `provider` pauses, and refuse a paste or drop while it is paused, or one
 * whose update would be too large to be saved, telling `tooLarge` of the second. Returns what undoes
 * both.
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
		if (provider.paused) {
			// The host already says why nothing goes in.
			event.preventDefault();
			return true;
		}
		if (updateBytes(data) <= limits.MAX_UPDATE_BYTES) return false;
		event.preventDefault();
		tooLarge();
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
