import { ATOMIC_AI_PROVIDERS } from "@chopin/protocol/ai-credentials";
import { PLANNER_NAME } from "@chopin/protocol/planner-name";

/**
 * The person whose AI accounts a Planner turn's models run on: whoever caused the turn. The
 * member who sent the message, or pressed Retry, Build plan or a comment's Send to Chopin; the
 * caller of `invoke_planner` or `orchestrate`; the person whose saved answer, reaction, edit or
 * started work the turn follows from. A turn nobody caused has none, and runs no model.
 */
export type Payer = { userId: string; handle: string };

/**
 * What a session holding `held` does before a turn `payer` caused, on a link that hands out AI
 * launches: run on the launch it holds (`keep`), which is the payer's own; prepare the payer's and
 * end every launch it held before at once (`switch`), so no request of the turn can reach another
 * person's account, even one a renewal replaced and kept for its grace; or run no model at all
 * (`refuse`), when nobody caused the turn.
 */
export type LaunchStep =
	| { kind: "keep" }
	| { kind: "switch"; end: readonly string[] }
	| { kind: "refuse" };

/** The launch a session holds, whose person it is for, and the launches a renewal replaced. */
export type HeldLaunch = {
	person: string | undefined;
	launch: string | undefined;
	replaced: readonly string[];
};

export function launchStep(held: HeldLaunch, payer: string | undefined): LaunchStep {
	if (payer === undefined) return { kind: "refuse" };
	if (held.launch !== undefined && held.person === payer) return { kind: "keep" };
	return {
		kind: "switch",
		end: held.launch === undefined ? [...held.replaced] : [held.launch, ...held.replaced],
	};
}

/**
 * Whether a launch of `granted` (Chopin's providers) can run `model`, as a remote Planner's catalog
 * spells it (`provider/model`): no only where the model is of a provider some AI account in Chopin
 * stands for and none of `granted` does; yes otherwise, the client's own catalog deciding the rest.
 */
export function grantsModel(granted: readonly string[], model: string): boolean {
	let at = model.indexOf("/");
	if (at < 0) return true;
	let provider = model.slice(0, at);
	let standing = Object.entries(ATOMIC_AI_PROVIDERS);
	if (!standing.some(([, atomic]) => atomic.includes(provider))) return true;
	return standing.some(([chopin, atomic]) => granted.includes(chopin) && atomic.includes(provider));
}

/** A turn refused because nobody caused it: no one's AI accounts run its models. */
export const NO_PAYER =
	`${PLANNER_NAME} answers on the AI account of whoever asked, and nobody asked for this, so it ran no model.`;

/** A turn refused because its payer has no AI account Chopin can use. */
export function noAiAccountFor(handle: string): string {
	return `${PLANNER_NAME} answers on the AI account of whoever asked, and @${handle} has none it can use, so it didn't start. @${handle} can add one in AI accounts, then try again.`;
}

/**
 * A turn refused because its payer's own models couldn't be listed in time, and nothing names one
 * for it: it runs only a model of theirs that Chopin names, never one a Planner picks from someone
 * else's lists.
 */
export function modelsUnreadFor(handle: string): string {
	return `${PLANNER_NAME} couldn't read the models of @${handle}'s AI accounts in time, so this turn didn't start. Try again in a moment.`;
}

/**
 * A turn refused because its payer has no AI account Chopin can use (`noAiAccountFor`), found before
 * anything was opened for it: Chat points them to AI accounts, as it does a message of theirs.
 */
export class NoAiAccountTurnError extends Error {
	override name = "NoAiAccountTurnError";
	readonly code = "no-ai-account" as const;
}

/** A turn its payer's AI accounts can't be told a model for now (`modelsUnreadFor`). */
export class ModelsUnreadError extends Error {
	override name = "ModelsUnreadError";
	readonly code = "models-unread" as const;
}

/** A turn refused because Copilot couldn't be asked about its payer's access. */
export function aiAccountUncheckedFor(handle: string): string {
	return `${PLANNER_NAME} couldn't finish checking @${handle}'s AI accounts, so it didn't start. Try again in a moment.`;
}

/**
 * A turn refused because the machine's Planner runs every turn on its own person's AI accounts, and
 * `handle` caused it: an update lets it run each turn on its own person's.
 */
export function plannerOutdatedFor(handle: string): string {
	return `@${handle}, this machine's Planner needs an update to run your turn on your own account, so it didn't start. Its owner can update it, or you can run it on your own machine.`;
}

/**
 * A turn refused under `HARNESS=copilot-sdk` because its payer has no login in this process: their
 * GitHub sign-in is what its Copilot calls run on.
 */
export function signedOutFor(handle: string): string {
	return `${PLANNER_NAME} answers on the GitHub Copilot of whoever asked, and @${handle} isn't signed in to Chopin now, so it didn't start. @${handle} can sign in again, then try again.`;
}

/**
 * A turn refused under `HARNESS=copilot-sdk` because its payer's GitHub Copilot offers neither the
 * document's model nor the default a turn runs in its place (`model`).
 */
export function copilotModelNotOfferedFor(handle: string, model: string): string {
	return `${PLANNER_NAME} answers on the GitHub Copilot of whoever asked, and @${handle}'s Copilot doesn't offer ${model}, the model it runs when the document's isn't offered, so it didn't start. Choose a model @${handle}'s Copilot offers, then try again.`;
}

/**
 * A turn its payer's GitHub sign-in or Copilot can't run under `HARNESS=copilot-sdk`: it runs on
 * nobody else's, and says so in their name. It names no AI accounts, which that harness doesn't use.
 */
export class PayerRefusedError extends Error {
	override name = "PayerRefusedError";
	readonly code = "payer-refused" as const;
}

/** A turn nobody caused, on a link that hands out AI launches: it runs no model (`NO_PAYER`). */
export class NoPayerError extends Error {
	override name = "NoPayerError";
	readonly code = "no-payer" as const;
	constructor() {
		super(NO_PAYER);
	}
}
