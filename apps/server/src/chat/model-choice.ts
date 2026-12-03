/**
 * A document's Planner model and thinking level: what the room can choose from, what it chose,
 * and what a turn runs. The harness (or the attached client) owns the catalog; the room owns the
 * choice, stored once per document so everyone sees the same one.
 */

import {
	catalogModel,
	levelLabel,
	modelLevels,
	modelReadsImages,
	refusedChoice,
	resolveChoice,
	unavailableNotice,
} from "@chopin/protocol/model-choice";

import { broadcast, fail, reply } from "../wire";

import type { Chat as Wire, Request } from "@chopin/protocol";
import type { Server, ServerWebSocket } from "bun";
import type { Payer } from "../ai/payer";
import type { Lease } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { SocketData } from "../wire";

export type ModelChoiceDeps = {
	/** What the document's harness can be set to run now; none where it offers no choice. */
	catalog: (channelId: string) => Promise<Wire.ModelCatalog | undefined>;
	/**
	 * The commands the document's harness offers beyond Chopin's own, read each time: a remote
	 * Planner's are its attached client's alone, so none outlive that client. Absent means none.
	 */
	commands?: (channelId: string) => Promise<Wire.CommandOption[] | undefined>;
	/**
	 * Whether what the harness offers is known now, which may be nothing: false while a remote
	 * Planner has no client to ask, or one that has yet to report. The stored choice is then not
	 * told to the room with no catalog, since it is neither gone nor honored. Absent means known.
	 */
	known?: (channelId: string) => boolean;
	/**
	 * Whether, while the offer is not `known`, the models are on their way (a remote client that has
	 * yet to report them, or a Planner a machine may be starting), so the room is told it waits for
	 * them. Absent means they are.
	 */
	incoming?: (channelId: string) => boolean;
	/**
	 * Whether, while the offer is not `known`, the document's Planner can't list the models of the
	 * AI accounts it runs on as they are now without an update (a remote client that lists them
	 * without naming the launch it listed through, after its person's accounts changed), so the room
	 * is told that rather than that the models are on their way. Absent means it can.
	 */
	outdated?: (channelId: string) => boolean;
	/**
	 * A session or turn fell back on a saved choice with no catalog to check it against while `known`
	 * was false: the harness is to treat what it offers as known (nothing), and the room is to be
	 * told the choice, since what it did is now a fact. Called once each time that happens.
	 */
	fellBack?: (channelId: string) => void;
	/**
	 * Resolves when what the harness offers is no longer on its way, or has been waited for long
	 * enough: opening a session and starting a turn wait on it while `known` is false and a choice
	 * is stored, so a remote client that has just attached opens its session on the stored choice
	 * and runs it from its first turn, instead of its own default. Absent means no wait.
	 */
	offered?: (channelId: string) => Promise<void>;
	/**
	 * The models the document's Planner last reported for `userId`'s account, if any: told to that
	 * person alone, as the last known list, while what the harness offers is not known. Absent means
	 * none is kept.
	 */
	lastKnown?: (
		channelId: string,
		userId: string,
	) => Promise<{ catalog: Wire.ModelCatalog; reportedAt: Date } | undefined>;
	/**
	 * The models `userId`'s own AI accounts offer, as Chopin lists them with no agent: told to that
	 * person alone while what the harness offers is not known, ahead of `lastKnown`. Absent, or
	 * undefined, means none.
	 */
	accounts?: (userId: string, waitMs?: number) => Promise<Wire.ModelCatalog | undefined>;
	/**
	 * Where each turn of the document's Planner runs on the AI accounts of whoever caused it (a
	 * remote Planner whose client takes Chopin's launches): the person whose accounts `catalog`
	 * lists, the one the client acts for. Everyone else is told, and has their choices and their
	 * turns checked against, the models their own accounts offer (`accounts`), never the machine's.
	 * The choice itself is the document's, everyone's. Null where turns run per person and the
	 * catalog is nobody's to be shown (a Copilot SDK Planner's, its owner's sign-in's): everyone is
	 * told their own. Absent, or undefined, where turns don't run per person.
	 */
	holder?: (channelId: string) => string | null | undefined;
	/** Whether a person's own models (`accounts`) are their GitHub Copilot's, as Chat says so. */
	copilot?: boolean;
	storage: Pick<StorageAdapter, "plannerModelChoices">;
	lease: () => Lease;
	now?: () => Date;
};

