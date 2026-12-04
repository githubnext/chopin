/**
 * What of Chopin's and an agent's text reaches the terminal, and how: its secrets masked, and on one
 * line, without the escapes and controls that would act on the terminal. The shapes a credential
 * takes and what a terminal acts on are Chopin's own (`@chopin/protocol/secret-text` and
 * `terminal-safe`), so what chopin masks Chopin does too.
 */

import { maskedTokens } from "@chopin/protocol/secret-text";
import { terminalSafe } from "@chopin/protocol/terminal-safe";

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
	return maskedTokens(text);
}

/** The most characters of Chopin's or an agent's text that one terminal line shows. */
export const SHOWN_CHARS = 500;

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
	let line = mask(terminalSafe(mask(text)));
	let shown = [...line];
	return shown.length > limit ? `${shown.slice(0, limit - 1).join("")}…` : line;
}

/** `error`'s message, or what was thrown, its first line as the terminal shows it. */
export function errorLine(error: unknown): string {
	return shownText((error instanceof Error ? error.message : String(error)).split("\n")[0]!);
}
