/**
 * The reasons a Planner job's failure is kept with when a document opens: a saved job's reason is
 * kept as it is only where it is exactly one Chopin writes, as one saved before Chopin classified a
 * job's failure may hold a model's or provider's words (`classifyIncoming`).
 */

import { GITHUB_LOGIN } from "@chopin/protocol/github-login";
import { PLANNER_NAME } from "@chopin/protocol/address";
import {
	aiAccountUncheckedFor,
	modelsUnreadFor,
	NO_PAYER,
	noAiAccountFor,
	plannerOutdatedFor,
	signedOutFor,
} from "../ai/payer";
import { classifyIncoming, exactly } from "../incoming-reasons";
import * as Jobs from "./jobs";

import type { Job } from "./jobs";

/** RegExp source matching `text` exactly as written. */
function literal(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** What a person's GitHub login can be. */
const HANDLE = GITHUB_LOGIN;

/** Patterns for what `said` writes for any person, by their login. */
function forAnyone(...said: Array<(handle: string) => string>): RegExp[] {
	return said.map(write =>
		new RegExp(`^${literal(write("\u0001")).replaceAll("\u0001", HANDLE)}$`)
	);
}

/** A job's own tool, as `JOB_TOOLS` names it. */
const TOOL = "[a-z_]{1,64}";

/** Every reason Chopin writes on a failed or skipped job, besides the fixed set. */
export const JOB_REASONS: readonly RegExp[] = [
	...exactly(
		// Its turn, as the Chat that runs it ends it.
		"The Planner turn was stopped.",
		"The document closed.",
		"The Planner turn could not be saved.",
		"The Planner is off (AGENT=off).",
		"The Planner job was cancelled.",
		"The Planner queue is full.",
		"A person asked the Planner.",
		"The Planner turn ended.",
		"source-shape",
		// Its tools.
		"Planner tool boundary failure.",
		"Planner tool boundary failure: unrecognized job tool result",
		"Planner tool permission was denied.",
		"Planner tool approval was denied.",
		// The queue of jobs.
		"A newer request replaced it.",
		"interrupted",
		"Invalid Planner job output.",
		"Planner job failed.",
		"Invalid Planner job outcome.",
		"The conversation decision is no longer open.",
		"The decision card is no longer open.",
		"The saved decision has changed.",
		"Only decision follow-ups may defer for availability.",
		"The Planner did not create the decision card. Retry to prepare it.",
		"The document is unavailable.",
		"No signed-in member is available to supply the Planner credential.",
		// A turn Chopin would not start or could not finish (`ChopinTurnError`).
		NO_PAYER,
		`${PLANNER_NAME}'s owner changed while opening. Try again.`,
		`${PLANNER_NAME}'s session changed while opening. Try again.`,
		"Chopin's owner is unavailable",
		"This channel's Copilot owner is unavailable.",
		"The Copilot owner must sign in again or reset this channel's agent.",
		"The Copilot owner no longer has repository write access.",
		"The machine disconnected during the turn.",
		"This launch ended before it started.",
		"Chopin couldn't finish checking this person's AI accounts.",
		"This person has no AI account Chopin can use.",
		// Why its turn was cut off: a restart, or its Planner's session going.
		"A restart interrupted this reply, and it was not run again. Ask again if you still want it.",
		"Chopin's tool approval was denied.",
		"This document was archived.",
		"Stopped because this document is being deleted.",
		`GitHub credentials refreshed, so ${PLANNER_NAME}'s session was restarted. Ask it to continue.`,
		"credential-expired",
		"credential-rotated",
		"released",
		"owner-reset",
		"session-revoked",
		"runtime-stopped",
	),
	new RegExp(
		`^The Planner's ${TOOL} failed twice(?:: (?:another answer to it changed while it was being `
			+ "written|the passage it rewrites was removed or changed|the document changed while it was "
			+ "being written|a build is running))?\\.$",
	),
	new RegExp(`^The Planner ended without calling ${TOOL}\\.$`),
	/^no prompt for [a-z-]{1,32} jobs$/,
	...forAnyone(
		noAiAccountFor,
		modelsUnreadFor,
		aiAccountUncheckedFor,
		plannerOutdatedFor,
		signedOutFor,
		handle =>
			`Chopin restarted during this reply and @${handle}'s machine didn't reconnect, so it `
			+ "stopped here. Ask again if you still want it.",
		handle =>
			`Chopin restarted during this reply and @${handle}'s machine came back without it, so `
			+ "it stopped here. Ask again if you still want it.",
	),
	// Its person isn't signed in now, and where they sign in again: the server's own origin.
	new RegExp(
		`^Chopin restarted during this reply and @${HANDLE} isn't signed in to Chopin now, so it `
			+ "stopped here\\. Once they sign in again(?: at https?://[A-Za-z0-9.:\\[\\]-]+)?, ask again\\.$",
	),
];

/**
 * A document's saved jobs, as `Jobs.restore` reads them, each failed or skipped one's reason kept
 * only where it is exactly one Chopin writes (`JOB_REASONS`, or the fixed set), else told by its
 * kind: a reply's, as a Planner job's failure is.
 */
export function savedJobs(value: unknown): Job[] {
	return Jobs.restore(value).map(job => {
		if (job.reason === undefined) return job;
		let reason = classifyIncoming(job.reason, { from: "jobs", of: "reply", known: JOB_REASONS });
		return reason === job.reason ? job : { ...job, reason };
	});
}
