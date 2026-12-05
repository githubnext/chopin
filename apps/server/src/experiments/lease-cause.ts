export type LeaseCause =
	| "chat-send"
	| "chat-retry"
	| "queued-message"
	| "comment-send"
	| "decision-answer"
	| "build"
	| "investigation-run"
	| "investigation-from-turn"
	| "system"
	| "background";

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
			return true;
		case "system":
		case "background":
			return false;
	}
}
