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

/**
 * The owner binding a session was to open with failed its recheck as the open began: the owner or
 * its credential changed meanwhile, which the caller may meet by opening again with a fresh binding.
 */
export class OwnerRecheckFailed extends Error {
	constructor() {
		super("Planner owner unavailable");
		this.name = "OwnerRecheckFailed";
	}
}

/**
 * A person's message for the running turn that never reached it: the turn had ended, on this server
 * or on the machine, before it took the message (`steer-unsent`). Unlike any other failure to give
 * it, the message may start as a turn of its own without being read twice.
 */
export class SteerUnsent extends Error {
	constructor(message = "The turn has ended.") {
		super(message);
		this.name = "SteerUnsent";
	}
}
