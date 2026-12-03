import { useEffect, useMemo } from "react";

import { pastCards } from "./inbox-model";
import { useDecisionHistory } from "./use-decision-history";
import { useDecisionInbox } from "./use-decision-inbox";

import type { DecisionHistory } from "./use-decision-history";
import type { DecisionInbox } from "./use-decision-inbox";

/**
 * Keeps the Decisions inbox's list for the navigation, loaded after the page's first paint as the
 * sidebar's counts are, and the past decisions under it, every one or those its search finds, and
 * hands each new state up.
 */
export default function DecisionInboxKeeper(
	{ onHistory, onInbox, query, shown }: {
		onHistory: (history: DecisionHistory) => void;
		onInbox: (inbox: DecisionInbox) => void;
		/** The list's search as typed. */
		query: string;
		/** The list is shown, so its past decisions are read. */
		shown: boolean;
	},
) {
	let inbox = useDecisionInbox(true);
	useEffect(() => onInbox(inbox), [inbox, onInbox]);
	// Each change the open list reads is read here too: an answered card moves on to past ones.
	let found = useDecisionHistory(query, shown, inbox.reads);
	// A decision reopened since the search read it is in the open list, not among past ones.
	let history = useMemo(() => ({ ...found, cards: pastCards(found.cards, inbox.cards) }), [
		found,
		inbox.cards,
	]);
	useEffect(() => onHistory(history), [history, onHistory]);
	return null;
}