/**
 * Why a choice wasn't saved while the document's Planner has yet to say which models it runs: a
 * list shown from before can't be checked against what it runs now.
 */
export const MODELS_LOADING =
	"The machine's models are still loading, so this choice wasn't saved. Choose again once they're in.";

/**
 * Why a choice wasn't saved where it is checked against the chooser's own AI accounts, and their
 * models can't be listed now.
 */
export const OWN_MODELS_UNAVAILABLE =
	"Your AI accounts' models couldn't be listed just now, so this choice wasn't saved. Try again.";

/**
 * Why a choice wasn't saved while the document's Planner can't list the models of the AI accounts it
 * runs on as they are now (`ModelChoiceDeps.outdated`).
 */
export const PLANNER_OUTDATED =
	"The machine needs an update to switch AI accounts, so this choice wasn't saved.";

/**
 * What a turn runs, and the words for a choice it could not honour. `unread` is set for a turn of a
 * person whose own models couldn't be listed in time and whose document names no model: it isn't
 * run, since nothing names a model of theirs to run (`modelsUnreadFor`).
 */
export type TurnModel = { model?: string; thinkingLevel?: string; notice?: string; unread?: true };

/** A choice a turn's person's accounts don't offer: who they are, what was left out, their list. */
export type TurnFallback = {
	handle: string;
	unavailable: Wire.ModelChoice;
	catalog: Wire.ModelCatalog;
	modelName?: string;
	/** Where their models come from, when it is their GitHub Copilot rather than their AI accounts. */
	copilot?: true;
};

/** How long a turn waits for its person's own list of models: past it, the choice goes as it is. */
export const TURN_LIST_WAIT_MS = 2_000;

/**
 * What Chat says of a turn whose person's accounts don't offer the document's choice: the model it
 * runs in its place (`ran`), the one Chopin names to the client, and why.
 */
export function fallbackNotice(fallback: TurnFallback, ran: string): string {
	let { handle, unavailable, catalog, modelName } = fallback;
	let named = (id: string) => catalogModel(catalog, id)?.name || id;
	let source = fallback.copilot ? "GitHub Copilot" : "AI accounts";
	let lacks = fallback.copilot ? "it doesn't offer" : "they don't offer";
	if (unavailable.model !== undefined) {
		return `This turn runs ${named(ran)}, the default of @${handle}'s ${source}: ${lacks} ${
			modelName || unavailable.model
		}.`;
	}
	return `This turn runs ${named(ran)} at its own reasoning level: @${handle}'s ${source} `
		+ `${fallback.copilot ? "doesn't" : "don't"} offer ${
			levelLabel(unavailable.thinkingLevel ?? "")
		} reasoning for it.`;
}

/**
 * The models `userId` chooses from and runs on: the catalog the document's harness reports, or,
 * where turns run per person and they are not the person it lists (`holder`), their own accounts'
 * (`own`), undefined where those can't be listed now.
 */
async function catalogFor(
	deps: ModelChoiceDeps,
	channelId: string,
	userId: string | undefined,
	waitMs?: number,
): Promise<{ catalog: Wire.ModelCatalog | undefined; own: boolean }> {
	let holder = deps.holder?.(channelId);
	if (holder === undefined || userId === undefined || userId === holder) {
		return { catalog: await deps.catalog(channelId), own: false };
	}
	let catalog = await deps.accounts?.(userId, waitMs).catch((error): undefined => {
		console.error("[chat] could not list a person's models from their AI accounts:", error);
		return undefined;
	});
	return { catalog: catalog?.models.length ? catalog : undefined, own: true };
}

