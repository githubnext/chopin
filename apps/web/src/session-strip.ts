/**
 * What the strip on Chat's composer draws of the document's session, and what Build plan says while
 * it waits for it, as one pure step from what the page last knew and what just happened.
 *
 * The room's word of the session (`room`) is what it draws, except while the room says nothing and
 * no machine holds the Planner, when what asking for it last answered stands in (`shownState`).
 * Starting and reconnecting wait out the connection grace before they are drawn over nothing, and
 * take a drawn status's place at once (`sessionDrawnAtOnce`), so a status whose state has passed
 * never stays on screen. Retry waits for the answer to its own `chat:wake`, and for nothing else:
 * its answer, or the ask failing, releases it.
 */
import { CONNECTION_GRACE } from "@chopin/editor";

import { sessionReason, sessionStatus, shownState } from "./session-status";

import type { SessionAsked, SessionState, SessionStatus } from "./session-status";

/**
 * How long a state waits before it is drawn. Starting on a machine and reconnecting to one are what
 * a quick start, a restart or a deploy passes through on its way, so they are drawn only once they
 * have lasted as long as a lost connection does before the page speaks of it. Every other state,
 * and every state clearing, is drawn at once.
 */
export function sessionGrace(state: SessionState): number {
	return state.kind === "starting" || state.kind === "reconnecting" ? CONNECTION_GRACE : 0;
}

/**
 * Whether `state` is drawn at once: it doesn't wait, or a status is drawn now, whose place it takes
 * so that one whose state has passed never stays on screen. Only a waiting state over nothing waits.
 */
export function sessionDrawnAtOnce(state: SessionState, drawn: SessionStatus | undefined): boolean {
	return sessionGrace(state) === 0 || !!drawn;
}

export type SessionStrip = {
	/** The room's word of the session. */
	room: SessionState;
	/** No machine holds the document's Planner. */
	unheld: boolean;
	/** What asking for the session last answered while no machine held it. */
	asked?: SessionAsked;
	/** What the strip draws. */
	drawn?: SessionStatus;
	/** The words of a starting or reconnecting state waiting out its grace over nothing. */
	pending?: string;
	/** The words of a waiting state whose grace has passed. */
	lasted?: string;
	/** The Retry whose `chat:wake` is under way, which only its own answer ends. */
	asking?: number;
};

export type SessionStripEvent =
	/** The room said where the session stands, and whether a machine holds its Planner. */
	| { kind: "room"; state: SessionState; unheld: boolean }
	/** Retry was pressed: its `chat:wake`, `id`, is under way. */
	| { kind: "retry"; id: number }
	/** Retry `id`'s `chat:wake` answered. */
	| { kind: "answered"; id: number; answer: SessionAsked }
	/** Retry `id`'s `chat:wake` failed before it was answered. */
	| { kind: "retry-failed"; id: number }
	/** A message was refused because no machine will start the session (`no-machine`). */
	| { kind: "refused" }
	/** The grace of the state waiting to be drawn has passed. */
	| { kind: "lasted" }
	/** Another document: nothing of this one's carries over. */
	| { kind: "document" };

export const QUIET_STRIP: SessionStrip = { room: { kind: "idle" }, unheld: false };

/** A status's words, the same for two statuses that draw the same. */
export function statusKey(status: SessionStatus | undefined): string {
	return status
		? [status.tone, status.glyph, status.text, status.next, status.action, status.passing].join(
			"\n",
		)
		: "";
}

function shown(strip: SessionStrip): SessionState {
	return shownState(strip.room, strip.unheld, strip.asked);
}

/** What the strip draws once `strip`'s facts have changed. */
function settle(strip: SessionStrip): SessionStrip {
	let state = shown(strip);
	let status = sessionStatus(state);
	let key = statusKey(status);
	let lasted = strip.lasted === key ? key : undefined;
	let atOnce = sessionDrawnAtOnce(state, strip.drawn) || lasted !== undefined;
	let drawn = !atOnce
		? undefined
		: status && strip.drawn && statusKey(strip.drawn) === key
		? strip.drawn
		: status;
	let { pending: _pending, lasted: _lasted, drawn: _drawn, ...rest } = strip;
	return {
		...rest,
		...(drawn ? { drawn } : {}),
		...(atOnce ? {} : { pending: key }),
		...(lasted !== undefined ? { lasted } : {}),
	};
}

export function sessionStripStep(strip: SessionStrip, event: SessionStripEvent): SessionStrip {
	switch (event.kind) {
		case "room": {
			let { asked, ...rest } = strip;
			return settle({
				...rest,
				room: event.state,
				unheld: event.unheld,
				...(event.unheld && asked ? { asked } : {}),
			});
		}
		case "retry":
			return strip.drawn?.action === "retry" && strip.asking === undefined
				? { ...strip, asking: event.id }
				: strip;
		case "answered": {
			if (event.id !== strip.asking) return strip;
			// Kept whatever the room says now: its word that no machine holds the Planner may follow the
			// answer, and the room's next word that one does clears it.
			let { asking: _asking, ...rest } = strip;
			return settle({ ...rest, asked: event.answer });
		}
		case "retry-failed": {
			if (event.id !== strip.asking) return strip;
			let { asking: _asking, ...rest } = strip;
			return rest;
		}
		case "refused":
			// Kept whatever the room says now, as an answer is: its word that no machine holds the
			// Planner may come after the refusal, and its next word that one does clears it.
			return settle({ ...strip, asked: { asked: false, why: "no-machine" } });
		case "lasted":
			return strip.pending === undefined ? strip : settle({ ...strip, lasted: strip.pending });
		case "document":
			return QUIET_STRIP;
	}
}

export type SessionStripView = {
	/** What the strip draws, or nothing. */
	status?: SessionStatus;
	/** Retry waits for its `chat:wake`. */
	retryDisabled: boolean;
	/** Why Build plan waits for the session, in the strip's own words: nothing while it runs. */
	reason?: string;
	/** How long until the state waiting to be drawn is (`lasted`), while one waits. */
	graceMs?: number;
};

export function sessionStripView(strip: SessionStrip): SessionStripView {
	let state = shown(strip);
	let reason = sessionReason(state);
	return {
		...(strip.drawn ? { status: strip.drawn } : {}),
		retryDisabled: strip.asking !== undefined,
		...(reason ? { reason } : {}),
		...(strip.pending !== undefined ? { graceMs: sessionGrace(state) } : {}),
	};
}
