import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import { ATOMIC_AUTH_MODES, createAtomicAdapter } from "./atomic/adapter";
import { forgetWorkspaces } from "./atomic/workspace";
import { createCopilotSdk } from "./copilot-sdk/adapter";
import { withModelOutput } from "./model-output";
import { createRemoteAdapter } from "./remote/adapter";
import { readingOutput } from "../agent/reading-output";
import { remoteCatalog, remoteCommands } from "./catalog";
import { plannerWorkspace } from "./atomic/workspace";
import { attachedLink } from "./remote/registry";

import type { HarnessV1 } from "@ai-sdk/harness";
import type { Chat as Wire } from "@chopin/protocol";
import type { AtomicAuthMode } from "./atomic/adapter";

/**
 * Whether a harness's turn takes a person's message while it runs, through its prompt control's
 * `submitUserMessage`: always, or for the document whose client the harness asks. One that has
 * none is refused a message while a turn runs, since nothing is ever held for the next one.
 */
export type Steers = boolean | ((channelId: string) => boolean);

const credentials = new Map<string, {
	currentToken: () => string | undefined;
	maxAiCredits?: number;
}>();

function createAtomicHarness(
	settings: { auth?: string; extensions?: readonly string[] },
): HarnessV1 & { shutdown(): Promise<void>; steers: true } {
	// Atomic takes neither a GitHub credential nor a credit limit; only `auth` (validated by
	// `harnessFor` below) and the extensions reach the real adapter.
	return createAtomicAdapter({
		auth: settings.auth as AtomicAuthMode,
		extensions: settings.extensions,
	});
}

/** The model runs in a client attached over the agent connection, so the server holds no credential. */
function createRemoteHarness(): HarnessV1 & {
	shutdown(): Promise<void>;
	steers: (channelId: string) => boolean;
} {
	return createRemoteAdapter();
}

/**
 * Each real harness shows the model `read_plan`, `read_child` and `orchestrate` `read` as text;
 * see `withModelOutput`.
 */
function reading<Settings>(
	create: (settings: Settings) => HarnessV1 & { shutdown(): Promise<void>; steers?: Steers },
) {
	return (settings: Settings) => withModelOutput(create(settings), readingOutput);
}

export const harnesses = {
	"copilot-sdk": reading(createCopilotSdk),
	atomic: reading(createAtomicHarness),
	remote: reading(createRemoteHarness),
} satisfies Record<
	string,
	(settings: {
		credentials: (id: string) => string | undefined;
		limits: (id: string) => { maxAiCredits: number } | undefined;
		auth?: string;
		extensions?: readonly string[];
	}) => HarnessV1
>;

export type HarnessName = keyof typeof harnesses;

let selected: (HarnessV1 & { shutdown(): Promise<void>; steers?: Steers }) | undefined;

function loopback(host: string): boolean {
	return host === "localhost" || host === "::1" || host === "[::1]"
		|| /^127(?:\.\d{1,3}){3}$/.test(host)
			&& host.split(".").slice(1).every(part => Number(part) <= 255);
}

/** Harnesses whose auth modes are validated explicitly; only `ai-gateway`
 * avoids a host login and may serve a non-loopback bind. */
const AUTH_MODES = new Map<string, ReadonlySet<string>>([
	["atomic", new Set(ATOMIC_AUTH_MODES)],
]);

/** Only the atomic Planner loads operator extensions, each an existing absolute path. */
function checkedExtensions(harness: string, extensions: readonly string[] = []): readonly string[] {
	if (extensions.length && harness !== "atomic") {
		throw new Error(`HARNESS_EXTENSIONS requires HARNESS=atomic, not ${harness}`);
	}
	for (let path of extensions) {
		if (!isAbsolute(path)) throw new Error(`HARNESS_EXTENSIONS path ${path} must be absolute`);
		if (!existsSync(path)) throw new Error(`HARNESS_EXTENSIONS path ${path} does not exist`);
	}
	return extensions;
}

