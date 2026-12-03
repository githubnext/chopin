/**
 * Why a run's agent or a Planner's reply failed its turn, in words of Chopin's own from a fixed set: what reaches
 * Chopin and the people in its Chat. A provider's own words for a failure can echo the key it was sent, a URL's
 * credentials or anything else, and no redaction can know every shape a credential takes, so they stay where the
 * turn ran (a machine's terminal and its run's journal, or the server's own log), and Chat hears only which kind of
 * failure it was, its HTTP status, and the provider and model, as Sentry sends no request bodies by default.
 */

declare const CLASSIFIED: unique symbol;

/**
 * A failure's reason as Chopin stores, broadcasts and shows it: a kind from the fixed set below
 * (`failureReason`), or Chopin's own words (`chopinWords`), never a model's, provider's or agent's.
 * Every field that carries a failure's reason to people takes this type, so raw words can't reach
 * one without one of those two.
 */
export type ClassifiedReason = string & { readonly [CLASSIFIED]: true };

/**
 * `text` as a failure's reason, for words Chopin itself wrote: its own refusals, notices and
 * interruptions, a connector's report (Chopin's own words, its reason from `failureReason`), and
 * what was stored as one. Never a model's, provider's or agent's words; those go through
 * `failureReason`.
 */
export function chopinWords(text: string): ClassifiedReason {
	return text as ClassifiedReason;
}

/** The kinds of failure Chopin is told about. */
export type FailureKind =
	| "rate-limited"
	| "quota"
	| "auth"
	| "unavailable"
	| "too-large"
	| "output-limit"
	| "refused"
	| "other";

/** What Chopin is told for each kind of a run's failure. */
const RUN: Record<FailureKind, string> = {
	"rate-limited": "Its AI provider's rate limit was reached",
	quota: "Its AI provider's quota or usage limit was reached",
	auth: "Its AI provider refused the sign-in or key it was given",
	unavailable: "Its AI provider was unavailable or overloaded",
	"too-large": "Its request was too large for the model",
	"output-limit": "Its agent's model reached the most it may write in one reply",
	refused: "Its agent's model refused to go on",
	other: "Its agent's turn failed for another reason",
};

/** And of a Planner reply's, which Chat tells under "Couldn't finish the reply." */
const REPLY: Record<FailureKind, string> = {
	"rate-limited": "The AI provider's rate limit was reached",
	quota: "The AI provider's quota or usage limit was reached",
	auth: "The AI provider refused the sign-in or key it was given",
	unavailable: "The AI provider was unavailable or overloaded",
	"too-large": "The request was too large for the model",
	"output-limit": "The model reached the most it may write in one reply",
	refused: "The model refused to go on",
	other: "The model or its provider failed for another reason",
};

/** What an agent told of its failed turn besides its words: atomic-acp's JSON-RPC error data. */
export type FailureFacts = {
	/** A kind the agent's own answer settles, such as a stop reason. */
	kind?: FailureKind;
	/** When the wait its model's provider asked for ends, in milliseconds since the epoch. */
	retryAt?: number;
	status?: number;
	provider?: string;
	model?: string;
};

/** `status` where it is one an HTTP answer can have. */
function httpStatus(status: number | undefined): number | undefined {
	return status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
		? status
		: undefined;
}

/** A provider or model name, never free text. */
const NAME = /^[\w.:@/-]{1,100}$/;

/** The words that tell each kind apart, read only where the agent gave no status that does. */
const WORDS: Array<[FailureKind, RegExp]> = [
	["quota", /quota|usage limit|insufficient_quota|billing|credit balance|out of credits/i],
	["rate-limited", /rate.?limit|too many requests|\b429\b/i],
	[
		"auth",
		/unauthori[sz]ed|\b40[13]\b|(?:invalid|incorrect|bad)[\s_-]*(?:api[\s_-]*)?key|authenticat|forbidden|permission denied|sign[\s-]?in|log[\s-]?in|credential/i,
	],
	[
		"too-large",
		/context[\s_-]*(?:length|window)|too many tokens|too large|too long|maximum context|\b413\b/i,
	],
	[
		"unavailable",
		/overloaded|unavailable|bad gateway|gateway time|timed?[\s-]?out|\b5\d\d\b|connection (?:error|reset|refused)|ECONN|fetch failed|network/i,
	],
];

/**
 * The kind of a failure: the agent's own, then its HTTP status, then a provider's wait without a status, and only
 * then the words of `text`, which stay on the machine; with none of these, `other`.
 */
export function turnFailureKind(facts: FailureFacts, text: string): FailureKind {
	if (facts.kind) return facts.kind;
	let status = httpStatus(facts.status);
	let quota = WORDS[0]![1].test(text);
	if (status === 429) return quota ? "quota" : "rate-limited";
	if (status === 402) return "quota";
	if (status === 401 || status === 403) return quota ? "quota" : "auth";
	if (status === 413) return "too-large";
	if (status !== undefined && (status === 408 || status >= 500)) return "unavailable";
	if (status === undefined && facts.retryAt !== undefined) return quota ? "quota" : "rate-limited";
	return WORDS.find(([, words]) => words.test(text))?.[0] ?? "other";
}

/**
 * What Chopin is told of a failed turn: its kind in Chopin's words, with its HTTP status and the provider and model
 * where they are known, as "Its AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna)." for a run, or
 * "The AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna)." for a Planner's `reply`.
 */
export function failureReason(
	facts: FailureFacts,
	text: string,
	of: "run" | "reply" = "run",
): ClassifiedReason {
	let provider = facts.provider && NAME.test(facts.provider) ? facts.provider : undefined;
	let model = facts.model && NAME.test(facts.model) ? facts.model : undefined;
	let named = provider && model
		? model.startsWith(`${provider}/`) ? model : `${provider}/${model}`
		: provider ?? model;
	let detail = [
		httpStatus(facts.status) === undefined ? undefined : `HTTP ${facts.status}`,
		named,
	].filter(Boolean);
	let said = of === "run" ? RUN : REPLY;
	return chopinWords(
		`${said[turnFailureKind(facts, text)]}${detail.length ? ` (${detail.join(", ")})` : ""}.`,
	);
}