async function stored(
	deps: ModelChoiceDeps,
	channelId: string,
): Promise<{ choice?: Wire.ModelChoice; modelName?: string }> {
	let row = await deps.storage.plannerModelChoices.get(channelId);
	if (!row) return {};
	return {
		choice: {
			...(row.model !== undefined ? { model: row.model } : {}),
			...(row.thinkingLevel !== undefined ? { thinkingLevel: row.thinkingLevel } : {}),
		},
		...(row.modelName ? { modelName: row.modelName } : {}),
	};
}

/**
 * The room's model state: the catalog and the stored choice, whether or not the catalog honours it.
 * Where the harness offers nothing, the choice is still told, so the composer can say it fell back
 * to the default, but not while what the harness offers is unknown (`known`): it is then told as
 * `waiting`, which a composer shows while the models are on their way (`incoming`).
 */
async function roomState(
	deps: ModelChoiceDeps,
	channelId: string,
): Promise<{
	state: Wire.ModelState;
	known: boolean;
	saved: { choice?: Wire.ModelChoice; modelName?: string };
}> {
	let [catalog, saved, commands] = await Promise.all([
		deps.catalog(channelId),
		stored(deps, channelId),
		// Commands are an extra: a harness that cannot list them never stops the model state.
		deps.commands?.(channelId).catch((error): undefined => {
			console.error("[chat] could not read the document's commands:", error);
			return undefined;
		}),
	]);
	let known = !!catalog || (deps.known?.(channelId) ?? true);
	let told = saved.choice && known;
	let state: Wire.ModelState = {
		kind: "chat:model",
		ts: 0,
		...(catalog ? { catalog } : {}),
		...(told
			? { choice: saved.choice, ...(saved.modelName ? { modelName: saved.modelName } : {}) }
			: {}),
		...(known || deps.incoming?.(channelId) === false
			? {}
			: {
				waiting: {
					...(saved.choice ? { choice: saved.choice } : {}),
					...(saved.modelName ? { modelName: saved.modelName } : {}),
					...(deps.outdated?.(channelId) ? { outdated: true as const } : {}),
				},
			}),
		...(commands?.length ? { commands } : {}),
	};
	return { state, known, saved };
}

/**
 * Whether the room's state may differ by person: while what the harness offers is not known, and
 * wherever turns run on each person's own AI accounts (`holder`).
 */
function personal(deps: ModelChoiceDeps, channelId: string, room: { known: boolean }): boolean {
	return deps.holder?.(channelId) !== undefined
		|| (!room.known && (!!deps.lastKnown || !!deps.accounts));
}

/**
 * The state one person is told: the room's, and, while what the harness offers is not known, the
 * models that person's own AI accounts offer (`accounts`), else the list the document's Planner last
 * reported for their own account (`lastKnown`), neither of which anyone else is told. The accounts'
 * list takes the default of the list from last time where it offers that model, since only the
 * Planner knows its own. A list that can't be read is left out; the room's state still goes.
 */
async function viewerState(
	deps: ModelChoiceDeps,
	channelId: string,
	room: Awaited<ReturnType<typeof roomState>>,
	viewer: string,
): Promise<Wire.ModelState> {
	if (!personal(deps, channelId, room)) return room.state;
	let holder = deps.holder?.(channelId);
	if (holder !== undefined && viewer !== holder) {
		// Their own accounts' models, the ones their turns run on, and the document's choice; never
		// the machine's list, which is its person's.
		let { catalog } = await catalogFor(deps, channelId, viewer, undefined);
		let { catalog: _machine, waiting: _waiting, ...shared } = room.state;
		let { choice, modelName } = room.saved;
		return {
			...shared,
			...(catalog ? { catalog } : {}),
			...(choice ? { choice, ...(modelName ? { modelName } : {}) } : {}),
		};
	}
	if (room.known) return room.state;
	let [accounts, saved] = await Promise.all([
		deps.accounts?.(viewer).catch((error): undefined => {
			console.error("[chat] could not list a person's models from their AI accounts:", error);
			return undefined;
		}),
		deps.lastKnown?.(channelId, viewer).catch((error): undefined => {
			console.error("[chat] could not read the document's last model list:", error);
			return undefined;
		}),
	]);
	if (accounts?.models.length) {
		let fallback = accounts.default ?? saved?.catalog.default;
		let offered = fallback && accounts.models.some(model => model.id === fallback.model);
		return {
			...room.state,
			accounts: {
				catalog: offered && !accounts.default ? { ...accounts, default: fallback } : accounts,
			},
		};
	}
	if (!saved?.catalog.models.length) return room.state;
	return {
		...room.state,
		lastKnown: { catalog: saved.catalog, reportedAt: saved.reportedAt.getTime() },
	};
}

