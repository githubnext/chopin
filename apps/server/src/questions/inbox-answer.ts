import { answerDecision } from "./service-submit";

import type * as Chat from "../chat/service";
import type { Plan } from "../plan/service";
import type { ChannelStore } from "../storage/port";
import type { InboxAnswerInput, InboxAnswerOutcome } from "./inbox-routes";

/** How long a document an inbox answer opened stays loaded for the work that answer started. */
export const INBOX_WORK_MS = 10 * 60_000;
const WORK_POLL_MS = 1_000;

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
	/** Hands a saved answer to the Planner that left the card open, as a Save in the document does. */
	handOff: (channelId: string, decisionId: string, generation: number) => void;
	/**
	 * Keeps the opened document loaded, as a member in it would; `release` lets it close as an
	 * unused document does.
	 */
	keep: (plan: Plan) => { loaded(): boolean; release(): void };
	/** Whether Chat-driven work (a Chat-raised card's write-up) runs in this deployment. */
	conversationPlan: boolean;
	/** Overrides of `INBOX_WORK_MS` and how often the work is looked at, for tests. */
	timing?: { limitMs: number; pollMs: number };
};

type Work = Pick<Plan, "conversationPlanJobs" | "conversationPlanPendingEffects">;

/**
 * Whether the card still owes work its answer started: a job effect not yet queued, or a job
 * waiting or running. Work this deployment never runs (Chat-driven jobs without conversation
 * analysis) is owed nothing.
 */
export function owesWork(plan: Work, cardId: string, conversationPlan: boolean): boolean {
	let runs = (kind: string) => kind === "decision-followup" || conversationPlan;
	return plan.conversationPlanPendingEffects.some(effect =>
		effect.kind === "job" && effect.intent.target === cardId && runs(effect.intent.kind)
	)
		|| plan.conversationPlanJobs.some(job =>
			job.target === cardId && runs(job.kind)
			&& (job.status === "pending" || job.status === "running")
		);
}

/**
 * Keeps the document loaded while the answered card owes work, at most `limitMs`: closing an
 * unused document stops its jobs, and nobody has it open. Resolves once it lets go.
 */
async function linger(
	plan: Plan,
	cardId: string,
	kept: { loaded(): boolean; release(): void },
	conversationPlan: boolean,
	timing: { limitMs: number; pollMs: number },
): Promise<void> {
	let until = Date.now() + timing.limitMs;
	try {
		while (kept.loaded() && Date.now() < until && owesWork(plan, cardId, conversationPlan)) {
			await Bun.sleep(timing.pollMs);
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
				answers: input.answers,
			},
			{
				onCommitted: intent => {
					deps.remember(opened, intent.trigger, saver);
					deps.wake(opened);
				},
				onPlannerAnswer: (decisionId, generation) => deps.handOff(id, decisionId, generation),
			},
		);
		if (!settled.ok) {
			return settled.code === "state-diverged" ? { ok: false, code: "unknown-decision" } : settled;
		}
		deps.wake(opened);
		void linger(
			opened,
			settled.decisionId,
			deps.keep(opened),
			deps.conversationPlan,
			deps.timing ?? { limitMs: INBOX_WORK_MS, pollMs: WORK_POLL_MS },
		);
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
