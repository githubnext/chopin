/**
 * The slice of the connection this package needs.
 *
 * Structural rather than imported so the editor stays free of any particular
 * socket implementation, and so a test can drive it with three functions.
 */

import type { CachedDocument } from "./provider";

export type Unsubscribe = () => void;

export type Transport = {
	on<T>(kind: string, handler: (frame: T) => void): Unsubscribe;
	/**
	 * Send a frame and expect no answer. A string `rid` in `payload` names the frame, so a refusal of
	 * it (`session:error`, which carries the frame's `rid`) can be told from one of another request;
	 * without it the connection names the frame itself.
	 */
	send(kind: string, payload?: Record<string, unknown>): void;
	ask<T>(kind: string, payload?: Record<string, unknown>): Promise<T>;
	/**
	 * Whether a request can be carried right now.
	 *
	 * A connection comes up on its own schedule, and whatever mounted against
	 * it does not. Asking rather than assuming is what stops a document being
	 * opened against a socket that has not finished its handshake — which
	 * fails once and, without this, forever.
	 *
	 * Optional so a test can still drive the transport with three functions.
	 * Absent means "assume it can", which is what a stub wants.
	 */
	readonly connected?: boolean;
	/**
	 * Whether the connection was lost because the server said it is restarting. What is shown
	 * about such a loss waits longer; what acts on the connection reads `connected`.
	 */
	readonly restarting?: boolean;
	/**
	 * Which connection this is: a number that changes each time a new one starts. What was sent on
	 * an earlier one is gone with it, and what is sent on a new one before the document's open has
	 * sent its backlog again would arrive ahead of that backlog. Absent, as in a test, the
	 * connection is taken to be the same one throughout.
	 */
	readonly generation?: number;
	/**
	 * The document's open, if the connection asked it before this provider existed (as the page does
	 * at start): handed out once, and only on the connection that asked it.
	 */
	takeOpen?<T>(): EarlyOpen<T> | undefined;
};

/**
 * An open asked before the provider that applies it existed. The connection holds the frames that
 * arrived after its reply until `done` or `again`, so none of them reaches a document that has not
 * had it. Exactly one of the two is called for each time it is taken.
 */
export type EarlyOpen<T> = {
	reply: Promise<T>;
	/** The reply, when it has arrived already; never a refusal, which `reply` rejects with. */
	arrived?: T;
	/**
	 * The copy kept from an earlier visit whose epoch and state vector the open sent, so the reply is
	 * what that copy lacks. The document starts from this copy and no other.
	 */
	copy?: CachedDocument;
	/** The reply has been applied or given up: nobody takes it again, and what followed it goes on. */
	done(): void;
	/**
	 * The reply is the whole document of an epoch other than the copy's, which the document built
	 * from that copy can't take: the next provider on this connection takes it instead, without a
	 * copy.
	 */
	again(): void;
};

/** Mirrors the client's connection states, for read-only and status chrome. */
export type Connection = "connecting" | "connected" | "reconnecting" | "denied" | "closed";
