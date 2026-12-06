/**
 * Why a run's agent or a Planner's reply failed its turn, in words of Chopin's own from a fixed set: what reaches
 * Chopin and the people in its Chat. A provider's own words for a failure can echo the key it was sent, a URL's
 * credentials or anything else, and no redaction can know every shape a credential takes, so they stay where the
 * turn ran (a machine's terminal and its run's journal, or the server's own log), and Chat hears only which kind of
 * failure it was, its HTTP status, and the provider and model, as Sentry sends no request bodies by default.
 */

import { AI_ACCOUNT_UNCHECKED_RUN, AI_PROVIDERS, NO_AI_ACCOUNT_RUN } from "./ai-credentials";
import { RUN_REASONS } from "./reasons";

declare const CLASSIFIED: unique symbol;

/**
 * A failure's reason as Chopin stores, broadcasts and shows it: a kind from the fixed set below
 * (`failureReason`), or Chopin's own words (`chopinWords`), never a model's, provider's or agent's.
 * Every field that carries a failure's reason to people takes this type, so raw words can't reach
 * one without one of those two.
 */
export type ClassifiedReason = string & { readonly [CLASSIFIED]: true };

/**
 * `text` as a failure's reason, for words Chopin's own code writes here: its refusals, notices and
 * interruptions. Never words that arrived from outside (a connector's report, a model's, provider's
 * or agent's words) nor a saved row, which are told by their kind unless they are exactly a reason
 * Chopin writes (`isFixedReason`, `isConnectorReason`).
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

/** A token's prefix: no part of a name Chopin writes starts as one does. */
const TOKEN = /^(?:sk|gh[pousr]|github_pat|xox[a-z])[-_]/i;

/** Whether no part of `slot` (between `.`, `/`, `:` and `@`) starts as a token does. */
function untokened(slot: string): boolean {
	return !slot.split(/[./:@]/).some(part => TOKEN.test(part));
}

/**
 * Whether `value` is a provider's or model's name as Chopin may write one (`llama3:8b`,
 * `vertex/claude@20241022`): letters, digits and `_ . : @ / -`, never user info (`user:pass@host`)
 * or a URL (`://`), and no part of it starting as a token does. The same rule writes a name
 * (`failureReason`) and reads one back (`isFixedReason`).
 */
export function isName(value: string): boolean {
	return /^[\w.:@/-]{1,100}$/.test(value) && !value.includes("://") && !/:[^@]*@/.test(value)
		&& untokened(value);
}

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
	let provider = facts.provider && isName(facts.provider) ? facts.provider : undefined;
	let model = facts.model && isName(facts.model) ? facts.model : undefined;
	let joined = provider && model
		? model.startsWith(`${provider}/`) ? model : `${provider}/${model}`
		: provider ?? model;
	let named = joined && isName(joined) ? joined : undefined;
	let detail = [
		httpStatus(facts.status) === undefined ? undefined : `HTTP ${facts.status}`,
		named,
	].filter(Boolean);
	let said = of === "run" ? RUN : REPLY;
	return chopinWords(
		`${said[turnFailureKind(facts, text)]}${detail.length ? ` (${detail.join(", ")})` : ""}.`,
	);
}

