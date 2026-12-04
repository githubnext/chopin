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
import type { StartCode } from "@chopin/protocol/reasons";
import type { PlannerStatus } from "./chat/planner-status";

const POOL_MACHINES =
	"https://github.com/githubnext/chopin/blob/main/docs/self-hosting.md#pool-machines";

/** What a person does where the server's pool has no machine for them. */
export const ADD_TO_POOL = "Ask whoever runs this Chopin server to add runners.";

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
 * Why a session keeps stopping before it connects, in a sentence, by why its start failed
 * (`START_REASONS` in `@chopin/protocol/reasons`): never by the words, which stay in the details.
 * The line the machine printed stays in its log.
 */
const START_WHY: Record<StartCode, string> = {
	"not-found": "A program it needs can't be found on it.",
	"not-allowed": "It isn't allowed to run something it needs.",
	"missing-path": "A file or folder it needs is missing on it.",
	auth: "Its AI provider turned it away.",
	"rate-limited": "Its AI provider's rate limit was reached.",
	quota: "Its AI provider's quota or usage limit was reached.",
	sandbox: "Its machine's sandbox couldn't start it.",
	other: "This session stops each time before it connects.",
	"stopped-silently": "This session stops each time before it connects.",
	"not-connected-yet": "It started but hasn't connected yet.",
	"not-answering": "It hasn't answered yet.",
	"image-outdated": "Its machine runs an older chopin that can't say why it stops.",
	"start-stalled": "It didn't start on 2 machines in a row.",
	"pool-start-paused": "Several sessions in a row failed to start, so Chopin paused new starts.",
};

export function startWhy(code: StartCode | undefined): string {
	// A code a newer server added has no words here yet: it reads as a stop it can't say more of.
	return (code && START_WHY[code]) ?? START_WHY.other;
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
			why: startWhy(status.code),
			steps: [
				{
					text: "Send the message again.",
					hint: "Chopin starts this session on another machine.",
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
			title: "This session's machine is offline",
			why: status.seen
				? `It was last seen at ${status.seen}. Your work is kept.`
				: "Your work is kept until it's back.",
			steps: [{
				text: "Send the message again in a moment.",
				hint: "Chopin moves this session to another machine.",
			}],
			learnMore: POOL_MACHINES,
		};
	}
	if (status.kind === "none") {
		return {
			kind: "none",
			title: "No machine for this session yet",
			why: "Sessions run on this Chopin server's runners.",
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
