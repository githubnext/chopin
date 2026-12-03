import { answerDecision } from "./service-submit";

import type * as Chat from "../chat/service";
import type { Saver } from "./answer-turns";
import type { Plan } from "../plan/service";
import type { ChannelStore } from "../storage/port";
import type { InboxAnswerInput, InboxAnswerOutcome } from "./inbox-routes";

/** How long a document an inbox answer opened stays loaded, at most, for the work it started. */
export const INBOX_WORK_MS = 10 * 60_000;
/** How long that work may wait to be claimed before it is taken as unable to run now. */
export const INBOX_CLAIM_MS = 5_000;
/** Documents one process keeps loaded for inbox answers at most; a new one lets the oldest go. */
export const INBOX_HOLDS = 64;
const WORK_POLL_MS = 500;

type Hold = { loaded(): boolean; release(): void };

/** The documents inbox answers keep loaded in this process, oldest first, at most `max`. */
export class InboxHolds {
	#held: Hold[] = [];
	constructor(readonly max = INBOX_HOLDS) {}

	get size(): number {
		return this.#held.length;
	}

	/** Keeps `hold` among the held, letting the oldest go past `max`; answers its release. */
	add(hold: Hold): Hold {
		let released = false;
		let kept: Hold = {
			loaded: () => !released && hold.loaded(),
			release: () => {
				if (released) return;
				released = true;
				this.#held = this.#held.filter(item => item !== kept);
				hold.release();
			},
		};
		this.#held.push(kept);
		while (this.#held.length > this.max) this.#held[0]!.release();
		return kept;
	}
}

export type InboxAnswerDeps = {
	channels: Pick<ChannelStore, "get">;
	/** The document is being archived or deleted now. */
	unavailable: (channelId: string) => boolean;
	/**
	 * Opens the document with no member and no Planner start, under its transition and lock, as
	 * orchestrate's `answer` does (`withImplementationPlan`); throws once it is being deleted.
	 */
	withPlan: <T>(channelId: string, action: (plan: Plan) => Promise<T>) => Promise<T>;
	/**
	 * The answering person's Chat context in the opened document, bound as a member's is, so the
	 * work their answer starts runs with their sign-in, as after a Save in the document.
	 */
	saver: (plan: Plan, input: InboxAnswerInput) => Chat.Room;
	/** Lends the saver's context to the work a saved answer starts (`contexts.remember`). */
	remember: (plan: Plan, trigger: string, context: Chat.Room) => void;
	/** Wakes the document's background work after the answer is committed. */
	wake: (plan: Plan) => void;
	/**
	 * Hands a saved answer to the Planner that left the card open, as a browser's Save in the
	 * document does: naming its saver, whose request the turn carrying it is (see `answerTurns`).
	 */
	handOff: (channelId: string, decisionId: string, generation: number, saver: Saver) => void;
	/**
	 * Whether the document's background work can run now: the hosted agent is on and, where the
	 * Planner runs in an attached client, one is attached. Nothing is held for work that can't.
	 */
	canRun: (plan: Plan) => boolean;
	/**
	 * Keeps the opened document loaded, as a member in it would; `release` lets it close as an
	 * unused document does.
	 */
	keep: (plan: Plan) => Hold;
	/** This process's documents kept loaded for inbox answers. */
	holds: InboxHolds;
	/** Whether Chat-driven work (a Chat-raised card's write-up) runs in this deployment. */
	conversationPlan: boolean;
	/** Overrides of `INBOX_WORK_MS`, `INBOX_CLAIM_MS` and how often the work is looked at. */
	timing?: { limitMs: number; claimMs: number; pollMs: number };
	/** The time those are measured by, and the wait between looks; the real ones by default. */
	clock?: Clock;
};

type Clock = { now(): number; sleep(ms: number): Promise<void> };

const REAL: Clock = { now: () => Date.now(), sleep: ms => Bun.sleep(ms) };

type Work = Pick<Plan, "conversationPlanJobs" | "conversationPlanPendingEffects">;

/**
 * The work the card's answer started that this deployment runs: `running` while a job for it
 * runs, `waiting` while one is queued or its effect not yet queued, else `none`. Chat-driven jobs
 * run only with conversation analysis on.
 */
export function cardWork(
	plan: Work,
	cardId: string,
	conversationPlan: boolean,
): "running" | "waiting" | "none" {
	let runs = (kind: string) => kind === "decision-followup" || conversationPlan;
	let jobs = plan.conversationPlanJobs.filter(job => job.target === cardId && runs(job.kind));
	if (jobs.some(job => job.status === "running")) return "running";
	return jobs.some(job => job.status === "pending")
			|| plan.conversationPlanPendingEffects.some(effect =>
				effect.kind === "job" && effect.intent.target === cardId && runs(effect.intent.kind)
			)
		? "waiting"
		: "none";
}

/**
 * Keeps the document loaded while the answered card's work runs, or waits briefly to be claimed:
 * closing an unused document stops its jobs, and nobody has it open. Work nothing claims within
 * `claimMs` can't run now, so the document is let go, as it is once the work is done, after
 * `limitMs`, or once the document closes for another reason.
 */
async function linger(
	plan: Plan,
	cardId: string,
	kept: Hold,
	conversationPlan: boolean,
	timing: { limitMs: number; claimMs: number; pollMs: number },
	clock: Clock,
): Promise<void> {
	let started = clock.now();
	let claimed = started;
	try {
		while (kept.loaded() && clock.now() - started < timing.limitMs) {
			let work = cardWork(plan, cardId, conversationPlan);
			if (work === "none") return;
			if (work === "running") claimed = clock.now();
			else if (clock.now() - claimed >= timing.claimMs) return;
			await clock.sleep(timing.pollMs);
		}
	} finally {
		kept.release();
	}
}

/**
 * The Decisions inbox's Save, through the server-side answer path orchestrate and MCP use, with a
 * Save's own outcomes: the answer is fenced by the card's revision and by any unsaved draft as
 * `question:submit` is, so a Save in the document and one here never both win; a Planner's card is
 * handed to its Planner; and the passage update or write-up it starts runs with the answering
 * person's sign-in while the document stays loaded for it.
 */
export async function answerFromInbox(
	deps: InboxAnswerDeps,
	input: InboxAnswerInput,
): Promise<InboxAnswerOutcome> {
	let id = input.channelId;
	let unavailable = { ok: false as const, code: "document-unavailable" as const };
	if (deps.unavailable(id)) return unavailable;
	let answered = async (opened: Plan): Promise<InboxAnswerOutcome> => {
		let current = await deps.channels.get(id);
		let parent = current?.parentChannelId
			? await deps.channels.get(current.parentChannelId)
			: undefined;
		if (
			!current || current.archivedAt || deps.unavailable(id)
			|| current.parentChannelId
				&& (!parent || parent.archivedAt || parent.parentChannelId
					|| parent.repositoryId !== current.repositoryId || deps.unavailable(parent.id))
		) return unavailable;
		if (!opened.records.has(input.cardId)) return { ok: false, code: "unknown-decision" };
		let saver = deps.saver(opened, input);
		let settled = await answerDecision(
			opened,
			opened.server,
			id,
			{
				decisionId: input.cardId,
				revision: input.revision,
				resolver: input.resolver,
				by: input.userId,
				answers: input.answers,
			},
			{
				onCommitted: intent => {
					deps.remember(opened, intent.trigger, saver);
					deps.wake(opened);
				},
				// The person's own Save in a browser, as `Questions.submit` names a socket's saver.
				onPlannerAnswer: (decisionId, generation) =>
					deps.handOff(id, decisionId, generation, {
						userId: input.userId,
						handle: input.resolver,
						claimantSessionId: input.sessionId,
					}),
			},
		);
		if (!settled.ok) {
			return settled.code === "state-diverged" ? { ok: false, code: "unknown-decision" } : settled;
		}
		deps.wake(opened);
		if (
			deps.canRun(opened)
			&& cardWork(opened, settled.decisionId, deps.conversationPlan) !== "none"
		) {
			void linger(
				opened,
				settled.decisionId,
				deps.holds.add(deps.keep(opened)),
				deps.conversationPlan,
				deps.timing ?? { limitMs: INBOX_WORK_MS, claimMs: INBOX_CLAIM_MS, pollMs: WORK_POLL_MS },
				deps.clock ?? REAL,
			);
		}
		return {
			ok: true,
			decisionId: settled.decisionId,
			resolver: settled.resolver,
			answers: settled.answers,
			channelRevision: opened.persistence.revision,
		};
	};
	try {
		return await deps.withPlan(id, answered);
	} catch (err) {
		if (deps.unavailable(id) || err instanceof Error && err.message === "document is unavailable") {
			return unavailable;
		}
		throw err;
	}
}
