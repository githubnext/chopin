import { createContext, useContext } from "react";

import type { answerCard, cardDetail, pastDetail } from "./inbox-api";
import type { DecisionInbox } from "./use-decision-inbox";

/** What the inbox page reads from the navigation that keeps its list. */
export type DecisionInboxHost = {
	/** Absent until the list's keeper has loaded. */
	inbox?: DecisionInbox;
	navigate: (destination: string, options?: { replace?: boolean }) => void;
	/** The card routes, which the design audit answers from fixtures. */
	routes?: { answer: typeof answerCard; detail: typeof cardDetail; past?: typeof pastDetail };
};

export const DecisionInboxContext = createContext<DecisionInboxHost | undefined>(undefined);

export function useDecisionInboxHost(): DecisionInboxHost | undefined {
	return useContext(DecisionInboxContext);
}
