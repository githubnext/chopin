/**
 * A Decision card answered from the inbox. The card's controller speaks the document socket's
 * question messages; this answers them in the browser and sends only the finished answer, through
 * the inbox's answer route, at the revision the card was read at. Nothing here joins the
 * document's shared draft or its presence.
 */

import { apply, derive, read, restore } from "@chopin/question";

import type {
	DecisionInboxAnswer,
	DecisionInboxAnswered,
	DecisionInboxDetail,
	DecisionInboxRefusal,
} from "@chopin/protocol/decision-inbox";
import type { Definition, Model } from "@chopin/question";
import type { Transport } from "@chopin/question/react";

type Handler = (event: never) => void;

export type InboxSave = (
	answer: DecisionInboxAnswer,
) => Promise<DecisionInboxAnswered | DecisionInboxRefusal>;

/** What the card says when the server refuses an answer it cannot simply take again. */
export function refusalMessage(refusal: DecisionInboxRefusal): string | undefined {
	switch (refusal.code) {
		case "stale":
			return "This decision changed while you answered. Check your answer and save again.";
		case "draft-in-progress":
			return "Someone is answering this in its document. Finish it there with them.";
		case "paused":
			return "This decision is paused in its document. Open it there to answer.";
		case "implementation-active":
			return "This document is being built. Answer once the build finishes.";
		case "document-unavailable":
			return "Its document was archived or deleted.";
		case "invalid-answer":
			return refusal.message;
		case "already-settled":
		case "unknown-decision":
			return undefined;
	}
}

/** The answer route's shape: per question, the chosen options or the written text. */
export function inboxAnswers(
	definition: Definition,
	model: Model,
	suggestedOptionId?: string,
): { ok: true; answers: DecisionInboxAnswer["answers"] } | { ok: false; message: string } {
	let drafts = read(model, definition);
	let first = definition.questions[0];
	if (suggestedOptionId && first && drafts[first.id]) {
		drafts = { ...drafts, [first.id]: { ...drafts[first.id]!, choice: suggestedOptionId } };
	}
	let outcome = derive(definition, drafts);
	if (!outcome.ok) return { ok: false, message: outcome.message };
	let answers: DecisionInboxAnswer["answers"] = {};
	definition.questions.forEach((question, index) => {
		let answer = outcome.answers[index]!;
		answers[question.id] = answer.custom !== undefined
			? { text: answer.custom }
			: { optionIds: answer.optionIds ?? [] };
	});
	return { ok: true, answers };
}

export class InboxTransport implements Transport {
	readonly id: string;
	#definition: Definition;
	#model: Model;
	#revision: number;
	#closed = false;
	#handlers = new Map<string, Set<Handler>>();
	#save: InboxSave;
	#onSettled: (result: DecisionInboxAnswered | DecisionInboxRefusal | undefined) => void;
	#onSending: () => void;

	/**
	 * `onSending` is told as an answer leaves and `onSettled` as it is answered, with undefined when
	 * it never reached the server.
	 */
	constructor(
		detail: Pick<DecisionInboxDetail, "card" | "definition" | "model">,
		save: InboxSave,
		onSettled: (result: DecisionInboxAnswered | DecisionInboxRefusal | undefined) => void,
		onSending: () => void = () => {},
	) {
		this.id = detail.card.id;
		this.#definition = detail.definition;
		this.#model = restore(detail.model, detail.definition);
		this.#revision = detail.card.revision;
		this.#save = save;
		this.#onSettled = onSettled;
		this.#onSending = onSending;
	}

	/**
	 * The card was read again. Its answer revision moves on and what this person chose stays; a
	 * changed definition, such as an option added in the document, starts their answer afresh.
	 */
	refresh(detail: Pick<DecisionInboxDetail, "card" | "definition" | "model">): void {
		this.#revision = detail.card.revision;
		if (JSON.stringify(detail.definition) === JSON.stringify(this.#definition)) return;
		this.#definition = detail.definition;
		this.#model = restore(detail.model, detail.definition);
		this.#emit("question:changed", { id: this.id, definition: detail.definition });
	}

	/** The card is no longer open: answered here or elsewhere. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#emit("question:resolved", { id: this.id });
	}

	ask<K extends string>(kind: K, payload: Record<string, unknown>): Promise<never> {
		return this.#answer(kind, payload) as Promise<never>;
	}

	// The inbox reports no focus and joins no draft, so presence goes nowhere.
	send(): void {}

	on(kind: string, handler: Handler): () => void {
		let handlers = this.#handlers.get(kind) ?? new Set();
		handlers.add(handler);
		this.#handlers.set(kind, handlers);
		return () => handlers.delete(handler);
	}

	#emit(kind: string, event: Record<string, unknown>): void {
		for (let handler of Array.from(this.#handlers.get(kind) ?? [])) handler(event as never);
	}

	async #answer(kind: string, payload: Record<string, unknown>): Promise<unknown> {
		switch (kind) {
			case "question:open":
				return this.#closed ? { open: false } : {
					open: true,
					definition: this.#definition,
					model: Array.from(this.#model.toBinary()),
					revision: this.#revision,
					presence: [],
				};
			case "question:edit": {
				if (this.#closed) return { open: false };
				let applied = apply(this.#model, this.#definition, payload.patch as number[]);
				if (!applied.ok) return { open: true, accepted: false, message: applied.message };
				this.#model = applied.model;
				return { open: true, accepted: true, revision: this.#revision };
			}
			case "question:submit":
				return this.#submit(payload.suggestedOptionId as string | undefined);
			default:
				// Discarding, adding options and reopening belong to the document.
				return { ok: false, message: "Open the document to do this." };
		}
	}

	async #submit(suggestedOptionId: string | undefined): Promise<unknown> {
		if (this.#closed) return { ok: false, reason: "resolved" };
		let answers = inboxAnswers(this.#definition, this.#model, suggestedOptionId);
		if (!answers.ok) return { ok: false, message: answers.message };
		if (typeof navigator !== "undefined" && navigator.onLine === false) {
			throw new Error("not connected");
		}
		this.#onSending();
		let result: DecisionInboxAnswered | DecisionInboxRefusal;
		try {
			result = await this.#save({ revision: this.#revision, answers: answers.answers });
		} catch (error) {
			this.#onSettled(undefined);
			throw error;
		}
		this.#onSettled(result);
		if (result.ok) {
			// The controller holds its Save until the card is closed, as the server's word does there.
			queueMicrotask(() => this.close());
			return { ok: true };
		}
		if (result.code === "stale" || result.code === "draft-in-progress") {
			this.#revision = result.currentRevision;
		}
		let message = refusalMessage(result);
		return message === undefined ? { ok: false, reason: "resolved" } : { ok: false, message };
	}
}
