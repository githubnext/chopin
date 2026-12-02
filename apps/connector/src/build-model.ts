/**
 * What a build's agent runs of the model and thinking level chosen in its document's Chat, which
 * the document's Planner runs: the chosen model where the agent offers it on the run's AI accounts,
 * else the agent's own default, and the chosen level where the model that runs offers it, else that
 * model's own. An agent offers both as ACP session configuration (`session/set_config_option`).
 */

import type { Chat } from "@chopin/protocol";

/** Why the build runs the model it does. */
export type ModelReason = "chosen" | "default" | "unavailable";

/**
 * The model a build runs: the chosen one where the agent offers it in `models`, else `current`, the
 * agent's default. A choice of a level alone runs the default model.
 */
export function buildModel(
	choice: Chat.ModelChoice,
	models: readonly string[],
	current: string | undefined,
): { model: string | undefined; why: ModelReason } {
	if (choice.model === undefined) return { model: current, why: "default" };
	if (models.includes(choice.model)) return { model: choice.model, why: "chosen" };
	return { model: current, why: "unavailable" };
}

/**
 * The thinking level a build runs on the model `buildModel` gave it: the chosen one where that
 * model offers it in `levels`, else `current`, that model's own. A level chosen for a model the
 * build can't run is not carried to the default.
 */
export function buildLevel(
	choice: Chat.ModelChoice,
	why: ModelReason,
	levels: readonly string[],
	current: string | undefined,
): string | undefined {
	if (why === "unavailable" || choice.thinkingLevel === undefined) return current;
	return levels.includes(choice.thinkingLevel) ? choice.thinkingLevel : current;
}

/**
 * The connector's line for what a build runs and why: as chosen in its document's Chat, or its
 * agent's default because the document has no choice or the agent can't run it. `refused` is the
 * agent's own words where it refused to switch.
 */
export function modelWords(
	choice: Chat.ModelChoice,
	ran: { model: string | undefined; level: string | undefined; why: ModelReason },
	refused?: { model?: string; level?: string },
): string {
	let runs = `The build runs ${ran.model ?? "its agent's default model"}${
		ran.level === undefined ? "" : ` at thinking level ${ran.level}`
	}`;
	let fallback = ran.model === undefined ? runs : `${runs}, its agent's default`;
	let chat = "chosen in its document's Chat";
	if (choice.model === undefined && choice.thinkingLevel === undefined) {
		return `${fallback}: its document has no model choice.`;
	}
	if (ran.why === "unavailable") {
		return `${fallback}: ${choice.model}, ${chat}, ${
			refused?.model !== undefined
				? `couldn't be set: ${refused.model}`
				: "isn't one of the models its agent offers on this run's AI accounts"
		}.`;
	}
	let missing = choice.thinkingLevel !== undefined && ran.level !== choice.thinkingLevel;
	let own = refused?.level !== undefined
		? `its agent refused thinking level ${choice.thinkingLevel} (${refused.level})`
		: `it offers no thinking level ${choice.thinkingLevel}`;
	if (ran.why === "chosen") {
		return missing ? `${runs}, as ${chat}, at its own level: ${own}.` : `${runs}, as ${chat}.`;
	}
	// A level alone was chosen.
	if (missing) return `${fallback}: ${own}, the level ${chat}.`;
	return ran.model === undefined
		? `${runs}, as ${chat}.`
		: `${runs}, its agent's default model at the level ${chat}.`;
}
