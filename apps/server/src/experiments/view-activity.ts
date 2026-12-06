/**
 * What a person's page does that bears on a document's runner without asking the Planner for work:
 * having the document in view with focus (`session:focus`), which keeps a runner the document already
 * has awake, and typing in its composer, which starts its Planner's wake before the message is sent.
 */

/** A socket's focus reports keep a runner awake at most this often; its page sends one a minute. */
export const FOCUS_TAKEN_MS = 20_000;
/** How long a focus report counts: two of the page's minutes, so one lost report changes nothing. */
export const FOCUS_FRESH_MS = 150_000;
/** A document's Planner is asked to wake for someone typing at most this often. */
export const TYPING_WAKE_MS = 15_000;

/** Whether a focus report at `now`, from a socket that last reported one at `last`, is taken. */
export function focusTaken(last: number | undefined, now: number): boolean {
	return last === undefined || now - last >= FOCUS_TAKEN_MS || now < last;
}

/** Whether a socket whose page last reported focus at `at` has its document in view at `now`. */
export function inView(at: number | undefined, now: number): boolean {
	return at !== undefined && at <= now && now - at < FOCUS_FRESH_MS;
}

/**
 * Whether someone typing wakes the document's Planner: only one who may write, in a document that
 * isn't archived, whose Planner isn't attached or on its way back. A reader's typing, which they
 * can't send, wakes nothing.
 */
export function typingWakes(
	writer: { canEdit: boolean; archived: boolean },
	planner: { attached: boolean; reconnecting: boolean },
): boolean {
	return writer.canEdit && !writer.archived && !planner.attached && !planner.reconnecting;
}

/** When each document's Planner was last asked to wake for someone typing, so it is asked once a while. */
export class TypingWakes {
	#at = new Map<string, number>();

	/** Whether `documentId`'s Planner is asked now: not within `TYPING_WAKE_MS` of the last time. */
	take(documentId: string, now: number): boolean {
		for (let [document, at] of this.#at) {
			if (now - at >= TYPING_WAKE_MS || now < at) this.#at.delete(document);
		}
		if (this.#at.has(documentId)) return false;
		this.#at.set(documentId, now);
		return true;
	}
}
