import type { Session } from "@chopin/protocol";
import type { AgainReason } from "@chopin/protocol/reasons";

/**
 * What the room is told of a document's Planner: who holds it, or, when nobody does, whose machine
 * has been asked to start it (`starting`) and which machine that is, with the launch it waits on once
 * an earlier one has exited before attaching, and why its backend keeps failing once it has more
 * than once in a row; or its place in line there while a cap holds its person back. And why it is
 * starting again, where it is.
 */
export function plannerAttachment(
	held: Session.PlannerAttachment,
	starting:
		| {
			login: string;
			machineId?: string;
			attempt?: number;
			failure?: Session.PlannerStartFailure;
			waiting?: number;
			pool?: true;
			again?: AgainReason;
		}
		| undefined,
): Session.PlannerAttachment {
	if (held.state !== "none" || !starting) return held;
	return {
		state: "starting",
		login: starting.login,
		...(starting.machineId === undefined ? {} : { machine: starting.machineId }),
		...(starting.attempt === undefined ? {} : { attempt: starting.attempt }),
		...(starting.failure ? { failure: starting.failure } : {}),
		...(starting.waiting === undefined ? {} : { waiting: starting.waiting }),
		...(starting.pool ? { pool: true as const } : {}),
		...(starting.again ? { again: starting.again } : {}),
	};
}
