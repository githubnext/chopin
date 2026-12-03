import { chopinWords } from "@chopin/protocol/agent-failure";

import type { ClassifiedReason, FailureFacts } from "@chopin/protocol/agent-failure";

/**
 * A Planner reply its model's provider failed, as Chopin's own harness adapter tells it: its message is the
 * provider's words, which stay in the server's log, and `facts` tell the failure apart without them: the HTTP
 * status, the provider and model of the Planner's own launch, and when a wait the provider asked for ends.
 */
export class ProviderFailure extends Error {
	constructor(message: string, readonly facts: FailureFacts) {
		super(message);
		this.name = "ProviderFailure";
	}
}

/**
 * A turn Chopin itself would not start or could not finish, in its own words for the people in Chat, which the
 * failure shows as they are: unlike a model's or provider's, they hold nothing but what Chopin wrote.
 */
export class ChopinTurnError extends Error {
	/** Its words as a failure's reason, which they may be: Chopin wrote them. */
	get reason(): ClassifiedReason {
		return chopinWords(this.message);
	}
}
