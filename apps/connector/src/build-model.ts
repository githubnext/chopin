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

/** The most characters of a model, a level or an agent's reason the connector's line shows. */
const FIELD_CHARS = 200;

// A choice comes from the catalog of whichever Planner it was made against, and a reason from the
// agent, so their colors, control characters and line breaks never reach the terminal.
// oxlint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * `text` on one line, without terminal escapes or control characters, and `masked` before it is cut
 * to at most `FIELD_CHARS`, so a cut never leaves part of a secret: as given, and again once the
 * escapes that split one are gone.
 */
function plain(text: string, masked: (text: string) => string): string {
	let line = masked(
		masked(text).replace(ANSI, "").replace(CONTROL, " ").replace(/\s+/g, " ").trim(),
	);
	let shown = [...line];
	return shown.length > FIELD_CHARS ? `${shown.slice(0, FIELD_CHARS - 1).join("")}…` : line;
}

/**
 * The connector's line for what a build runs and why: as chosen in its document's Chat, or its
 * agent's default because the document has no choice, Chopin sent none (`choice` undefined), or
 * the agent can't run it. `refused` is the agent's own words where it refused to switch; `masked`
 * hides the run's secrets in each name and reason before it is cut short.
 */
export function modelWords(
	choice: Chat.ModelChoice | undefined,
	ran: { model: string | undefined; level: string | undefined; why: ModelReason },
	refused: { model?: string; level?: string } = {},
	masked: (text: string) => string = text => text,
): string {
	let shown = (text: string) => plain(text, masked);
	let runs = `The build runs ${
		ran.model === undefined ? "its agent's default model" : shown(ran.model)
	}${ran.level === undefined ? "" : ` at thinking level ${shown(ran.level)}`}`;
	let fallback = ran.model === undefined ? runs : `${runs}, its agent's default`;
	let chat = "chosen in its document's Chat";
	if (!choice) return `${fallback}: Chopin didn't send a model choice.`;
	if (choice.model === undefined && choice.thinkingLevel === undefined) {
		return `${fallback}: its document has no model choice.`;
	}
	if (ran.why === "unavailable") {
		return `${fallback}: ${shown(choice.model ?? "")}, ${chat}, ${
			refused.model !== undefined
				? `couldn't be set: ${shown(refused.model)}`
				: "isn't one of the models its agent offers on this run's AI accounts"
		}.`;
	}
	let missing = choice.thinkingLevel !== undefined && ran.level !== choice.thinkingLevel;
	let level = shown(choice.thinkingLevel ?? "");
	let own = refused.level !== undefined
		? `its agent refused thinking level ${level} (${shown(refused.level)})`
		: `it offers no thinking level ${level}`;
	if (ran.why === "chosen") {
		return missing ? `${runs}, as ${chat}, at its own level: ${own}.` : `${runs}, as ${chat}.`;
	}
	// A level alone was chosen.
	if (missing) return `${fallback}: ${own}, the level ${chat}.`;
	return ran.model === undefined
		? `${runs}, as ${chat}.`
		: `${runs}, its agent's default model at the level ${chat}.`;
}
