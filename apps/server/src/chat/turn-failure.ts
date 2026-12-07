import type { Chat as Wire } from "@chopin/protocol";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import { chopinWords, failureReason } from "@chopin/protocol/agent-failure";
import { ulid } from "@chopin/dialect";
import { textOutput } from "./activity";

import { ChopinTurnError, ProviderFailure } from "../harness/turn-errors";
import { isPlannerDisconnectedError, ReplyUnsavedError } from "../harness/remote/link";
import { isToolBoundaryError, PlannerReplyError, ReplyFailedError } from "./reply-policy";

type Input = {
	error: unknown;
	/** What cut the turn short, as `chat.interruption` held it, read before it is cleared. */
	interruption?: string;
	/** Whether the Planner's link dropped under the reply. */
	suspended: boolean;
	/** The member message that began the turn, if one did. */
	request?: string;
	/** The child document that was open when it was sent. */
	focus?: string;
};

/** What a room is told, in the transcript, when a tool the turn needed was not offered. */
export const TOOL_UNAVAILABLE = chopinWords("The reply stopped: a tool it needed isn't available.");

const TIMED_OUT = /timed?[\s-]?out|ETIMEDOUT|deadline exceeded/i;

/**
 * Why a Planner turn ended, for a client that offers the way back. `detail` says why a reply the
 * model or harness failed did, never in their words: a provider's words can echo the key it was
 * sent, so they stay in the server's log, and `detail` is a reason from Chopin's fixed set
 * (`failureReason`). Chopin's own refusals and notices stay out, so a client writes those in plain
 * words itself.
 */
export function turnFailureOf(input: Input): Wire.TurnFailure {
	let { error, interruption } = input;
	let turn = {
		...input.request !== undefined ? { request: input.request } : {},
		...input.focus !== undefined ? { focus: input.focus } : {},
	};
	if (input.suspended || isPlannerDisconnectedError(error)) return { kind: "dropped", ...turn };
	if (interruption) {
		if (interruption.startsWith("Chopin's tool approval")) return { kind: "refused", ...turn };
		if (interruption.startsWith("Chopin's tool boundary failure")) return { kind: "tool", ...turn };
		return { kind: "error", ...turn };
	}
	if (!(error instanceof Error)) return { kind: "unreachable", ...turn };
	// Both harnesses' own boundary checks name their error so; their words are Chopin's, not the model's.
	if (isToolBoundaryError(error)) return { kind: "tool", ...turn };
	if (error instanceof PlannerReplyError || error instanceof ReplyFailedError) {
		return { kind: "error", ...turn };
	}
	// Chopin's own words for a turn it would not start or could not finish, such as one whose launch
	// is for an account with no AI account Chopin can use (`no-ai-account`).
	if (error instanceof ChopinTurnError) {
		let account = (error as { code?: unknown }).code === "no-ai-account";
		return {
			kind: "error",
			detail: error instanceof ReplyUnsavedError
				? error.reasonFor(input.request !== undefined)
				: error.reason,
			...account ? { code: "no-ai-account" as const } : {},
			...turn,
		};
	}
	let retryAt = error instanceof ProviderFailure ? error.facts.retryAt : undefined;
	if (retryAt === undefined && (error.name === "TimeoutError" || TIMED_OUT.test(error.message))) {
		return { kind: "timed-out", ...turn };
	}
	return {
		kind: "error",
		detail: reasonOf(error),
		...retryAt !== undefined ? { retryAt } : {},
		...turn,
	};
}

/**
 * Why `error` failed a Planner turn or job, as Chopin may store and show it: Chopin's own words where
 * they are its (`ChopinTurnError`), else the kind its words tell, from Chopin's fixed set
 * (`failureReason`). Only Chopin's own adapter tells a provider's failure apart from its words: the
 * HTTP status, the Planner's own model, and when a wait the provider asked for ends
 * (`ProviderFailure`). The words themselves go only to the server's log (`loggedFailure`).
 */
export function reasonOf(error: unknown): ClassifiedReason {
	if (error instanceof ChopinTurnError) return error.reason;
	let facts = error instanceof ProviderFailure ? error.facts : {};
	return failureReason(facts, error instanceof Error ? error.message : String(error), "reply");
}

/** A failed turn's line in the transcript, which says only a reason Chopin may show. */
export type FailureLine = Wire.Entry & { text: ClassifiedReason; turnFailure: Wire.TurnFailure };

/** A failed turn's line in the transcript: it says only `text`, a reason Chopin may show. */
export function failureEntry(
	text: ClassifiedReason,
	turnFailure: Wire.TurnFailure,
	ts: number,
	id = ulid(),
): FailureLine {
	return { id, author: { kind: "system" }, text, turnFailure, ts };
}

/**
 * What the transcript's line for a failed turn says, never a model's or provider's words: the reason
 * `turnFailureOf` gave, else Chopin's own words for what ended it (the `interruption`, or a reply it
 * could not check), else the plain line for its kind.
 */
export function failureText(
	failure: Wire.TurnFailure,
	error: Error,
	interruption?: ClassifiedReason,
): ClassifiedReason {
	if (failure.detail) return failure.detail;
	if (interruption) return interruption;
	if (error instanceof PlannerReplyError || error instanceof ReplyFailedError) {
		return chopinWords(error.message);
	}
	return chopinWords(
		failure.kind === "timed-out" ? "The reply took too long." : "The reply failed.",
	);
}

/**
 * A failed turn's error as the server's own log keeps it: its words and where it was thrown, with
 * credentials masked as a tool's output is in Chat (`textOutput`).
 */
export function loggedFailure(error: unknown): string {
	return textOutput(
		error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error),
	);
}
