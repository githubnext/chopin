/**
 * Why something asks for a document's runner. A runner VM is leased, woken or placed again only for
 * what a person does to get work from the Planner: sending a Chat message, retrying one, a message
 * that waited in the queue, sending a comment to the Planner, answering a Decision, starting a
 * build or an investigation run, and typing in the composer of a document whose Planner sleeps, so
 * its wake starts before the message is sent. Opening or reading a document asks for nothing.
 * A focused view (`focused-view`) only keeps a runner the document already has from going to
 * sleep (`plannerFocused`); it never leases one. Automatic work (`system`, `background`) never
 * leases.
 */
export type LeaseCause =
	| "chat-send"
	| "chat-retry"
	| "queued-message"
	| "comment-send"
	| "decision-answer"
	| "build"
	| "investigation-run"
	| "investigation-from-turn"
	| "composer-typing"
	| "focused-view"
	| "system"
	| "background";

/** Whether `cause` may lease, wake or place a runner (see `LeaseCause`). */
export function mayLease(cause: LeaseCause): boolean {
	switch (cause) {
		case "chat-send":
		case "chat-retry":
		case "queued-message":
		case "comment-send":
		case "decision-answer":
		case "build":
		case "investigation-run":
		case "investigation-from-turn":
		case "composer-typing":
			return true;
		case "focused-view":
		case "system":
		case "background":
			return false;
	}
}
