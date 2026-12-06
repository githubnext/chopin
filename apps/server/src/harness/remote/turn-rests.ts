/**
 * Which login a document's Planner's turns run on, as each starts (`restTurn`), and whether the turn
 * a rest was written for still runs (`plannerWorkRunning`): what keeps a login a browser signed out
 * of only as long as the turn that was running on it (`Sessions.rest`, `Sessions.sweep`).
 */

import { payerWork, plannerWork, workDocument } from "../../auth/session";
import { signedOutOfNewWork } from "./machine-planners";

import type { Sessions } from "../../auth/session";
import type { LoginRest, RestTurn } from "../../storage/model";
import type { PlannerAttachments } from "./attachments";
import type { TurnStart } from "./link";

/**
 * Before a turn of a document's attached Planner starts: it rests on the login it runs on, one a
 * browser still reaches, in one write a sign-out of that login waits on (`Sessions.rest`), which
 * also lets go of every rest of its agent session's earlier turns. A paired machine's Planner runs
 * on whichever live sign-in its person has; any other on the login it attached through. Why it
 * doesn't start, where its person has none, as they signed out: they sign in again at `origin` to
 * start new work.
 */
export async function restTurn(
	attachments: Pick<PlannerAttachments, "owner"> | undefined,
	sessions: Pick<Sessions, "forUser" | "rest">,
	origin: string,
	channelId: string,
	start: Pick<TurnStart, "session" | "turn" | "payer" | "launch">,
): Promise<string | undefined> {
	let owner = attachments?.owner(channelId);
	if (!owner) return undefined;
	let work = plannerWork(channelId);
	let turn: RestTurn = {
		session: start.session,
		turn: start.turn,
		...(start.launch === undefined ? {} : { launch: start.launch }),
	};
	let rested = false;
	// A sign-out may take the live sign-in between finding it and resting on it: one more look.
	for (let tries = 0; tries < 2 && !rested; tries++) {
		let login = owner.machineId === undefined
			? owner.ownerSessionId
			: (await sessions.forUser(owner.userId))?.session.id;
		rested = !!login && await sessions.rest(login, work, turn);
		if (owner.machineId === undefined) break;
	}
	if (!rested) return signedOutOfNewWork(owner.login, origin);
	// The person who caused it, whose GitHub sign-in may pay for its model calls, rests on theirs too,
	// where they have one: a turn whose payer has none runs on their other accounts, or is refused
	// for that, as before.
	if (start.payer !== undefined && start.payer !== owner.userId) {
		let paying = await sessions.forUser(start.payer);
		if (paying) await sessions.rest(paying.session.id, payerWork(channelId), turn);
	}
	return undefined;
}

/**
 * Whether the turn a rest on a login was written for still runs: that very turn of its agent session
 * is starting, running, asking or has files not known saved, on its document's link
 * (`PlannerAttachments.working`) or on its pool runner (`unsaved`). An earlier or later turn of the
 * same document, or of the same session, isn't it. Anything else resting on a login is taken as
 * running, so it is never removed unseen.
 */
export function plannerWorkRunning(
	attachments: Pick<PlannerAttachments, "working"> | undefined,
	unsaved: (channelId: string, turn: RestTurn) => boolean,
	rest: LoginRest,
): boolean {
	let channelId = workDocument(rest.work);
	if (channelId === undefined) return true;
	return !!attachments?.working(channelId, rest.turn) || unsaved(channelId, rest.turn);
}
