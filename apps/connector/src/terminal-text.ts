/**
 * What of Chopin's and an agent's text reaches the terminal, and how: its secrets masked, and on one
 * line, without the escapes and controls that would act on the terminal.
 */

const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const TOKEN =
	/\b(?:gh[opsur]_|github_pat_|chopin_(?:[kmpr]|pk|ps|sc|mcp|launch)_|sk-)[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*|\b(Bearer\s+)\S{8,}/g;

/**
 * `text` with URL credentials, token-shaped strings and each of the `secrets` it knows, such as
 * --env values and a Planner credential, masked, for the terminal. Secrets shorter than 8
 * characters are left, since they would mask ordinary words.
 */
export function redacted(text: string, secrets: string[] = []) {
	// The longest first, so one that contains another is masked whole.
	for (let secret of [...secrets].sort((a, b) => b.length - a.length)) {
		if (secret.length >= 8) text = text.replaceAll(secret, "[redacted]");
	}
	return text
		.replace(USERINFO, "$1[redacted]@")
		.replace(TOKEN, (_match, bearer?: string) => `${bearer ?? ""}[redacted]`);
}

/** The most characters of Chopin's or an agent's text that one terminal line shows. */
export const SHOWN_CHARS = 500;

// Escape sequences, in their 7-bit and C1 forms: CSI (colors, cursor moves, erasing); OSC, DCS, SOS,
// PM and APC strings (a title, a clipboard write, a hyperlink), to their terminator or the end of
// the text; and the rest (ESC and one character, as a reset is).
const ESCAPES =
	// oxlint-disable-next-line no-control-regex
	/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[ -/]*[0-~]?/g;
// C0 and C1 control characters, which go; the whitespace ones, tab to carriage return, become spaces.
// oxlint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g;

/**
 * Text from Chopin or an agent as the terminal shows it: on one line, without escape sequences or
 * control characters, so it can't color, move the cursor, write the clipboard, ring the bell or
 * stand for a line of chopin's own; masked (`redacted`, then `masked`) as given and again once the
 * escapes and controls that can split a secret are gone; and cut to `limit` characters, which a
 * cut can't leave part of a secret in. Empty when nothing is left to show.
 */
export function shownText(
	text: string,
	{ limit = SHOWN_CHARS, masked = (text: string) => text }: {
		limit?: number;
		masked?: (text: string) => string;
	} = {},
): string {
	let mask = (text: string) => masked(redacted(text));
	let line = mask(
		mask(text).replace(ESCAPES, "").replace(CONTROLS, "").replace(/\s+/g, " ").trim(),
	);
	let shown = [...line];
	return shown.length > limit ? `${shown.slice(0, limit - 1).join("")}…` : line;
}

/** `error`'s message, or what was thrown, its first line as the terminal shows it. */
export function errorLine(error: unknown): string {
	return shownText((error instanceof Error ? error.message : String(error)).split("\n")[0]!);
}
