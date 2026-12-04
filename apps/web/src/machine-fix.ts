/**
 * The machine fix-it steps, as plain decisions: what to do when the document's machine can't be
 * connected to, is offline, or there is none, as the "How to fix" of a refused `@chopin` draws them
 * (`fix-steps.tsx`). Every machine is one of the server's pool, so a person never runs anything on
 * one: they send the message again, or ask whoever runs the server.
 *
 * A short title, one plain sentence of why, then numbered steps of one action each. What the
 * machine reported, word for word, is kept for "Show details", with when it was last tried; how
 * often is never said.
 */

import { PLANNER_HOW_TO_FIX } from "./chat/planner-status";
import type { PlannerStatus } from "./chat/planner-status";

const POOL_MACHINES =
	"https://github.com/githubnext/chopin/blob/main/docs/self-hosting.md#pool-machines";

/** What a person does where the server's pool has no machine for them. */
export const ADD_TO_POOL = "Ask whoever runs this Chopin server to add machines to its pool.";

export type FixStep = {
	/** The one action, in a sentence; it ends with a colon where a command follows. */
	text: string;
	/** A command to run, alone in its block, copied whole. */
	command?: string;
	/** A place in Chopin that does it. */
	link?: { label: string; href: string };
	/** A quiet line under the action, where it needs one. */
	hint?: string;
};

export type MachineFix = {
	kind: "cant-start" | "offline" | "none";
	title: string;
	/** One plain sentence of why. */
	why: string;
	steps: FixStep[];
	/** What the machine reported, word for word, and when it was last tried, under "Show details". */
	details?: string[];
	learnMore: string;
};

/**
 * Why a machine's Planner keeps stopping, in a sentence, from what Chopin was told of it: the kind
 * of failure and how it ended (`startFailureSaid`), which stays in the details. The line the machine
 * printed stays in its log, which `chopin status` names.
 */
export function startWhy(reason: string): string {
	if (/which can't say why/.test(reason)) {
		return "It runs an older chopin that can't say why it stops.";
	}
	if (/hasn't answered yet/.test(reason)) return "It hasn't answered yet.";
	if (reason.startsWith("Its program wasn't found")) {
		return "A program it needs can't be found on it.";
	}
	if (reason.startsWith("It isn't allowed to run its program")) {
		return "It isn't allowed to run something it needs.";
	}
	if (reason.startsWith("A file or folder it needs is missing")) {
		return "A file or folder it needs is missing on it.";
	}
	if (reason.startsWith("Its AI provider")) return "Its AI provider turned it away.";
	return "It stops each time before it connects.";
}

/**
 * The steps for the Planner's status, or nothing where there is nothing to fix: it is attached,
 * connecting, or stepped away and coming back by itself.
 */
export function machineFix(status: PlannerStatus | undefined): MachineFix | undefined {
	if (!status) return undefined;
	if (status.kind === "cant-start") {
		return {
			kind: "cant-start",
			title: status.title,
			why: startWhy(status.reason),
			steps: [
				{
					text: "Send the message again.",
					hint: "Chopin starts it on a fresh machine of the pool.",
				},
				{
					text: "If it keeps stopping, tell whoever runs this Chopin server what the details say.",
				},
			],
			details: [status.reason, status.detail],
			learnMore: PLANNER_HOW_TO_FIX,
		};
	}
	if (status.kind === "disconnected") {
		return {
			kind: "offline",
			title: `${status.where} is offline`,
			why: status.seen
				? `It was last seen at ${status.seen}. Your work is kept.`
				: "Your work is kept until it's back.",
			steps: [{
				text: "Send the message again in a moment.",
				hint: "Chopin moves the work to another machine of the pool.",
			}],
			learnMore: POOL_MACHINES,
		};
	}
	if (status.kind === "none") {
		return {
			kind: "none",
			title: "No machine is connected",
			why: "Replies come from a machine of this Chopin server's pool.",
			steps: [{ text: ADD_TO_POOL }],
			learnMore: POOL_MACHINES,
		};
	}
	return undefined;
}

/**
 * What chopin's row says of a message it could not take, where the machine has something to fix:
 * one sentence, the steps' own title, since How to fix beside it unfolds the rest. The machine's
 * reported line is the steps' details, never the sentence.
 */
export function refusedSentence(fix: MachineFix): string {
	return `${fix.title}, so this message wasn't sent.`;
}
