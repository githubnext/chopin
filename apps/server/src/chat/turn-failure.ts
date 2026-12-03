import type { Chat as Wire } from "@chopin/protocol";
import { failureReason } from "@chopin/protocol/agent-failure";
import { textOutput } from "./activity";

import { ChopinTurnError, ProviderFailure } from "../harness/turn-errors";
import { isPlannerDisconnectedError } from "../harness/remote/link";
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
export const TOOL_UNAVAILABLE = "The reply stopped: a tool it needed isn't available.";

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
			detail: error.message,
			...account ? { code: "no-ai-account" as const } : {},
			...turn,
		};
	}
	// Only Chopin's own adapter tells a provider's failure apart from its words: the HTTP status, the
	// Planner's own model, and when a wait the provider asked for ends, which a client says on the
	// reader's clock. Any other failure is told by its words' kind alone.
	let facts = error instanceof ProviderFailure ? error.facts : {};
	let retryAt = facts.retryAt;
	if (retryAt === undefined && (error.name === "TimeoutError" || TIMED_OUT.test(error.message))) {
		return { kind: "timed-out", ...turn };
	}
	return {
		kind: "error",
		detail: failureReason(facts, error.message, "reply"),
		...retryAt !== undefined ? { retryAt } : {},
		...turn,
	};
}

/**
 * What the transcript's line for a failed turn says, never a model's or provider's words: the reason
 * `turnFailureOf` gave, else Chopin's own words for what ended it (the `interruption`, or a reply it
 * could not check), else the plain line for its kind.
 */
export function failureText(
	failure: Wire.TurnFailure,
	error: Error,
	interruption?: string,
): string {
	if (failure.detail) return failure.detail;
	if (interruption) return interruption;
	if (error instanceof PlannerReplyError || error instanceof ReplyFailedError) return error.message;
	return failure.kind === "timed-out" ? "The reply took too long." : "The reply failed.";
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
