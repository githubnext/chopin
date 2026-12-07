import { PLANNER_NAME } from "@chopin/protocol/address";
import type { PlannerSession } from "../harness/session";

/**
 * What an instruction that needs a turn of its own (an automatic follow-up), or one sent while the
 * line of waiting messages is full, is refused with while Chopin works. A person's own message is
 * never refused for this: it waits in line.
 */
export const CANNOT_STEER =
	`${PLANNER_NAME} is working on something else and can't take this now. Ask again once it has finished.`;

/** Beyond this many messages waiting in a Chat's line, another is refused: the line is a backlog. */
export const MAX_QUEUED_MESSAGES = 50;

/** What a message is refused with (`queue-full`) when the line is already as long as it may be. */
export const QUEUE_FULL =
	`${MAX_QUEUED_MESSAGES} messages are already waiting for ${PLANNER_NAME}, `
	+ "so this one wasn't added. Send it again once it has answered some.";

/**
 * The way to the running turn's session for a message given to it. `ready` is the session once it
 * can take one (its first model call has been made), or nothing if the turn ends first. `ended` is
 * set as the turn's end settles what it took: whether it got to its end. A message its machine says
 * it took only after that is settled by it, as the turn's end would have.
 */
export type Steering = {
	turn: string;
	ready: Promise<PlannerSession | undefined>;
	open: (session: PlannerSession) => void;
	end: () => void;
	ended?: { reached: boolean };
};

export function steering(turn: string): Steering {
	let ready = Promise.withResolvers<PlannerSession | undefined>();
	return {
		turn,
		ready: ready.promise,
		open: session => ready.resolve(session),
		end: () => ready.resolve(undefined),
	};
}
