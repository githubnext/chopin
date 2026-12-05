/**
 * How a pull request's body credits the person a coding agent worked for, when Chopin's GitHub App
 * opens or edits it: one note at its end, which the server writes and an agent's text can't replace.
 */

/** The line that starts the note, so a later edit finds and replaces the earlier note. */
export const NOTE_MARKER = "<!-- chopin:requested-by -->";

/** The longest body a caller may give: GitHub takes 65,536 characters, and the note needs room. */
export const BODY_LIMIT = 60_000;

const PASTED_NOTE =
	/\s*Requested by (?:@[A-Za-z0-9_-]+|a teammate) in \S+\. Built by a coding agent with Chopin's GitHub App\.\s*$/;

/** The words that credit the person: `Requested by @mona in <document URL>.` and how it was built. */
export function requestedByNote(login: string | undefined, documentUrl: string): string {
	return `Requested by ${
		login ? `@${login}` : "a teammate"
	} in ${documentUrl}. Built by a coding agent with Chopin's GitHub App.`;
}

/**
 * `body` with the server's note at its end. A note already in `body`, the server's from an earlier
 * edit or one an agent pasted itself, is removed first, so the body carries exactly one, and it is
 * the server's.
 */
export function withNote(body: string, note: string): string {
	let marker = body.indexOf(NOTE_MARKER);
	let text = (marker === -1 ? body : body.slice(0, marker)).replace(PASTED_NOTE, "").trimEnd();
	return `${text ? `${text}\n\n` : ""}${NOTE_MARKER}\n${note}`;
}
