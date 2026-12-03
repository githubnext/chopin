import type { Chat as Wire } from "@chopin/protocol";
import { withoutRetryLimit } from "@chopin/protocol/provider-wait";
import { textOutput } from "./activity";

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
 * Why a Planner turn ended, for a client that offers the way back. `detail` is the failure's own
 * words only where they came from the model or harness: Chopin's own refusals and notices stay
 * out, so a client writes those in plain words itself.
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
	// The session was not started: the account its launch is for has no AI account Chopin can use.
	if ((error as { code?: unknown }).code === "no-ai-account") {
		return { kind: "error", detail: error.message, code: "no-ai-account", ...turn };
	}
	// The model's provider asked to wait longer than a turn waits: its words, without what Atomic says
	// of its own retry limit, and when the wait ends, which a client says on the reader's clock.
	let retryAt = (error as { retryAt?: unknown }).retryAt;
	if (typeof retryAt === "number" && Number.isFinite(retryAt)) {
		let detail = failureWords(withoutRetryLimit(error.message));
		return { kind: "error", ...detail ? { detail } : {}, retryAt, ...turn };
	}
	if (error.name === "TimeoutError" || TIMED_OUT.test(error.message)) {
		return { kind: "timed-out", ...turn };
	}
	let detail = failureWords(error.message);
	return { kind: "error", ...detail ? { detail } : {}, ...turn };
}

/** The longest a failure's words are shown and kept. */
const WORDS_MAX = 500;

/**
 * A model's or harness's words for a failure as people read them: any credential they echo masked
 * (a provider's error can hold the key it was sent), their first line that says anything, cut short.
 */
export function failureWords(text: string): string | undefined {
	let line = textOutput(text).split(/\r?\n/).map(part => part.trim()).find(Boolean);
	if (!line) return undefined;
	return line.length > WORDS_MAX ? `${line.slice(0, WORDS_MAX - 1)}…` : line;
}

/**
 * What the transcript's line for a failed turn says: the failure's own words as people read them
 * (`failureWords`), without Atomic's about its retry limit where the provider asked for a wait.
 */
export function failureText(failure: Wire.TurnFailure, error: Error): string {
	return failure.detail ?? failureWords(error.message) ?? "The reply failed.";
}
