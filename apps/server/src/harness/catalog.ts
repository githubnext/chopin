/**
 * What a Planner's harness offers a person to choose from, as the browser sees it: the models a
 * document's agent can run and each model's thinking levels. Only a harness that can honor a
 * chosen model reports one; every other harness reports none and the composer offers no choice.
 */

import type { CapabilityCatalog } from "@chopin/agent-link";
import type { Chat as Wire } from "@chopin/protocol";

import { DEFAULT_COPILOT_MODEL } from "./copilot-sdk/model";

/** The levels Atomic knows, in the order it lists them. */
const ATOMIC_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The thinking levels an Atomic model supports, as Atomic's own `getSupportedThinkingLevels` reads
 * them from the model: a level mapped to `null` is unsupported, `xhigh` and `max` only when mapped.
 * A model with no reasoning has no control to offer, where Atomic itself says `off`.
 */
export function atomicThinkingLevels(
	model: { reasoning: boolean; thinkingLevelMap?: Partial<Record<string, string | null>> },
): string[] {
	if (!model.reasoning) return [];
	return ATOMIC_LEVELS.filter(level => {
		let mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

/** A model's context window in words, as its catalog entry's description. */
export function contextLabel(tokens: number): string {
	if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M token context`;
	return `${Math.round(tokens / 1_000)}K token context`;
}

/** A model in the Copilot runtime's list for one account, in the parts the catalog reads. */
export type CopilotModel = {
	id: string;
	name: string;
	capabilities?: {
		supports?: { vision?: boolean };
		limits?: { max_context_window_tokens?: number };
	};
	policy?: { state: string };
	supportedReasoningEfforts?: string[];
};

/**
 * The catalog of a Copilot SDK Planner: the models Copilot lists for the account its turns run on,
 * in Copilot's order, with each model's reasoning efforts as its thinking levels, whether it reads
 * images, and its context size as the description. A model the account's policy has not enabled
 * (`disabled`, or `unconfigured` until someone accepts its terms) is left out, since a session on
 * it would not start. Copilot names no provider, so none is given. The default is what a turn that
 * names no model runs: the operator's `MODEL`, else `DEFAULT_COPILOT_MODEL`, which the adapter
 * falls back on, and neither where the account doesn't list it.
 */
export function copilotCatalog(
	models: readonly CopilotModel[],
	operatorModel: string | undefined,
): Wire.ModelCatalog {
	let offered = models.filter(model => !model.policy || model.policy.state === "enabled");
	let fallback = [operatorModel, DEFAULT_COPILOT_MODEL].find(id =>
		id && offered.some(model => model.id === id)
	);
	return {
		models: offered.map(model => {
			let context = model.capabilities?.limits?.max_context_window_tokens;
			let levels = model.supportedReasoningEfforts ?? [];
			return {
				id: model.id,
				name: model.name,
				...(context ? { description: contextLabel(context) } : {}),
				...(levels.length ? { thinkingLevels: [...levels] } : {}),
				inputTypes: model.capabilities?.supports?.vision ? ["text", "image"] : ["text"],
			};
		}),
		...(fallback ? { default: { model: fallback } } : {}),
	};
}

/**
 * The catalog an attached client reported, for the browser. `MODEL`, when the operator set it,
 * is the default in the client's place; otherwise the client's own default stands. No models
 * reported means no catalog: a client that offers only commands offers no choice of model. Every
 * field of a model is passed as the client gave it, an empty description or list of levels
 * included: the composer reads an empty list as no reasoning control and an empty description as
 * none.
 */
export function remoteCatalog(
	reported: CapabilityCatalog | undefined,
	operatorModel: string | undefined,
): Wire.ModelCatalog | undefined {
	let models = reported?.models?.available;
	if (!models?.length) return undefined;
	let fallback = reported?.models?.default;
	let chosen = operatorModel || fallback?.id;
	return {
		models: models.map(model => ({
			id: model.id,
			name: model.name,
			...(model.provider
				? {
					provider: {
						id: model.provider.id,
						...(model.provider.name !== undefined ? { name: model.provider.name } : {}),
					},
				}
				: {}),
			...(model.description !== undefined ? { description: model.description } : {}),
			...(model.thinkingLevels !== undefined ? { thinkingLevels: model.thinkingLevels } : {}),
			...(model.inputTypes !== undefined ? { inputTypes: model.inputTypes } : {}),
		})),
		...(chosen !== undefined
			? {
				default: {
					model: chosen,
					...(!operatorModel && fallback?.thinkingLevel !== undefined
						? { thinkingLevel: fallback.thinkingLevel }
						: {}),
				},
			}
			: {}),
	};
}

/**
 * The commands an attached client reported, for the browser, in the order, spelling and with the
 * duplicates it gave them. None reported, or none left in the list, is no commands: `/` then offers
 * only Chopin's own.
 */
export function remoteCommands(
	reported: CapabilityCatalog | undefined,
): Wire.CommandOption[] | undefined {
	let commands = reported?.commands;
	if (!commands?.length) return undefined;
	return commands.map(command => ({
		name: command.name,
		kind: command.kind,
		...(command.description !== undefined ? { description: command.description } : {}),
	}));
}
