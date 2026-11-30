import { answerDecision } from "./service-submit";

import type { Plan } from "../plan/service";
import type { ChannelStore } from "../storage/port";
import type { InboxAnswerInput, InboxAnswerOutcome } from "./inbox-routes";

export type InboxAnswerDeps = {
	channels: Pick<ChannelStore, "get">;
	/** The document is being archived or deleted now. */
	unavailable: (channelId: string) => boolean;
	/**
	 * Opens the document with no member and no Planner start, under its transition and lock, as
	 * orchestrate's `answer` does (`withImplementationPlan`); throws once it is being deleted.
	 */
	withPlan: <T>(channelId: string, action: (plan: Plan) => Promise<T>) => Promise<T>;
	/** Wakes the document's background work after the answer is committed. */
	wake: (plan: Plan) => void;
	/** Hands a saved answer to the Planner that left the card open, as a Save in the document does. */
	handOff: (channelId: string, decisionId: string, generation: number) => void;
};

/**
 * The Decisions inbox's Save, through the server-side answer path orchestrate and MCP use: the
 * answer is fenced by the card's revision and by any unsaved draft as `question:submit` is, so a
 * Save in the document and one here never both win.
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
				onCommitted: () => deps.wake(opened),
				onPlannerAnswer: (decisionId, generation) => deps.handOff(id, decisionId, generation),
			},
		);
		if (!settled.ok) {
			return settled.code === "state-diverged" ? { ok: false, code: "unknown-decision" } : settled;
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
