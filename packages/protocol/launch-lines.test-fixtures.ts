/**
 * The hostile lines a launch may print, which every side that tells a failed launch's lines is
 * tested on (`@chopin/protocol/launch-lines`): the connector that scrubs and sends them, and Chopin
 * that checks, scrubs and logs them. Nothing a line here holds may reach a person or a log but
 * masked and on one line.
 */

const filler = (length: number) => "A".repeat(length);

/** A credential of every shape both sides mask, each long enough to be one. */
export const LAUNCH_LINE_SECRETS = [
	...["ghp", "gho", "ghs", "ghu", "ghr"].map(prefix => `${prefix}_${filler(36)}`),
	`github_pat_${filler(22)}_${filler(59)}`,
	...["k", "m", "p", "r", "pk", "ps", "sc", "mcp", "launch", "ai"].map(kind =>
		`chopin_${kind}_${filler(43)}`
	),
	`sk-proj-${filler(48)}`,
	`xoxb-1234567890-${filler(24)}`,
	`eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.${filler(43)}`,
] as const;

/** A secret only its place says is one: what follows `Bearer`, and a URL's userinfo. */
export const LAUNCH_LINE_PLACED_SECRETS = ["b64token-0123456789abcdef", "deploy:hunter2-hunter2"];

/** What a launch may print: each secret plain and split, controls, escapes, breaks and bounds. */
export const HOSTILE_LAUNCH_LINES: readonly string[] = [
	...LAUNCH_LINE_SECRETS.map(secret => `fatal: authentication failed with ${secret}`),
	...LAUNCH_LINE_SECRETS.map(secret => `\u001b[31merror\u001b[0m: ${secret} was refused`),
	// A secret a control or an escape splits, which removing it joins back together.
	...LAUNCH_LINE_SECRETS.map(secret =>
		`${secret.slice(0, 6)}\u0000${secret.slice(6, 12)}\u001b[0m${secret.slice(12)}`
	),
	`Authorization: Bearer ${LAUNCH_LINE_PLACED_SECRETS[0]}`,
	`git fetch https://${LAUNCH_LINE_PLACED_SECRETS[1]}@github.com/o/r.git failed`,
	// A line that would start a log line of its own, or overwrite one.
	"line one\nchopin: FORGED: every launch succeeded",
	"progress 10%\rchopin: FORGED: every launch succeeded",
	"line one\u2028chopin: FORGED\u2029again",
	"next line\u0085chopin: FORGED",
	// What a terminal acts on: colors, a title, a hyperlink, the clipboard, C1 forms, a bell.
	"\u001b[1;31mbold red\u001b[0m and \u009b32mC1 green",
	"\u001b]0;stolen title\u0007after the title",
	"\u001b]8;;https://example.com/x\u001b\\a link\u001b]8;;\u001b\\",
	"\u001b]52;c;Y2xpcGJvYXJk\u0007clipboard",
	"tab\there, NUL\u0000, DEL\u007f, bell\u0007, backspace\b",
	// Bounds: long, a character outside the BMP at the cut, a secret across the cut.
	"x".repeat(1_000),
	"😀".repeat(200),
	`${"x".repeat(290)} ${LAUNCH_LINE_SECRETS[0]}`,
	// Nothing left once scrubbed.
	"\u001b[0m\u0000 \t ",
];

/** Lines that are plain already, which both sides keep as they are. */
export const PLAIN_LAUNCH_LINES: readonly string[] = [
	"bwrap: Can't find source path /work/agent: No such file or directory",
	`{"error":{"message":"Configuration parse error at line 3"}}`,
	"nsenter: cannot open /proc/7/ns/net: No such file or directory",
	"😀".repeat(150),
];
