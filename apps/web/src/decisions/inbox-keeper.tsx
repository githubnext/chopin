import { useEffect } from "react";

import { useDecisionInbox } from "./use-decision-inbox";

import type { DecisionInbox } from "./use-decision-inbox";

/**
 * Keeps the Decisions inbox's list for the navigation, loaded after the page's first paint as the
 * sidebar's counts are, and hands each new state up.
 */
export default function DecisionInboxKeeper(
	{ onInbox }: { onInbox: (inbox: DecisionInbox) => void },
) {
	let inbox = useDecisionInbox(true);
	useEffect(() => onInbox(inbox), [inbox, onInbox]);
	return null;
}