/**
 * The model state `viewer` is told, or the room's where no viewer is named: see `roomState` and
 * `viewerState`.
 */
export async function modelState(
	deps: ModelChoiceDeps,
	channelId: string,
	viewer?: string,
): Promise<Wire.ModelState> {
	let room = await roomState(deps, channelId);
	return viewer === undefined ? room.state : viewerState(deps, channelId, room, viewer);
}

/**
 * The stored choice checked against the catalog as it is now. Where the harness has yet to say what
 * it offers, it waits for that first (`offered`), unless nothing is stored to check. A choice nothing
 * could check, because the harness never said, is run as the default, and `fellBack` is told so.
 */
async function resolveStored(deps: ModelChoiceDeps, channelId: string, payer?: Payer) {
	let saved = await stored(deps, channelId);
	let { catalog, own } = await catalogFor(deps, channelId, payer?.userId, TURN_LIST_WAIT_MS);
	if (own) {
		// Their own list, which can't be told now: the choice goes as it is, and their provider
		// decides. Where it is told, the model runs is always one it names (`ownChoice`).
		let resolved = catalog ? ownChoice(catalog, saved.choice) : { ...saved.choice };
		return { catalog, saved, resolved, own };
	}
	if (saved.choice && deps.known?.(channelId) === false) {
		await deps.offered?.(channelId);
		catalog = await deps.catalog(channelId);
	}
	let resolved = resolveChoice(catalog, saved.choice);
	if (resolved.unavailable && !catalog && deps.known?.(channelId) === false) {
		deps.fellBack?.(channelId);
	}
	return { catalog, saved, resolved, own };
}

/**
 * The model a person's own list (`catalog`) runs for `wanted`: it where the list offers it, else the
 * list's default, else its first model; undefined where it lists none.
 */
export function ownModel(
	catalog: Wire.ModelCatalog,
	wanted: string | undefined,
): string | undefined {
	if (wanted !== undefined && catalogModel(catalog, wanted)) return wanted;
	return catalog.default?.model ?? catalog.models[0]?.id;
}

/**
 * What a turn of a person runs on their own list (`catalog`), which the client is told outright,
 * never left to pick from a list of someone else's: the chosen model where their list offers it,
 * else their list's default, else its first model; the chosen level where the model that runs offers
 * it, unless it was chosen for a model their list doesn't offer (the rule a build's model follows).
 * `unavailable` says what was left out.
 */
function ownChoice(
	catalog: Wire.ModelCatalog,
	choice: Wire.ModelChoice | undefined,
): { model?: string; thinkingLevel?: string; unavailable?: Wire.ModelChoice } {
	let resolved = resolveChoice(catalog, choice);
	let model = resolved.model ?? ownModel(catalog, undefined);
	let level = choice?.thinkingLevel;
	let carried = level !== undefined && resolved.unavailable?.model === undefined
		&& modelLevels(catalog, model).includes(level);
	return {
		...(model !== undefined ? { model } : {}),
		...(carried ? { thinkingLevel: level } : {}),
		...(resolved.unavailable ? { unavailable: resolved.unavailable } : {}),
	};
}

