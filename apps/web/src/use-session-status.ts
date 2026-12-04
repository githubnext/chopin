import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";

import { QUIET_STRIP, sessionStripStep, sessionStripView } from "./session-strip";

import type { SessionAsked, SessionState } from "./session-status";
import type { SessionStripView } from "./session-strip";

/**
 * The strip on Chat's composer and Build plan's wait, for the document's session: `state` is the
 * room's word of it, `unheld` that no machine holds its Planner, and `wake` asks for it again
 * (`chat:wake`). `retry` is Retry's press; `refused` tells it a message was refused for want of a
 * machine.
 */
export function useSessionStrip(
	{ state, unheld, document, wake }: {
		state: SessionState;
		unheld: boolean;
		document: string;
		wake?: () => Promise<SessionAsked>;
	},
): SessionStripView & { retry?: () => void; refused: () => void } {
	let [strip, step] = useReducer(sessionStripStep, QUIET_STRIP);
	// Before the page paints, so no frame shows another document's strip or a state that has passed.
	useLayoutEffect(() => step({ kind: "document" }), [document]);
	let key = JSON.stringify(state);
	useLayoutEffect(() => step({ kind: "room", state, unheld }), [key, unheld, document]);
	let view = sessionStripView(strip);
	useEffect(() => {
		if (view.graceMs === undefined) return;
		let timer = setTimeout(() => step({ kind: "lasted" }), view.graceMs);
		return () => clearTimeout(timer);
	}, [strip.pending, view.graceMs]);
	let asks = useRef(0);
	let retry = useCallback(() => {
		if (!wake) return;
		let id = ++asks.current;
		step({ kind: "retry", id });
		wake().then(
			answer => step({ kind: "answered", id, answer }),
			() => step({ kind: "retry-failed", id }),
		);
	}, [wake]);
	let refused = useCallback(() => step({ kind: "refused" }), []);
	return { ...view, ...(wake ? { retry } : {}), refused };
}
