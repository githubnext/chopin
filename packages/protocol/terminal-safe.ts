/**
 * Text a program printed, made safe to show on one line of a terminal or a log: without the escape
 * sequences and control characters a terminal acts on rather than shows, so it can't color, move
 * the cursor, write the clipboard, ring the bell, or start a line of its own that stands for
 * someone else's.
 */

/**
 * Escape sequences, in their 7-bit and C1 forms: CSI (colors, cursor moves, erasing); OSC, DCS, SOS,
 * PM and APC strings (a title, a clipboard write, a hyperlink), to their terminator or the end of
 * the text; and the rest (ESC and one character, as a reset is).
 */
export const ESCAPES =
	// oxlint-disable-next-line no-control-regex
	/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[ -/]*[0-~]?/g;

/** C0 and C1 control characters but the whitespace ones, tab to carriage return. */
// oxlint-disable-next-line no-control-regex
export const CONTROLS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g;

/**
 * `text` on one line: its escape sequences and controls gone, and each run of whitespace (a line
 * break, a tab, a line or paragraph separator) one space, trimmed.
 */
export function terminalSafe(text: string): string {
	return text.replace(ESCAPES, "").replace(CONTROLS, "").replace(/\s+/g, " ").trim();
}