/**
 * What the next turn runs: the stored choice checked against the catalog as it is now. A model or
 * level the catalog no longer offers is left out, the harness's default runs, and `notice` says so.
 * Every turn reads it, typed or not, a background job's included, so a session made again (after a
 * restart, a reset, a link that could not resume) runs the stored choice from its first turn. Where
 * the harness has yet to say what it offers, the turn waits for it first (`offered`).
 */
export async function turnModel(
	deps: ModelChoiceDeps,
	channelId: string,
	payer?: Payer,
): Promise<TurnModel> {
	let { catalog, saved, resolved, own } = await resolveStored(deps, channelId, payer);
	let unavailable = "unavailable" in resolved ? resolved.unavailable : undefined;
	// Under the Copilot SDK a turn that names none runs the adapter's own default, which the turn
	// checks against their Copilot itself: only a remote client would be left to pick one.
	if (own && payer && resolved.model === undefined && !deps.copilot) return { unread: true };
	let notice = !unavailable
		? undefined
		: own && catalog && payer && resolved.model !== undefined
		? fallbackNotice({
			handle: payer.handle,
			unavailable,
			catalog,
			...(saved.modelName ? { modelName: saved.modelName } : {}),
			...(deps.copilot ? { copilot: true as const } : {}),
		}, resolved.model)
		: unavailableNotice(catalog, unavailable, saved.modelName);
	return {
		...(resolved.model !== undefined ? { model: resolved.model } : {}),
		...(resolved.thinkingLevel !== undefined ? { thinkingLevel: resolved.thinkingLevel } : {}),
		...(notice ? { notice } : {}),
	};
}

/**
 * What a Planner session is opened with: the stored choice, where the catalog the harness reports
 * offers it, and nothing otherwise. Like a turn, it first waits for a harness that has yet to say
 * what it offers (`offered`), so a remote client that has just attached is asked for a session on
 * the stored choice, not its own default. It says nothing; the turn that follows reads the choice
 * again (`turnModel`) and tells the room of a fallback. A remote client that offered
 * `session-choice` is told it when the server asks it for a session.
 */
export async function sessionModel(
	deps: ModelChoiceDeps,
	channelId: string,
	payer?: Payer,
): Promise<{ model?: string; thinkingLevel?: string }> {
	let { resolved } = await resolveStored(deps, channelId, payer);
	return {
		...(resolved.model !== undefined ? { model: resolved.model } : {}),
		...(resolved.thinkingLevel !== undefined ? { thinkingLevel: resolved.thinkingLevel } : {}),
	};
}

/**
 * Whether the model the next turn would run reads images: the stored choice, checked against the
 * catalog as it is now, or the harness's default. False where no catalog says so.
 */
export async function turnReadsImages(
	deps: ModelChoiceDeps,
	channelId: string,
	userId?: string,
): Promise<boolean> {
	let [{ catalog }, saved] = await Promise.all([
		catalogFor(deps, channelId, userId, TURN_LIST_WAIT_MS),
		stored(deps, channelId),
	]);
	return modelReadsImages(catalog, saved.choice);
}

/**
 * The fields of a request that are a choice: a string is one, whatever it holds, and a field of
 * any other type is no choice. Only the catalog says what is offered (`refusedChoice`), so a model
 * or level it lists is chosen as it was written, however it is spelled or how long it is.
 */
function requested(frame: Wire.SetModel): Wire.ModelChoice | undefined {
	let { model, thinkingLevel } = frame;
	for (let value of [model, thinkingLevel]) {
		if (value !== undefined && typeof value !== "string") return undefined;
	}
	return {
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
	};
}

/**
 * Everything that tells a document's room its model state runs one at a time, in the order it was
 * asked: a choice (store, then tell), an announcement that the catalog changed, and the state sent
 * to a person who joins. The state is read inside its turn, so what a turn tells is never older
 * than a choice stored before it, and a read that began before a choice was stored cannot answer
 * after the room heard it. A turn that fails does not hold up the ones behind it.
 */
let queues = new Map<string, Promise<unknown>>();

