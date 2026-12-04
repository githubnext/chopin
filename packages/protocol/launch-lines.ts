/**
 * What a connector says of a launch that failed to start, besides how it ended: the last lines its
 * stderr carried, each told by where it came from. `launcher` is the sandbox's own launcher (MXC's
 * `lxc-exec` and the bubblewrap it runs), which failed before the launch's program could; `backend`
 * is anything else, the program's own words. One check (`isLaunchLines`) and one scrubber
 * (`scrubbedLaunchLine`) serve both sides: the connector scrubs each line before it sends it, and
 * Chopin checks what it takes and scrubs it again before it logs it. They are still a program's
 * words, so Chopin treats them as untrusted text.
 */

import { maskedTokens } from "./secret-text";
import { terminalSafe } from "./terminal-safe";

/** The most lines a failure carries. */
export const LAUNCH_LINES_MAX = 5;
/** The longest line, in UTF-16 code units, as JavaScript counts a string's length. */
export const LAUNCH_LINE_CHARS = 300;
export const LAUNCH_LINE_SOURCES = ["launcher", "backend"] as const;
export type LaunchLineSource = (typeof LAUNCH_LINE_SOURCES)[number];

export type LaunchLine = { source: LaunchLineSource; text: string };

/**
 * A line's text as both sides hold it: 1 to `LAUNCH_LINE_CHARS` UTF-16 code units (without the `u`
 * flag, a character outside the Basic Multilingual Plane counts as two), and none of them a control
 * a terminal acts on rather than shows, nor a line or paragraph separator: each is one plain line.
 */
export const LAUNCH_LINE_TEXT = new RegExp(
	String.raw`^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]{1,${LAUNCH_LINE_CHARS}}$`,
);

/** Whether `value` is a failure's lines in their checked shape and bounds, each one plain line. */
export function isLaunchLines(value: unknown): value is LaunchLine[] {
	return Array.isArray(value) && value.length <= LAUNCH_LINES_MAX
		&& value.every(line =>
			typeof line === "object" && line !== null
			&& Object.keys(line).length === 2
			&& (LAUNCH_LINE_SOURCES as readonly unknown[]).includes((line as LaunchLine).source)
			&& typeof (line as LaunchLine).text === "string"
			&& LAUNCH_LINE_TEXT.test((line as LaunchLine).text)
		);
}

/**
 * A line a launch printed, as either side may tell it: masked (`masked`, such as the launch's own
 * secrets, then every token shape, `maskedTokens`), on one line without escapes or controls
 * (`terminalSafe`), masked again, as a control gone can join a secret back together, and cut last
 * to `LAUNCH_LINE_CHARS` at a whole character, marked `…` within the bound. Empty when nothing is
 * left to tell; otherwise always a text `LAUNCH_LINE_TEXT` takes.
 */
export function scrubbedLaunchLine(
	text: string,
	masked: (text: string) => string = text => text,
): string {
	let mask = (text: string) => maskedTokens(masked(text));
	return bounded(mask(terminalSafe(mask(text))));
}

/** `text` cut to `LAUNCH_LINE_CHARS` code units, never within a character, marked where it is cut. */
function bounded(text: string) {
	if (text.length <= LAUNCH_LINE_CHARS) return text;
	let kept = "";
	for (let character of text) {
		if (kept.length + character.length > LAUNCH_LINE_CHARS - 1) break;
		kept += character;
	}
	return `${kept}…`;
}