/** RegExp source matching `text` exactly as written. */
function literal(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FIXED = new RegExp(
	`^(?:${[...Object.values(RUN), ...Object.values(REPLY)].map(literal).join("|")})`
		+ String.raw`(?: \(([^()]{1,120})\))?\.$`,
);
/** When to try again, as a machine says it to a Chopin that takes no `retryAt`. */
const AGAIN = / Try again at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.$/;

/** ` Try again at <ISO time>.`, as a reason sent where no `retryAt` can go says when. */
export function tryAgainAt(retryAt: number): string {
	return ` Try again at ${new Date(retryAt).toISOString()}.`;
}

/** Whether `at` is a time exactly as `toISOString` writes it. */
function isoTime(at: string): boolean {
	let time = new Date(at);
	return !Number.isNaN(time.getTime()) && time.toISOString() === at;
}

/**
 * Whether `text` is exactly a reason from the fixed set as `failureReason` writes it, a run's or a
 * reply's, with or without when to try again (`tryAgainAt`).
 */
export function isFixedReason(text: string): boolean {
	let again = AGAIN.exec(text);
	if (again && !isoTime(again[1]!)) return false;
	let fixed = FIXED.exec(again ? text.slice(0, again.index) : text);
	if (!fixed) return false;
	let detail = fixed[1];
	if (detail === undefined) return true;
	let status = /^HTTP [1-5]\d\d(?:, (.+))?$/.exec(detail);
	return status ? status[1] === undefined || isName(status[1]) : isName(detail);
}

/**
 * What a run tells Chopin when chopin stopped its agent after `ms`, past its time limit, which
 * Chopin keeps and the web reads back for how long it ran (`AGENT_TIMED_OUT`).
 */
export function agentTimedOut(ms: number): string {
	let minutes = Math.round(ms / 60_000);
	let hours = minutes / 60;
	let span = minutes < 1
		? "less than a minute"
		: Number.isInteger(hours)
		? `${hours} ${hours === 1 ? "hour" : "hours"}`
		: `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
	return RUN_REASONS["agent-timed-out"](span);
}

/** `agentTimedOut`'s sentence, how long its agent ran as its first group. */
export const AGENT_TIMED_OUT = new RegExp(
	`^${literal(RUN_REASONS["agent-timed-out"]("\u0000")).replace("\u0000", "(.{1,40})")}$`,
);

/**
 * What a run tells Chopin it ended with when its machine's pool had no room for its agent in time,
 * which Chopin keeps: a build goes back to its place in the line (the server's `NO_ROOM`).
 */
export const NO_ROOM_RUN = RUN_REASONS["no-room"]();

/**
 * What a run tells Chopin it ended with when its machine's memory ran out while it ran and the
 * machine ended it (on Linux, the kernel ended its cgroup whole; on Windows, its job hit its memory
 * limit), which Chopin keeps.
 */
export const OUT_OF_MEMORY_RUN = RUN_REASONS["out-of-memory"]();

/**
 * The connector's own words, in its terminal, for a launch its machine's pool had no room for in
 * time: the `minutes` it waited, and `why`, which names what the machine runs, so never Chopin's.
 */
export function roomRefusal(minutes: number, why: string): string {
	return `Not run: for ${minutes} minute${
		minutes === 1 ? "" : "s"
	} this machine had no room for another agent: ${why}.`;
}

/**
 * A room refusal as `roomRefusal` words it, or as a connector that told Chopin those words did
 * ("another agent's microVM"): Chopin takes it as `NO_ROOM_RUN`, never keeping its words.
 */
export const ROOM_REFUSAL =
	/^Not run: for [1-9]\d{0,4} minutes? this machine had no room for another agent(?:'s microVM)?: /;

/** A repository as a connector names it, `owner/name`, as a slot its parts are checked in. */
const REPOSITORY = String.raw`([\w.-]{1,100}/[\w.-]{1,100})`;
/** A code Chopin answered with, as a slot. */
const CODE = String.raw`([a-z0-9-]{1,64})`;
/** The AI providers a run can lose, joined as a connector joins them. */
const PROVIDERS = `(?:${AI_PROVIDERS.join("|")})(?: and (?:${AI_PROVIDERS.join("|")}))*`;

/**
 * Every sentence a connector says a run ended with besides the fixed set, as it writes them
 * (`apps/connector/src/told-chopin.ts`, each of which `told-chopin.test.ts` checks is here): stopped at
 * its terminal or by Chopin, out of Chopin's reach or forgotten by it, its time limit, refused or
 * withdrawn a GitHub token or an AI account, or failed on the machine. A slot in parentheses
 * (a repository, a code) is kept only where no part of it starts as a token does.
 */
const CONNECTOR = [
	"Stopped from the connector terminal.",
	// Its connector stopped other than by a Ctrl-C there, as when its service restarts.
	RUN_REASONS["machine-lost"](),
	RUN_REASONS["machine-lost-investigation"](),
	RUN_REASONS["stopped-in-chopin"](),
	"Chopin restarted, so it ended this run.",
	"Chopin ended this run's access to its AI models.",
	"Chopin no longer recognizes this connection (it may have restarted). Run `chopin connect` again.",
	"Chopin no longer recognizes this connection (it may have restarted). Run the connect command again.",
	"The local agent finished without submitting an investigation result.",
	"Local implementation failed. Inspect the connector terminal.",
	"Local work failed. Inspect the connector terminal.",
	"Chopin couldn't give this run its AI models now. Start it again in a moment.",
	"Chopin couldn't give this run its AI models, so it didn't start.",
	"Chopin couldn't give this run a login to its repository's session database now, so it didn't start. Start it again in a moment.",
	"This machine couldn't set up its database for agent sessions, so the run didn't start here. Its owner finds why in chopin status.",
	NO_AI_ACCOUNT_RUN,
	AI_ACCOUNT_UNCHECKED_RUN,
	NO_ROOM_RUN,
	// not copy: a past connector's words, which connectors not yet updated still send
	"Not run: its machine had no room for its agent in time. Build again once it has room.",
	OUT_OF_MEMORY_RUN,
].map(literal).concat([
	String.raw`Chopin ended this run \(${CODE}\)\.`,
	String.raw`Chopin was out of reach for (?:[1-9]\d{0,4} minutes?|\d{1,2} seconds)\.`,
	literal(RUN_REASONS["agent-timed-out"]("\u0000")).replace(
		"\u0000",
		String.raw`(?:less than a minute|[1-9]\d{0,4} (?:hours?|minutes?))`,
	),
	String
		.raw`Chopin no longer gives this run ${PROVIDERS}, which its agent started with, so it stopped\. Connect the account again, then start it again\.`,
	String
		.raw`Chopin gave this machine no GitHub token for ${REPOSITORY}: its owner can't push there, so nothing ran\. Ask for write access to \1, or choose another machine\.`,
	String
		.raw`Chopin's GitHub App can't write to ${REPOSITORY}; it needs Contents and Pull requests write, which an admin of the repository must grant\. This machine won't use its own GitHub login, so nothing ran\.`,
	String
		.raw`Whoever started this can't push to ${REPOSITORY}, so Chopin gave it no GitHub token and nothing ran\. Ask for write access to \1, then start it again\.`,
	String
		.raw`Chopin no longer knows this work, so it gave no GitHub token for ${REPOSITORY} and nothing ran\.`,
	String
		.raw`This Chopin has no GitHub App to give this machine a token for ${REPOSITORY}, so nothing ran\. This machine won't use its own GitHub login\.`,
	String
		.raw`Chopin refused this machine a GitHub token for ${REPOSITORY} \(${CODE}\), so nothing ran\.`,
	String
		.raw`The GitHub token for ${REPOSITORY} expired and Chopin couldn't renew it, so this stopped\.`,
	String
		.raw`Chopin stopped renewing this build's GitHub token for ${REPOSITORY}: whoever it is for can no longer push there, so it stopped\. Ask for write access, then try again\.`,
	// not copy: a past connector's words, which connectors not yet updated still send
	String
		.raw`Chopin stopped renewing this build's GitHub token for ${REPOSITORY}: whoever it is for can no longer push there, so it stopped\. Ask for write access, then build again\.`,
	String
		.raw`Chopin stopped renewing this build's GitHub token for ${REPOSITORY}: Chopin's GitHub App can no longer write there, so it stopped\.`,
	String
		.raw`This machine was disconnected from Chopin, so the GitHub token for ${REPOSITORY} can't be renewed and this build stopped\.`,
	String
		.raw`Chopin stopped renewing this build's GitHub token for ${REPOSITORY} \(${CODE}\), so it stopped\.`,
]).map(source => new RegExp(`^${source}$`));

/** Whether `text` is exactly one of the sentences a connector says a run ended with (`CONNECTOR`). */
export function isConnectorReason(text: string): boolean {
	return CONNECTOR.some(sentence => {
		let match = sentence.exec(text);
		return !!match && match.slice(1).every(slot => slot === undefined || untokened(slot));
	});
}
