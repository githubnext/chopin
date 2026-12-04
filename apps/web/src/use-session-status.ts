import { CONNECTION_GRACE } from "@chopin/editor";
import { useEffect, useState } from "react";

import { sessionStatus } from "./session-status";

import type { SessionState, SessionStatus } from "./session-status";

/**
 * How long a state waits before it is drawn. Starting on a machine and reconnecting to one are what
 * a quick start, a restart or a deploy passes through on its way, so they are drawn only once they
 * have lasted as long as a lost connection does before the page speaks of it. Every other state,
 * and every state clearing, is drawn at once.
 */
export function sessionGrace(state: SessionState): number {
	return state.kind === "starting" || state.kind === "reconnecting" ? CONNECTION_GRACE : 0;
}

/** The status to draw for `state`: the last one drawn, until a state that waits has lasted its grace. */
export function useSettledSessionStatus(state: SessionState): SessionStatus | undefined {
	let status = sessionStatus(state);
	let grace = sessionGrace(state);
	let key = status ? `${status.text}\n${status.next}` : "";
	let [shown, setShown] = useState<SessionStatus | undefined>(grace === 0 ? status : undefined);
	useEffect(() => {
		if (grace === 0) {
			setShown(status);
			return;
		}
		let timer = setTimeout(() => setShown(status), grace);
		return () => clearTimeout(timer);
	}, [key, grace]);
	return grace === 0 ? status : shown;
}
