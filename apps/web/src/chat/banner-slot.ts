import { offlineBar } from "./connection-phase";
import type { ConnectionView } from "./connection-phase";
import type { SessionStatus, SessionTone } from "../session-status";

/**
 * What the composer's banner slot holds: a refused send, a failed reply, or where the document's
 * session runs, one at a time.
 *
 * The page's connection is never drawn here: the room's socket lost for a while is the offline bar
 * over the transcript. While the offline bar shows, the connection is the cause of anything it cut
 * off, so a refused send, a failed reply or the session's state waits behind it and the composer's
 * other notices give way. Otherwise a refused send comes first, then a failed reply, then the
 * session's state. A refused send or a failed reply quiets the composer's other notices; the
 * session's state stands beside them, as a machine's own state always has. Where the composer is not drawn (an archived or read-only document) there is no
 * slot, and nothing leaves the transcript.
 */
export type BannerSlot = {
	/** The refused send, the failed reply or the session's state, shown above the composer. */
	lead?: "send" | "failure" | "session";
	/** The composer's other notices (research, replies off) give way to the slot's refusal or failure. */
	quietsNotices: boolean;
};

export function bannerSlot(
	view: ConnectionView | undefined,
	send: boolean,
	failure: boolean,
	composer = true,
	session = false,
): BannerSlot {
	if (!composer) return { quietsNotices: false };
	if (view && offlineBar(view)) return { quietsNotices: true };
	let lead: BannerSlot["lead"] = send
		? "send"
		: failure
		? "failure"
		: session
		? "session"
		: undefined;
	return { ...(lead ? { lead } : {}), quietsNotices: lead === "send" || lead === "failure" };
}

/**
 * The tone of what the slot draws, as the light on the composer's edge reads it: the session strip's
 * own, a refused send or a failed reply as a failure, and nothing where the slot is empty.
 */
export function slotTone(
	slot: BannerSlot,
	strip: SessionStatus | undefined,
): SessionTone | undefined {
	if (slot.lead === "session") return strip?.tone;
	return slot.lead ? "danger" : undefined;
}