export function harnessFor(config: {
	harness: string;
	harnessAuth?: string;
	harnessExtensions?: readonly string[];
	host?: string;
}): HarnessV1 {
	if (!Object.hasOwn(harnesses, config.harness)) {
		throw new Error(`Unknown harness: ${config.harness}`);
	}
	let extensions = checkedExtensions(config.harness, config.harnessExtensions);
	let auth = config.harnessAuth;
	if (config.harness === "remote" && auth) {
		throw new Error(
			"HARNESS_AUTH does not apply to HARNESS=remote: the model runs in the attached client",
		);
	}
	let isLoopback = loopback(config.host ?? "127.0.0.1");
	let modes = AUTH_MODES.get(config.harness);
	if (modes) {
		if (!auth) {
			throw new Error(`HARNESS_AUTH is required for harness ${config.harness}`);
		}
		if (!modes.has(auth)) {
			throw new Error(
				`HARNESS_AUTH ${auth} is not a supported ${config.harness} authentication mode`,
			);
		}
		if (!isLoopback && auth !== "ai-gateway") {
			throw new Error(
				`HARNESS_AUTH for ${config.harness} on a non-loopback SERVER_HOST must be ai-gateway`,
			);
		}
	} else if (auth && auth !== "direct" && auth !== "ai-gateway" && !isLoopback) {
		throw new Error("HARNESS_AUTH requires a loopback SERVER_HOST");
	}
	return selected ??= harnesses[config.harness as HarnessName]({
		credentials: id => credentials.get(id)?.currentToken(),
		limits: creditLimit,
		auth,
		extensions,
	});
}

/**
 * Whose Copilot account a Copilot SDK Planner's models are listed for: `token` gives the current
 * token of the document's Planner owner, whose token its turns run on, or none while nobody owns
 * it. `changed` tells the room again when what it would be told of the models has changed.
 */
export type CatalogOwner = {
	token: () => Promise<string | undefined>;
	changed: () => void;
};

/**
 * The models a document's Planner can be set to run, or none where its harness cannot honor a
 * choice: Atomic's runtime offers its models, a remote Planner offers what its attached client
 * reported (an older client reported nothing), a Copilot SDK Planner offers what Copilot lists for
 * the document's Planner owner (`owner`; none before anyone owns it), and every other harness
 * offers nothing.
 */
export async function plannerCatalog(
	harness: string,
	channelId: string,
	operatorModel: string | undefined,
	owner?: CatalogOwner,
): Promise<Wire.ModelCatalog | undefined> {
	if (harness === "remote") return remoteCatalog(attachedLink(channelId)?.catalog, operatorModel);
	let atomic = selected as { catalog?: (model: string | undefined) => Promise<Wire.ModelCatalog> };
	if (harness === "atomic" && atomic?.catalog) return atomic.catalog(operatorModel);
	let copilot = selected as { catalog?: CopilotCatalog };
	if (harness === "copilot-sdk" && copilot?.catalog && owner) {
		return ownersCatalog(copilot.catalog, channelId, operatorModel, owner);
	}
	return undefined;
}

type CopilotCatalog = (
	token: string,
	operatorModel: string | undefined,
) => Promise<Wire.ModelCatalog | undefined>;

/**
 * The models Copilot offers the account of `token`, as a Copilot SDK Planner lists them, with the
 * default a turn that names none runs (`operatorModel`, else Copilot's own default) where it offers
 * that: undefined where its list can't be read, or another harness runs.
 */
export async function copilotModels(
	token: string,
	operatorModel: string | undefined,
): Promise<Wire.ModelCatalog | undefined> {
	let copilot = selected as { catalog?: CopilotCatalog } | undefined;
	return await copilot?.catalog?.(token, operatorModel).catch(() => undefined);
}

const OWNER_CATALOG_HELD_MS = 60_000;
/**
 * Each document's Copilot SDK catalog as last read for its Planner owner: when, the read, and once
 * it has settled what it listed (`""` for none).
 */
let ownerCatalogs = new Map<
	string,
	{ at: number; read: Promise<Wire.ModelCatalog | undefined>; listed?: string }
>();