function inOrder<T>(channelId: string, run: () => Promise<T>): Promise<T> {
	let previous = queues.get(channelId) ?? Promise.resolve();
	let result = previous.then(run);
	let settled = result.then(() => {}, () => {});
	queues.set(channelId, settled);
	void settled.then(() => {
		if (queues.get(channelId) === settled) queues.delete(channelId);
	});
	return result;
}

/**
 * Reads the document's model state when it is this call's turn and gives it to `deliver`, which
 * tells the room, or the one person who joined. While what the harness offers is not known, each
 * person may be told a state of their own (see `viewerState`): `personal` then gives it, and the
 * room's state is not to be broadcast as it is. Rejects if the state cannot be read.
 */
export function publishModelState(
	deps: ModelChoiceDeps,
	channelId: string,
	deliver: (
		state: Wire.ModelState,
		personal?: (viewer: string) => Promise<Wire.ModelState>,
	) => void | Promise<void>,
): Promise<void> {
	return inOrder(channelId, async () => {
		let room = await roomState(deps, channelId);
		if (!personal(deps, channelId, room)) return deliver(room.state);
		let told = new Map<string, Promise<Wire.ModelState>>();
		return deliver(room.state, viewer => {
			let state = told.get(viewer) ?? viewerState(deps, channelId, room, viewer);
			told.set(viewer, state);
			return state;
		});
	});
}

/**
 * Chooses a document's model and thinking level. The catalog reported now must offer the choice;
 * it is stored under the writer lease, and only then answered and broadcast to the room.
 */
export function chooseModel(
	deps: ModelChoiceDeps,
	context: {
		server: Server<SocketData>;
		ws: Pick<ServerWebSocket<unknown>, "send">;
		channelId: string;
		userId: string;
		/** A child document has no Chat, so its root's choice is the only one. */
		child: boolean;
		/** Tells everyone else in the room their own state, where each person's may differ. */
		announce?: () => void;
	},
	frame: Request<Wire.SetModel>,
): Promise<void> {
	return inOrder(context.channelId, async () => {
		try {
			let { ws, channelId } = context;
			let choice = requested(frame);
			if (!choice) return fail(ws, frame.rid, "That is not a model choice.");
			if (context.child) return fail(ws, frame.rid, "A child document uses its parent's model.");
			// A choice is checked against what the Planner offers now, never a list it reported
			// before: a client that has yet to report is waited for, as a turn waits for it. Where
			// each turn runs on its own person's accounts, it is checked against the chooser's.
			let { catalog, own } = await catalogFor(deps, channelId, context.userId);
			if (!own && !catalog && deps.known?.(channelId) === false) {
				await deps.offered?.(channelId);
				catalog = await deps.catalog(channelId);
			}
			if (!own && !catalog && deps.known?.(channelId) === false) {
				return fail(ws, frame.rid, deps.outdated?.(channelId) ? PLANNER_OUTDATED : MODELS_LOADING);
			}
			if (own && !catalog) return fail(ws, frame.rid, OWN_MODELS_UNAVAILABLE);
			let refusal = refusedChoice(catalog, choice);
			if (refusal) return fail(ws, frame.rid, refusal);
			let modelName = catalogModel(catalog, choice.model)?.name;
			await deps.storage.plannerModelChoices.put(deps.lease(), {
				channelId,
				...choice,
				...(modelName ? { modelName } : {}),
				userId: context.userId,
				updatedAt: (deps.now ?? (() => new Date()))(),
			});
			let room = await roomState(deps, channelId);
			if (personal(deps, channelId, room) && context.announce) {
				reply(ws, frame.rid, await viewerState(deps, channelId, room, context.userId));
				context.announce();
				return;
			}
			reply(ws, frame.rid, room.state);
			broadcast(context.server, channelId, room.state);
		} catch (error) {
			console.error("[chat] could not save a model choice:", error);
			fail(
				context.ws,
				frame.rid,
				"Couldn't save the model choice. Try again.",
				"temporarily-unavailable",
			);
		}
	});
}
