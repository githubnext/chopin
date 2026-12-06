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
/**
 * A wake that typing started and no message followed lets go after this long: a request still
 * waiting for a machine is withdrawn, and a runner it already took sleeps on its usual idle time.
 */
export const TYPING_WAKE_EXPIRY_MS = 5 * 60_000;
/**
 * The longest a document in view with focus keeps its awake runner from sleeping, counted from its
 * last real work: a message, a Build or another request, or a turn running.
 */
export const FOCUS_KEEPALIVE_MS = 30 * 60_000;

/**
 * The clock focus reports and typing wakes are timed on: this process's monotonic clock, so a step of
 * the wall clock, back or forward, neither stretches nor cuts how long a report counts.
 */
export function viewNow(): number {
	return performance.now();
}

/** Whether a focus report at `now`, from a socket that last reported one at `last`, is taken. */
export function focusTaken(last: number | undefined, now: number): boolean {
	return last === undefined || now - last >= FOCUS_TAKEN_MS || now < last;
}

/**
 * A focus report at `now` on a socket: it counts for the document's view (`focusedAt`), and keeps the
 * runner awake only where `focusTaken` says, paced from the last report taken (`focusTakenAt`), not
 * the last received, so reports every few seconds still keep it awake.
 */
export function focusReport(
	socket: { focusedAt?: number; focusTakenAt?: number },
	now: number,
): boolean {
	socket.focusedAt = now;
	if (!focusTaken(socket.focusTakenAt, now)) return false;
	socket.focusTakenAt = now;
	return true;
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