/**
 * A Copilot SDK Planner's catalog: what Copilot lists for the document's Planner owner. Finding the
 * owner asks GitHub, so a list is held a minute for the document and read once for callers that ask
 * together. None (nobody owns it, or the list can't be read) is not held, so the models are there
 * from the turn that claims the Planner, and when a read lists other models than the last one did,
 * the room is told again.
 */
function ownersCatalog(
	list: CopilotCatalog,
	channelId: string,
	operatorModel: string | undefined,
	owner: CatalogOwner,
): Promise<Wire.ModelCatalog | undefined> {
	let now = Date.now();
	let last = ownerCatalogs.get(channelId);
	if (last && (last.listed === undefined || last.listed && now - last.at < OWNER_CATALOG_HELD_MS)) {
		return last.read;
	}
	let read = owner.token().then(token => token ? list(token, operatorModel) : undefined);
	let entry: { at: number; read: typeof read; listed?: string } = { at: now, read };
	ownerCatalogs.set(channelId, entry);
	void read.then(
		catalog => {
			entry.listed = catalog ? JSON.stringify(catalog) : "";
			if (last && last.listed !== entry.listed) owner.changed();
		},
		() => {
			entry.listed = "";
		},
	);
	return read;
}

/**
 * The commands a document's Planner offers beyond Chopin's own. A remote Planner offers what its
 * attached client reports now, and nothing once that client has gone: the attached link is the only
 * place they are held, so no other machine's, and no earlier client's, is ever offered. An Atomic
 * Planner offers what a session in its working directory finds. Every other harness has none.
 */
export async function plannerCommands(
	harness: string,
	channelId: string,
	repository: { owner: string; name: string },
): Promise<Wire.CommandOption[] | undefined> {
	if (harness === "remote") return remoteCommands(attachedLink(channelId)?.lastReport);
	let atomic = selected as { commands?: (cwd: string) => Promise<Wire.CommandOption[]> };
	if (harness !== "atomic" || !atomic?.commands) return undefined;
	let { cwd } = await plannerWorkspace(channelId, repository);
	// Reading them builds a session, so a room full of people joining reads them once.
	let held = atomicCommands.get(cwd);
	if (!held || Date.now() - held.at > ATOMIC_COMMANDS_TTL_MS) {
		held = { at: Date.now(), read: atomic.commands(cwd) };
		atomicCommands.set(cwd, held);
		held.read.catch(() => {
			if (atomicCommands.get(cwd) === held) atomicCommands.delete(cwd);
		});
	}
	let commands = await held.read;
	return commands.length > 0 ? commands : undefined;
}

const ATOMIC_COMMANDS_TTL_MS = 30_000;
let atomicCommands = new Map<string, { at: number; read: Promise<Wire.CommandOption[]> }>();

/**
 * Whether a message sent while the document's Planner works can reach its turn: the selected
 * harness takes input mid-run (Atomic always, a remote Planner when its client offered
 * `steer-turn`). Every other harness, the Copilot SDK among them, cannot, and the message is
 * refused.
 */
export function plannerSteers(channelId: string): boolean {
	let steers = selected?.steers;
	return typeof steers === "function" ? steers(channelId) : steers === true;
}

/**
 * Whether the document's Planner runs each turn on the AI accounts of the person who caused it, or
 * refuses it: a remote Planner of a Chopin that hands out AI launches, whatever its client offers
 * (one that takes no launches runs only its own person's turns), or a Copilot SDK Planner, which
 * runs each turn on its payer's GitHub token. Such a turn takes no other person's message while it
 * runs.
 */
export function plannerRunsPerPerson(harness: string, channelId: string): boolean {
	if (harness === "copilot-sdk") return true;
	return harness === "remote" && attachedLink(channelId)?.perPerson === true;
}

/**
 * Whether what the document's Planner offers is known now, though it may be nothing. A remote
 * Planner's is known only while a client is attached and has told it, or offered no catalog to tell
 * it with: with nobody attached (a machine that is away, a server that has just restarted) there is
 * nobody to honor or to refuse a saved choice, and nothing is said of it. Every other harness knows.
 */
