/**
 * What one's own message waiting in line for the Planner can have done to it from a transcript:
 * new words in place, or out of the line, until its turn starts; and, for a message its machine did
 * not confirm taking, the same words sent again as a new message.
 *
 * A message waits in the line of the Chat it was sent in. A thread's reply also sent to Chat is
 * the thread's, so a change to it from Chat names its thread (`fromThread`), as one made from the
 * thread's own panel does.
 */

import type { Chat as Wire } from "@chopin/protocol";

export type QueuedActions = {
	/** Saves new words for it, keeping its place; rejects with the server's reason. */
	edit: (id: string, text: string, thread?: string) => Promise<void>;
	/** Takes it out of the line and the transcript; rejects with the server's reason. */
	cancel: (id: string, thread?: string) => Promise<void>;
	/** Sends the words of one's own message that may not have been read again, as a new message. */
	sendAgain: (text: string) => void;
};

type Asks = { ask: <T>(kind: string, body: Record<string, unknown>) => Promise<T> };

/**
 * The actions for a transcript whose line is `thread`'s (a thread's panel), or the top-level Chat's
 * (no `thread`), sending through `wire`; `sendAgain` sends as that transcript sends.
 */
export function queuedActions(
	wire: Asks,
	sendAgain: (text: string) => void,
	thread?: string,
): QueuedActions {
	let where = (from?: string) => {
		let named = thread ?? from;
		return named ? { thread: named } : {};
	};
	return {
		edit: async (id, text, from) => {
			await wire.ask<Wire.QueuedEdited>("chat:edit-queued", { message: id, text, ...where(from) });
		},
		cancel: async (id, from) => {
			await wire.ask<Wire.QueuedCancelled>("chat:cancel-queued", { message: id, ...where(from) });
		},
		sendAgain,
	};
}