export function plannerOfferKnown(harness: string, channelId: string): boolean {
	if (harness !== "remote") return true;
	let link = attachedLink(channelId);
	return link !== undefined && !link.catalogPending;
}

/**
 * Whether the attached remote client offered its models and has yet to make its first report on
 * this link: the moment, one round trip long, between its attach (a new Planner's, or one resumed
 * after a deploy) and its report. Never for a client that reported once, whose report a change of
 * its person's accounts only made stale, nor for any other harness.
 */
export function plannerFirstOfferPending(harness: string, channelId: string): boolean {
	if (harness !== "remote") return false;
	let link = attachedLink(channelId);
	return !!link?.catalogPending && link.lastReport === undefined;
}

/** How long a turn waits for an attached client to report what it offers before it runs. */
export const PLANNER_OFFER_WAIT_MS = 10_000;

/**
 * Waits, at most `timeoutMs`, for the attached remote client that offered its models to report
 * them, so a turn that starts as it attaches (the first after a restart, or one nobody typed) runs
 * the document's chosen model rather than falling back for want of a catalog. Returns at once for
 * every other harness, for a client that has reported or offered none, and with nobody attached.
 */
export async function plannerOffered(
	harness: string,
	channelId: string,
	timeoutMs = PLANNER_OFFER_WAIT_MS,
): Promise<void> {
	if (harness !== "remote") return;
	let link = attachedLink(channelId);
	if (!link?.catalogPending) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		link.offered,
		new Promise<void>(resolve => timer = setTimeout(resolve, timeoutMs)),
	]);
	clearTimeout(timer);
}

/**
 * Whether the document's Planner's models are on their way, so a composer may wait for them: an
 * attached remote client that offered its models and has yet to report them, or, with none
 * attached, a Planner nobody holds (`held` false), which a machine may be starting. A Planner held
 * while its client is away (a deploy's hand-over window, a machine that dropped) is not on its way:
 * what it offered was told before it went, and the room sees nothing change until it is back.
 * Never for any other harness, which always knows what it offers.
 */
export function plannerOfferIncoming(harness: string, channelId: string, held: boolean): boolean {
	if (harness !== "remote") return false;
	let link = attachedLink(channelId);
	return link ? link.catalogPending : !held;
}

/**
 * Whether the document's remote Planner can't list the models of the AI accounts it runs on as they
 * are now, for want of an update (see `AgentLink.outdated`). Never for any other harness.
 */
export function plannerOutdated(harness: string, channelId: string): boolean {
	return harness === "remote" && attachedLink(channelId)?.outdated === true;
}

/**
 * A turn has fallen back on a saved choice for want of a catalog its remote Planner's client
 * offered and never reported. The wait is over for that client (`plannerOfferKnown` is then true
 * until it leaves), so what the turn did can be told. False where no client is attached, and for
 * every other harness, which knows what it offers.
 */
export function plannerRanWithoutOffer(harness: string, channelId: string): boolean {
	if (harness !== "remote") return false;
	let link = attachedLink(channelId);
	if (!link) return false;
	link.settleWithoutCatalog();
	return true;
}

/**
 * The AI credit limit session `id` was registered with, as its worker asked: only the Copilot SDK
 * harness reads it, and raises one below Copilot's minimum there (`COPILOT_MIN_AI_CREDITS`). Atomic
 * and remote harnesses take none.
 */
export function creditLimit(id: string): { maxAiCredits: number } | undefined {
	let maxAiCredits = credentials.get(id)?.maxAiCredits;
	return maxAiCredits === undefined ? undefined : { maxAiCredits };
}

export function registerCredential(
	id: string,
	currentToken: () => string | undefined,
	maxAiCredits?: number,
): () => void {
	if (credentials.has(id)) throw new Error("Planner session ID is already registered");
	credentials.set(id, { currentToken, maxAiCredits });
	return () => {
		if (credentials.get(id)?.currentToken === currentToken) credentials.delete(id);
	};
}

export async function shutdownHarnesses(): Promise<void> {
	credentials.clear();
	atomicCommands.clear();
	ownerCatalogs.clear();
	await selected?.shutdown();
	selected = undefined;
	forgetWorkspaces();
}
